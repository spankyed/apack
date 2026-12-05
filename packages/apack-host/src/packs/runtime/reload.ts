import * as fs from 'fs';
import * as path from 'path';
import { createLogger } from '@apackdev/sdk/logger';
import { boundEars } from '@apackdev/sdk/ears';
import { resolveAppEnvironment, getAppVersion } from '@apackdev/sdk/env';
import { packSystemIds, type PackRegistry } from '../registry.ts';
import { installShippedPacks } from '../installer.ts';
import { disabledPackIds } from '../installed.ts';
import { PACK_SNAPSHOT_FORMAT } from '@apackdev/pack-format';
import { loadSingleExternalPack, clearPackRequireCache, registerExternalPacks } from './loader.ts';
import { runPackMigrations } from '../../migrations/index.ts';
import { applyPacks } from './apply.ts';
import { acceptInstalledPack, replacePackRuntime, type PackBusTarget } from './lifecycle.ts';

const logger = createLogger('pack-reload');

export type DevPackCommitOutcome = { readonly ok: true } | { readonly ok: false; readonly problem: string };

export interface PreparedPackReload {
  commit(backendActor: PackBusTarget): DevPackCommitOutcome;
  /** Runs any buffered incumbent teardown disposers/shutdown hooks if `commit()` never runs (e.g., bus stopped). */
  abort(): void;
}

/**
 * Async phase of pack reload: yields outside any open `@apackdev/state` step transaction, refreshes any
 * shipped copy on disk, loads and registers the rebuilt runtime (so EARS schema `declare()` DDL runs
 * outside any data `transact()`), and returns a synchronous `commit(bus)` callback that runs shutdown/init
 * hooks, migrations, content apply, and bus notifications inside a single transactional step.
 */
