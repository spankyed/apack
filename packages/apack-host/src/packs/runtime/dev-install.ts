import { createLogger } from '@apackdev/sdk/logger';
import { resolveAppEnvironment, getAppVersion } from '@apackdev/sdk/env';
import { PACK_SNAPSHOT_FORMAT } from '@apackdev/pack-format';
import { HOST_PACK_ID } from '@apackdev/sdk/ids';
import type { PackRegistry } from '../registry.ts';
import { installPackFromLocal } from '../installer.ts';
import { recordUserInstall } from '../installed.ts';
import { acceptInstalledPack, type PackBusTarget } from './lifecycle.ts';
import type { DevPackCommitOutcome } from './reload.ts';

const logger = createLogger('pack-dev-install');

export class DevPackBusyError extends Error {
  constructor(packId: string) {
    super(`Operation already in progress for ${packId}`);
    this.name = 'DevPackBusyError';
  }
}

/**
 * Async phase of a development install: copies and validates the pack under its pack-operation claim and
 * returns a synchronous `commit(bus)` callback (running DB init/migrations/apply inside a step) plus a
 * `release()` handle for the claim.
 */
export async function prepareDevPackInstall(
  registry: PackRegistry,
  packRoot: string,
): Promise<{
  id: string;
  dir: string;
  commit(backendActor: PackBusTarget): DevPackCommitOutcome;
  abort(): void;
  release(): void;
}> {
  // Yield out of any caller's synchronous `@apackdev/state` step before `acceptInstalledPack`
  // triggers EARS schema DDL (`admin.declare`).
  await Promise.resolve();
  const { packsDir, installedPacksFile } = resolveAppEnvironment();
  const claims = new DisposableStack();
  let activeBus: PackBusTarget | undefined;
  let committed = false;
  let hadPrevious = false;
  const pendingEvents: Array<{ type: string; [key: string]: unknown }> = [];
  const deferredBus: PackBusTarget = {
    send: (event) => {
      if (activeBus) activeBus.send(event);
      else pendingEvents.push(event);
    },
  };
  const drainPendingDisposers = () => {
    for (const event of pendingEvents.splice(0)) {
      if (typeof event.afterStop === 'function') {
        try { (event.afterStop as () => void)(); } catch { /* best-effort cleanup */ }
      }
    }
  };
  let start: (() => boolean) | undefined;
  try {
    const result = await installPackFromLocal(packRoot, packsDir, {
      installedPacksFile,
      hostVersion: getAppVersion(),
      packFormat: PACK_SNAPSHOT_FORMAT,
      beforePlace: manifest => {
        if (manifest.id === HOST_PACK_ID) throw new Error('The host is not an installable pack');
        registry.catalog.assertPackSettings(manifest);
        const claim = registry.claimPackOperation(manifest.id);
        if (!claim) throw new DevPackBusyError(manifest.id);
        claims.use(claim);
      },
      accept: candidate => {
        if (recordUserInstall(installedPacksFile, candidate.id)) {
          hadPrevious = registry.getPackRegistration(candidate.id) !== null;
          start = acceptInstalledPack(registry, candidate.id, deferredBus);
        }
      },
    });
    const held = claims.move();
    return {
      id: result.id,
      dir: result.dir,
      commit(backendActor: PackBusTarget): DevPackCommitOutcome {
        committed = true;
        activeBus = backendActor;
        for (const event of pendingEvents.splice(0)) backendActor.send(event);
        if (start) {
          if (!start()) {
            return { ok: false, problem: `Installed ${result.id}, but ${registry.loadProblem(result.id) ?? 'it failed to start'}` };
          }
        } else {
          registry.refreshCatalog(packsDir);
          backendActor.send({ type: 'PACK_CHANGED', packId: result.id });
          logger.info(`Installed ${result.id}, which is disabled, so it was not started`);
        }
        return { ok: true };
      },
      abort(): void {
        if (committed) return;
        committed = true;
        drainPendingDisposers();
        if (!start) return;
        if (hadPrevious) {
          registry.runShutdownHooksForKey(result.id);
        } else if (registry.getPackRegistration(result.id)) {
          registry.unregisterPack(result.id);
        }
      },
      release(): void {
        held.dispose();
      },
    };
  } catch (error) {
    drainPendingDisposers();
    claims.dispose();
    throw error;
  }
}

/**
 * Installs a development build from a pack's source directory and starts it, for `apack pack dev`
 * (`POST /dev/install`). The app copies the files and loads the runtime itself, under its claim on the
 * pack id, so no install, toggle or reload in the Packs view can load a half-copied build.
 *
 * The install is the user's own copy, as a CLI install is: an app default installed this way becomes a
 * user-managed fork. A disabled pack's files and declarations are replaced without starting it.
 */
export async function installDevPack(
  registry: PackRegistry,
  packRoot: string,
  backendActor: PackBusTarget,
): Promise<{ id: string; dir: string }> {
  const prepared = await prepareDevPackInstall(registry, packRoot);
  try {
    const outcome = prepared.commit(backendActor);
    if (!outcome.ok) throw new Error(outcome.problem);
    return { id: prepared.id, dir: prepared.dir };
  } finally {
    prepared.release();
  }
}