export async function preparePackReload(
  registry: PackRegistry,
  packId: string,
): Promise<PreparedPackReload> {
  // Yield out of any caller's synchronous `@apackdev/state` step before performing DDL (`admin.declare`).
  await Promise.resolve();

  const { packsDir } = resolveAppEnvironment();
  const packDir = path.join(packsDir, packId);
  let activeBus: PackBusTarget | undefined;
  let committed = false;
  const pendingEvents: Array<{ type: string; afterStop?: () => void; [key: string]: unknown }> = [];
  const deferredBus: PackBusTarget = {
    send: (event) => {
      if (activeBus) activeBus.send(event);
      else pendingEvents.push(event as { type: string; afterStop?: () => void; [key: string]: unknown });
    },
  };
  const drainPendingDisposers = () => {
    for (const event of pendingEvents.splice(0)) {
      if (typeof event.afterStop === 'function') {
        try { event.afterStop(); }
        catch (err) { logger.error(`Pack ${packId} abort cleanup failed:`, err as Error); }
      }
    }
  };

  // Refresh app-managed copies when the shipped source changes; user-owned forks stay in place.
  // Acceptance couples filesystem/record rollback with registration before post-publication startup.
  const shippedDir = process.env.SHIPPED_PACKS_DIR;
  let startInstalled: (() => boolean) | undefined;
  let shippedHadPrevious = false;
  if (shippedDir) {
    for (const result of await installShippedPacks(shippedDir, packsDir, {
      installedPacksFile: resolveAppEnvironment().installedPacksFile,
      only: packId,
      beforePlace: manifest => registry.catalog.assertPackSettings(manifest),
      hostVersion: getAppVersion(),
      packFormat: PACK_SNAPSHOT_FORMAT,
      accept: candidate => {
        if (!disabledPackIds().has(candidate.id)) {
          shippedHadPrevious = registry.getPackRegistration(candidate.id) !== null;
          startInstalled = acceptInstalledPack(registry, candidate.id, deferredBus);
        }
      },
    })) {
      // The author's edit is the point of the reload, so a refresh that failed is the answer rather than a
      // note beside a reload of the previous build
      if (result.outcome === 'failed') throw new Error(`Could not refresh the installed copy of ${packId}, which this app ships: ${result.error}`);
      if (result.outcome === 'installed' || result.outcome === 'updated') logger.info(`Refreshed the installed copy of ${packId} from ${shippedDir}`);
    }
  }

  const disabled = disabledPackIds().has(packId);
  if (disabled) {
    return {
      commit(backendActor: PackBusTarget): DevPackCommitOutcome {
        committed = true;
        activeBus = backendActor;
        for (const event of pendingEvents.splice(0)) backendActor.send(event);
        registry.refreshCatalog(packsDir);
        backendActor.send({ type: 'PACK_CHANGED', packId });
        return { ok: true };
      },
      abort() {
        if (committed) return;
        committed = true;
        drainPendingDisposers();
      },
    };
  }

  if (startInstalled) {
    return {
      commit(backendActor: PackBusTarget): DevPackCommitOutcome {
        committed = true;
        activeBus = backendActor;
        for (const event of pendingEvents.splice(0)) backendActor.send(event);
        if (!startInstalled!()) {
          return { ok: false, problem: `Accepted ${packId}, but ${registry.loadProblem(packId)}` };
        }
        return { ok: true };
      },
      abort() {
        if (committed) return;
        committed = true;
        drainPendingDisposers();
        if (shippedHadPrevious) {
          registry.runShutdownHooksForKey(packId);
        } else if (registry.getPackRegistration(packId)) {
          registry.unregisterPack(packId);
        }
      },
    };
  }

  if (!fs.existsSync(packDir)) {
    throw new Error(`Pack directory not found: ${packDir}`);
  }
  const manifestPath = path.join(packDir, 'apack.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`No apack.json found in ${packDir}`);
  }

  // Load and register outside any data transaction so EARS schema DDL (`admin.declare`) is allowed.
  // Candidate refusal leaves the incumbent's accepted resources untouched.
  const previous = registry.getPackRegistration(packId);
  const oldSystemIds = previous ? packSystemIds(previous) : [];
  logger.info(`Reloading pack: ${packId}`);
  clearPackRequireCache(packDir);
  const loaded = loadSingleExternalPack(registry, packDir);
  if ('problem' in loaded) {
    if (!previous) registry.recordLoadProblem(packId, loaded.problem);
    const problem = `Failed to load pack ${packId} after rebuild: ${loaded.problem}`;
    return { commit: () => ({ ok: false, problem }), abort: () => {} };
  }

  let registrationRefusal: string | undefined;
  if (previous) {
    try {
      for (const problem of replacePackRuntime(registry, loaded, deferredBus)) {
        logger.error(`Pack ${packId} replaced, but old binding cleanup failed: ${problem}`);
      }
    } catch (error) {
      registrationRefusal = `Failed to register pack ${packId}`;
      logger.error(`Pack ${packId} replacement registration refused`, error as Error);
    }
  } else if (registerExternalPacks(registry, [loaded]).length === 0) {
    registrationRefusal = `Failed to register pack ${packId}`;
  }
  if (registrationRefusal) {
    const problem = registrationRefusal;
    return { commit: () => ({ ok: false, problem }), abort: () => {} };
  }

  const newSystemIds = packSystemIds(loaded.registration);
  const onShutdown = loaded.registration.lifecycle?.onShutdown;

  return {
    commit(backendActor: PackBusTarget): DevPackCommitOutcome {
      committed = true;
      activeBus = backendActor;
      for (const event of pendingEvents.splice(0)) backendActor.send(event);

      registry.runShutdownHooksForKey(packId);
      if (onShutdown) {
        registry.registerShutdownHook(onShutdown, packId);
      }
      // Side work once the swap is done (applying content, publishing build output, the loaded-pack list). By here the old
      // registration is gone and its shutdown hooks have run, so the systems must be restarted whatever this
      // does: a throw that escaped would leave the fresh registration live, the old actors running but already
      // torn down, and nothing ever stopped or respawned.
      try {
        registry.refreshCatalog(packsDir);
        if (loaded.registration.lifecycle?.onInit) boundEars().transact(() => loaded.registration.lifecycle!.onInit!());
        runPackMigrations(registry.packMigrationTargets('pack', [packId]));
        applyPacks(registry.packContentTargets([packId]));
      } catch (err) {
        logger.error(`Pack ${packId} reloaded, but the work after registering it failed:`, err as Error);
      }

      const systemIds = [...new Set([...oldSystemIds, ...newSystemIds])];
      backendActor.send({ type: 'RELOAD_PACK', packId, systemIds });
      backendActor.send({ type: 'PACK_CHANGED', packId });
      logger.info(`Pack reloaded: ${packId} (${newSystemIds.length} systems)`);
      return { ok: true };
    },
    abort() {
      if (committed) return;
      committed = true;
      registry.runShutdownHooksForKey(packId);
      drainPendingDisposers();
      if (!previous && registry.getPackRegistration(packId)) {
        registry.unregisterPack(packId);
      }
    },
  };
}

/**
 * Reloads a pack after a rebuild: its built runtime is re-required from its own directory, its systems are
 * stopped and respawned, and its data is brought up to date.
 *
 * **The caller says which pack, never what kind of pack it is.** The registry already knows which directory
 * the pack was loaded from, and a caller that could claim otherwise could ask for a reload of a pack the app
 * does not have in the place it says.
 */
export async function reloadPackById(
  registry: PackRegistry,
  packId: string,
  backendActor: PackBusTarget,
): Promise<void> {
  const prepared = await preparePackReload(registry, packId);
  const outcome = prepared.commit(backendActor);
  if (!outcome.ok) throw new Error(outcome.problem);
}
