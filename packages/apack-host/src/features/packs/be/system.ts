import { Cancelled, isRefusal, type Read } from '@apackdev/state';
import { afterCommit } from '@apackdev/sdk/ears';
import { _packEntityTypes, _packRelationTypes, _packRoles, type HostLifecycleEvents, type StateMatchesContract } from '@apackdev/sdk/framework';
import type { ContractAsks, IncomingOnlyEventsOf, NormalizeAsks } from '@apackdev/sdk/events';
import type { Contract } from './contract.ts';
import * as path from 'path';
import { satisfies } from 'semver';
import { getAppVersion, resolveAppEnvironment } from '@apackdev/sdk/env';
import { PACK_SNAPSHOT_FORMAT, parsePackDependency } from '@apackdev/pack-format';
import { HOST_PACK_ID, PACK_ID_PATTERN, resolveName } from '@apackdev/sdk/ids';
import { packRecord, packRecords, recordInstalled, recordUpdateInstalled, setPackEnabled } from '../../../packs/installed.ts';
import { reportError } from '@apackdev/sdk/logger';
import { installPack as runInstall, uninstallPack as runUninstall, restoreShippedPack, updateShippedPack, installPackFromGitHub, resolveInstallSourceKind } from '../../../packs/installer.ts';
import type { InstalledPackSummary, PackRegistry } from '../../../packs/registry.ts';
import { PACK_LAYOUT } from '../../../packs/layout.ts';
import { discoverPackDirectories, installedPacks } from '../../../packs/discovery.ts';
import { checkForUpdates } from '../../../packs/updater.ts';
import { teardownPack, prepareActivatePack, acceptInstalledPack, runPackCommit, type PackBusTarget } from '../../../packs/runtime/lifecycle.ts';
import { clearPackRequireCache } from '../../../packs/runtime/loader.ts';
import { preparePackReload, type DevPackCommitOutcome } from '../../../packs/runtime/reload.ts';
import { DevPackBusyError, prepareDevPackInstall } from '../../../packs/runtime/dev-install.ts';
import { isDevPackRequestAuthorized } from './dev-access.ts';
import * as fs from 'node:fs';
import { activationProblem } from '../../../packs/runtime/activation-outcome.ts';
import { errorMessage, hasOwn } from '@apackdev/sdk/utils/pure';
import { applyRecord, importCompiledContent, registeredContentKeys, type ContentSelection } from '@apackdev/sdk/utils';
import { appliedContent } from '../../../app-state/index.ts';
import { contentEntity, contentKeySelection, describeContentKey, previewPackContent, removeContentEntity } from '@apackdev/sdk/content';
import { hostState, type HostNet } from '../../../state.ts';

export type { InstalledPackSummary };

type HostBroadcast = <K extends keyof HostNet['surfaces']>(
  to: K,
  event: Read<HostNet['surfaces'][K]['events']>,
) => void;

type PackBusEvent = HostNet['peers']['bus']['events'];

type PacksEvent =
  | IncomingOnlyEventsOf<Contract>
  | Extract<HostLifecycleEvents, { type: 'SEND_STATE' }>;

/**
 * Convert the JSON-safe include shape from the frontend (`null = all items, [] = skip, string[] = filter`)
 * into the `ContentSelection` structure `importCompiledContent` consumes.
 */
function toContentSelection(include: Record<string, string[] | null>): Record<string, ContentSelection | undefined> {
  return Object.fromEntries(Object.entries(include).map(([key, items]) => [key, items === null ? true : new Set(items)]));
}

/**
 * Where a pack's compiled content is: under the directory it is installed in, which the host put it in.
 *
 * A pack does not say where its data is, here as in `applyPacks`, so restoring one item reads the same
 * directory the apply that wrote it read.
 */
function compiledDirOf(packId: string): string {
  const pack = installedPacks().find((installed) => installed.record.id === packId);
  if (!pack?.dir) throw new Error(`Pack "${packId}" isn't installed`);
  return path.join(pack.dir, PACK_LAYOUT.contentDir);
}

/** The last apply's unresolved offers and kept items, derived from AppliedContent in stable key order. */
function contentOffersOf(packId: string): Pick<InstalledPackSummary, 'contentOffers' | 'contentKept'> {
  const items = Object.entries(appliedContent.get(packId).items).sort(([a], [b]) => a.localeCompare(b));
  return {
    contentOffers: items.flatMap(([key, item]) => (item.offer ? [{ key, label: describeContentKey(key), ...item.offer }] : [])),
    contentKept: items.flatMap(([key, item]) => (item.dismissed && !item.offer ? [{ key, label: describeContentKey(key) }] : [])),
  };
}

/** Accepted declarations describe a pack independently of whether its executable bindings are running. */
function toInstalledPackSummaries(registry: PackRegistry): InstalledPackSummary[] {
  const catalog = registry.catalog.getSnapshot();
  const surfaces = new Map(registry.catalog.surfaces().filter(surface => surface.origin === 'installed')
    .map(surface => [surface.featureRef, surface.declaration]));
  const references = new Map(registry.catalog.references().filter(entry => entry.origin === 'installed')
    .map(entry => [entry.featureRef, entry.declaration]));
  const records = packRecords();
  const installed = new Map(catalog.packs.map(entry => [entry.snapshot.manifest.id, entry]));
  const unusable = new Set(catalog.problems.map(problem => problem.id));
  const base = (id: string, dir: string, enabled: boolean) => {
    const record = packRecord(id, records);
    const source = catalog.appPackSources.find(source => source.id === id);
    const sourceProblem = catalog.appPackSourceProblems.filter(problem => problem.id === id).map(problem => problem.message).join('; ');
    const appUpdate = record.updatesWith === 'app' && source && !sourceProblem && source.sourceRevision !== record.shippedRevision
      ? { id, name: source.snapshot.manifest.name, version: source.snapshot.manifest.version, sourceRevision: source.sourceRevision } : undefined;
    return {
      id, dir, enabled, updatesWith: record.updatesWith ?? 'user',
      installedAt: record.installedAt, installedFrom: record.installedFrom,
      availableVersion: record.updatesWith === 'app' ? undefined : record.availableVersion,
      updateCheckError: record.updatesWith === 'app' ? undefined : record.updateCheckError,
      appUpdate, appSourceProblem: record.updatesWith === 'app' ? sourceProblem || (!source ? 'App source is unavailable' : undefined) : undefined,
      loadProblem: registry.loadProblem(id), dependencyProblems: [], ...contentOffersOf(id),
    };
  };
  const packs: InstalledPackSummary[] = catalog.packs.map(({ snapshot, integrity, dir, enabled }) => {
    const { manifest } = snapshot;
    const features = Object.entries(manifest.features ?? {}).map(([id, feature]) => ({
      id, description: feature.description, designation: feature.designation, hasSystem: !!feature.system,
      surface: surfaces.get(resolveName(id, manifest.id)),
      references: references.get(resolveName(id, manifest.id)),
      services: Object.keys(feature.services ?? {}),
    }));
    const extensions = manifest.extensions;
    const dependencyProblems = Object.entries(manifest.dependencies ?? {}).flatMap(([id, spec]) => {
      const { range } = parsePackDependency(spec);
      const requires = `Requires ${id}${range === '*' ? '' : ` (${range})`}.`;
      if (unusable.has(id)) return [`${requires} Its installed build is unavailable.`];
      const provider = installed.get(id);
      if (!provider) return [`${requires} Install the named pack.`];
      const { version } = provider.snapshot.manifest;
      if (range !== '*' && !satisfies(version, range, { includePrerelease: true })) {
        return [`${requires} Installed version ${version} is incompatible.`];
      }
      if (!provider.enabled) return [`${requires} Enable the installed pack.`];
      const problem = registry.loadProblem(id);
      return problem ? [`${requires} The installed pack failed to load. ${problem}`] : [];
    });
    return {
      ...base(manifest.id, dir, enabled), name: manifest.name, version: manifest.version,
      description: manifest.description, hostVersion: manifest.hostVersion, dependencyProblems,
      permissions: [...(manifest.permissions ?? [])], entities: { ..._packEntityTypes(manifest) },
      entityCount: Object.keys(_packEntityTypes(manifest)).length,
      hasFrontend: !!integrity && hasOwn(integrity.files, PACK_LAYOUT.feEntry),
      features, systems: features.filter(feature => feature.hasSystem).map(feature => resolveName(feature.id, manifest.id)),
      services: [...Object.keys(extensions?.services ?? {}), ...features.flatMap(feature => feature.services)],
      steps: Object.keys(extensions?.steps ?? {}), artifacts: Object.keys(extensions?.artifacts ?? {}),
      blocks: Object.keys(extensions?.blocks ?? {}), relKinds: { ..._packRelationTypes(manifest) }, roles: { ..._packRoles(manifest) },
      migrationCount: Object.values(manifest.migrations ?? {}).reduce((count, line) => count + Object.keys(line).length, 0),
      lifecycleHooks: Object.keys(manifest.lifecycle ?? {}),
    };
  });
  const accepted = new Set(packs.map(pack => pack.id));
  for (const problem of catalog.problems) {
    if (accepted.has(problem.id)) continue;
    packs.push({
      ...base(problem.id, problem.dir, problem.enabled), name: problem.id,
      entities: {}, entityCount: 0, hasFrontend: false, permissions: [],
      systems: [], services: [], steps: [], artifacts: [], blocks: [], relKinds: {}, roles: {},
      migrationCount: 0, lifecycleHooks: [], features: [],
    });
  }
  return packs;
}

/**
 * Sends the Packs surface the list as the catalog holds it. What publishing uses: it runs after every fact that could
 * change a system's data, and none but a pack changing can change this, which keeps the catalog current itself.
 */
function publishPacksList(registry: PackRegistry, broadcast: HostBroadcast) {
  const catalog = registry.catalog.getSnapshot();
  broadcast('packs', {
    type: 'PACKS_LIST',
    packs: toInstalledPackSummaries(registry),
    appPackSources: catalog.appPackSources.map(source => ({
      id: source.id,
      name: source.snapshot.manifest.name,
      version: source.snapshot.manifest.version,
      sourceRevision: source.sourceRevision,
    })),
    appPackSourceProblems: catalog.appPackSourceProblems.map(({ id, message }) => ({ id, message })),
  });
}

/**
 * Reads the packs directory again, then sends the list: for someone asking, and after this system changes a pack. A
 * refresh that fails can't undo an operation that completed, so it is reported and the accepted declarations kept
 */
function emitPacksList(registry: PackRegistry, broadcast: HostBroadcast) {
  try { registry.refreshCatalog(resolveAppEnvironment().packsDir); }
  catch (error) { reportError({ source: 'packs', operation: 'refreshPacksList', severity: 'error', error: new Error(errorMessage(error)) }); }
  publishPacksList(registry, broadcast);
}

/** Why an operation on a pack was refused: another holds it, or the app's data is being replaced */
function operationInProgress(key: string): string {
  return `Another operation on ${key} is in progress (an install, update, removal or app data replacement). Try again once it finishes.`;
}

class PackBusyError extends Error {
  constructor(key: string) {
    super(operationInProgress(key));
    this.name = 'PackBusyError';
  }
}

type CommitSettlement<T> = (result: { ok: true; value: T } | { ok: false; error: unknown }) => void;

type PacksInternalEvent =
  | { type: 'COMMIT_INSTALL'; packId: string; start: (bus: PackBusTarget) => boolean; settle: CommitSettlement<{ problem?: string }> }
  | { type: 'COMMIT_UPDATE'; packId: string; enabled: boolean; start?: (bus: PackBusTarget) => boolean; settle: CommitSettlement<{ problem?: string }> }
  | { type: 'COMMIT_UNINSTALL'; packId: string; cacheDir: string; settle: CommitSettlement<void> }
  | { type: 'COMMIT_DISABLE'; packId: string; emitEnabled: boolean; settle: CommitSettlement<void> }
  | { type: 'COMMIT_ENABLE'; packId: string; start?: (bus: PackBusTarget) => boolean; settle: CommitSettlement<void> }
  | { type: 'EMIT_ENABLED'; packId: string; enabled: boolean; settle: CommitSettlement<void> }
  | { type: 'EMIT_LIST'; settle: CommitSettlement<void> }
  | { type: 'COMMIT_DEV'; commit: (bus: PackBusTarget) => DevPackCommitOutcome; settle: CommitSettlement<DevPackCommitOutcome> };

/** The host `packs` system, installing, updating and toggling the packs in `registry` */
export function createPacksSystem(registry: PackRegistry) {
  const isInstalled = (id: string) => PACK_ID_PATTERN.test(id)
    && discoverPackDirectories(resolveAppEnvironment().packsDir).some(dir => path.basename(dir) === id);
  /** Each disable whose teardown is still running, settled once the pack's operation is released */
  const teardowns = new Map<string, Promise<void>>();
  /**
   * System-scoped lifecycle gate for `commitInStep`: registered once in `setup` (zero per-call
   * `onExit` closure accumulation on this long-lived system), aborting queued commits only if
   * `packsSystem` itself stops (never when an asking client disconnects).
   */
  let active = true;
  const pendingCommits = new Set<() => void>();

  const commitInStep = <T>(raiseCommit: (settle: CommitSettlement<T>) => void): Promise<T> => {
    if (!active) return Promise.reject(new Cancelled('packs system stopped'));
    let settled = false;
    let syncResult: { ok: true; value: T } | { ok: false; error: unknown } | undefined;
    let resolveAsync: ((value: T) => void) | undefined;
    let rejectAsync: ((error: unknown) => void) | undefined;
    let onStop: (() => void) | undefined;
    const settle: CommitSettlement<T> = (result) => {
      if (settled) return;
      settled = true;
      if (onStop) {
        pendingCommits.delete(onStop);
        onStop = undefined;
      }
      const res = resolveAsync;
      const rej = rejectAsync;
      resolveAsync = undefined;
      rejectAsync = undefined;
      if (res || rej) {
        if (result.ok) res?.(result.value);
        else rej?.(result.error);
      } else {
        syncResult = result;
      }
    };
    raiseCommit(settle);
    if (settled) {
      const done = syncResult!;
      syncResult = undefined;
      return done.ok ? Promise.resolve(done.value) : Promise.reject(done.error);
    }
    return new Promise<T>((resolve, reject) => {
      resolveAsync = resolve;
      rejectAsync = reject;
      onStop = () => settle({ ok: false, error: new Cancelled('packs system stopped') });
      pendingCommits.add(onStop);
    });
  };

  const busTarget = (tell: (to: { readonly peer: 'bus' }, event: Read<PackBusEvent>) => void): PackBusTarget => ({
    send: (event) => tell({ peer: 'bus' }, event as PackBusEvent),
  });

  const runWithBufferedBus = <T>(
    tell: (to: { readonly peer: 'bus' }, event: Read<PackBusEvent>) => void,
    fn: (bus: PackBusTarget) => T,
  ): T => runPackCommit(busTarget(tell), fn);

  const afterCommittedOperation = <T>(
    settle: CommitSettlement<T>,
    value: T,
    operation: string,
    notify: () => void,
  ): void => {
    try {
      notify();
    } catch (error) {
      reportError({
        source: 'packs',
        operation,
        severity: 'error',
        error: error instanceof Error ? error : new Error(errorMessage(error)),
      });
    }
    afterCommit(() => settle({ ok: true, value }));
  };

  type PacksShape = {
    internal: PacksInternalEvent;
    calls: { checkForUpdates: { readonly single: Record<string, never> } };
  };

  return hostState<
    PacksShape,
    PacksEvent,
    NormalizeAsks<ContractAsks<Contract>>
  >()({
    setup: () => {
      active = true;
      return () => {
        active = false;
        for (const abort of pendingCommits) abort();
        pendingCommits.clear();
      };
    },
    calls: ({ single }) => ({
      checkForUpdates: single({
        whenPending: 'ignore',
        args: () => ({}),
        work: () => checkForUpdates({ hostVersion: getAppVersion() }),
        done: (outcome, { broadcast }) => {
          if (outcome.ok) emitPacksList(registry, broadcast);
          else console.error('[packs] Update check failed:', outcome.failure.message);
        },
      }),
    }),
    internal: {
      COMMIT_INSTALL: ({ packId, start, settle }, { broadcast, tell }) => {
        let activated: boolean;
        let problem: string | undefined;
        try {
          activated = runWithBufferedBus(tell, start);
          problem = activationProblem(registry, packId, activated);
        } catch (error) {
          settle({ ok: false, error });
          return;
        }
        if (problem) {
          afterCommittedOperation(settle, { problem }, 'commitInstallNotify', () => {
            emitPacksList(registry, broadcast);
          });
          return;
        }
        afterCommittedOperation(settle, {}, 'commitInstallNotify', () => {
          broadcast('packs', { type: 'PACK_ACTIVATED', packId });
          emitPacksList(registry, broadcast);
        });
      },

      COMMIT_UPDATE: ({ packId, enabled, start, settle }, { broadcast, tell }) => {
        let activated: boolean;
        let problem: string | undefined;
        try {
          activated = enabled && start ? runWithBufferedBus(tell, start) : false;
          problem = enabled ? activationProblem(registry, packId, activated) : undefined;
        } catch (error) {
          settle({ ok: false, error });
          return;
        }
        if (problem) {
          afterCommittedOperation(settle, { problem }, 'commitUpdateNotify', () => {
            emitPacksList(registry, broadcast);
          });
          return;
        }
        afterCommittedOperation(settle, {}, 'commitUpdateNotify', () => {
          if (activated) broadcast('packs', { type: 'PACK_ACTIVATED', packId });
          emitPacksList(registry, broadcast);
        });
      },

      COMMIT_UNINSTALL: ({ packId, cacheDir, settle }, { broadcast }) => {
        try {
          clearPackRequireCache(cacheDir);
        } catch (error) {
          settle({ ok: false, error });
          return;
        }
        afterCommittedOperation(settle, undefined, 'commitUninstallNotify', () => {
          broadcast('packs', { type: 'PACK_DEACTIVATED', packId });
          emitPacksList(registry, broadcast);
        });
      },

      COMMIT_DISABLE: ({ packId, emitEnabled, settle }, { broadcast }) => {
        try {
          broadcast('packs', { type: 'PACK_DEACTIVATED', packId });
          emitPacksList(registry, broadcast);
          if (emitEnabled) {
            broadcast('packs', { type: 'PACK_ENABLED_CHANGED', packId, enabled: false });
          }
          afterCommit(() => settle({ ok: true, value: undefined }));
        } catch (error) {
          settle({ ok: false, error });
        }
      },

      COMMIT_ENABLE: ({ packId, start, settle }, { broadcast, tell }) => {
        let activated = false;
        try {
          if (start) activated = runWithBufferedBus(tell, start);
        } catch (error) {
          settle({ ok: false, error });
          return;
        }
        afterCommittedOperation(settle, undefined, 'commitEnableNotify', () => {
          if (activated) {
            broadcast('packs', { type: 'PACK_ACTIVATED', packId });
          }
          broadcast('packs', { type: 'PACK_ENABLED_CHANGED', packId, enabled: true });
          emitPacksList(registry, broadcast);
        });
      },

      EMIT_ENABLED: ({ packId, enabled, settle }, { broadcast }) => {
        try {
          broadcast('packs', { type: 'PACK_ENABLED_CHANGED', packId, enabled });
          afterCommit(() => settle({ ok: true, value: undefined }));
        } catch (error) {
          settle({ ok: false, error });
        }
      },

      EMIT_LIST: ({ settle }, { broadcast }) => {
        try {
          emitPacksList(registry, broadcast);
          afterCommit(() => settle({ ok: true, value: undefined }));
        } catch (error) {
          settle({ ok: false, error });
        }
      },

      COMMIT_DEV: ({ commit, settle }, { broadcast, tell }) => {
        let outcome: DevPackCommitOutcome;
        try {
          outcome = runWithBufferedBus(tell, commit);
        } catch (error) {
          settle({ ok: false, error });
          return;
        }
        // `reload` / `dev-install` / `startAcceptedPack` already refreshed the catalog; publish directly
        // (including when `outcome.ok === false` after recording a load problem).
        afterCommittedOperation(settle, outcome, 'commitDevNotify', () => {
          publishPacksList(registry, broadcast);
        });
      },
    },
    on: {
      SEND_STATE: (_ev, { broadcast }) => {
        publishPacksList(registry, broadcast);
      },

      GET_INSTALLED_PACKS: (_ev, { broadcast }) => {
        emitPacksList(registry, broadcast);
      },

      CHECK_FOR_UPDATES: (_ev, { call }) => {
        call('checkForUpdates', {});
      },

      // Both answer the settings surface, which is where the content UI is drawn. The work is this system's; the
      // view is not, and a system sends whichever surface's inbox declares the event.
      PREVIEW_PACK_CONTENT: (ev, { broadcast }) => {
        try {
          broadcast('settings', { type: 'PACK_CONTENT_PREVIEW', preview: previewPackContent(ev.directory) });
        } catch (err) {
          broadcast('settings', { type: 'PACK_CONTENT_PREVIEW_FAILED', error: errorMessage(err) });
        }
      },

      IMPORT_PACK_CONTENT: (ev, { broadcast, tell }) => {
        try {
          const include = ev.include ? toContentSelection(ev.include) : undefined;
          // Read first: a directory that can't name its pack fails before anything is imported
          const { packId } = previewPackContent(ev.directory);
          /**
           * **Write-only, which is what makes this an import and not an apply.** `before` is empty, so no
           * verdict here can be reached from what a previous apply wrote: nothing is read as the user's
           * deletion, nothing is read as their edit, and no item is removed for having left the content.
           * Putting a pack's data back is the request, and the modes are the whole of the policy.
           *
           * **What it does write is what it wrote**, and it has to: an import that rewrote fifty entities and
           * recorded nothing would leave the applied content describing the version before it, which the next
           * boot's apply would read as fifty edits by the user. The revision is left where it is, so asking
           * for the data again does not change what counts as changed.
           */
          const record = applyRecord();
          const result = importCompiledContent({ compiledDir: ev.directory, include, mode: ev.mode, applied: record, verbose: true });
          appliedContent.record(packId, { wrote: record.written });
          // Appliers report records they couldn't write in their counts rather than throwing
          const errors = Object.entries(result).flatMap(([key, counts]) => (counts.errors ?? []).map((error) => `${key}: ${error}`));
          broadcast('settings', { type: 'PACK_CONTENT_IMPORTED', result, errors });
          // The running systems read what the apply changed (the chat's slash commands, the library's documents)
          tell({ peer: 'bus' }, { type: 'PACK_CHANGED', packId });
          if (ev.restartBrain) tell({ peer: 'role:brain' }, { type: 'RESTART_BRAIN' });
        } catch (err) {
          broadcast('settings', { type: 'PACK_CONTENT_IMPORT_FAILED', error: errorMessage(err) });
        }
      },

      /**
       * **Write the pack's version of one item over whatever is there.** The one act in the app that
       * overwrites the user's own work, reached only from something they clicked: taking a newer version
       * they were offered, or asking for the shipped item back.
       *
       * It is an **import** of exactly one item — `force`, a selection of that item alone, and a write-only
       * record — which is what makes it structurally incapable of being an apply (`importCompiledContent`
       * refuses `force` beside anything the last apply wrote). The write re-stamps the item's entry, so the
       * offer is answered by the write rather than by a second bookkeeping step.
       */
      RESTORE_CONTENT_ITEM: (ev, { broadcast, tell }) => {
        const selection = contentKeySelection(ev.key);
        if (!selection) {
          reportError({ source: 'packs', operation: 'restoreContentItem', severity: 'error', error: new Error(`Can't restore "${ev.key}": it doesn't name an item of a pack's content`) });
          return;
        }
        try {
          const dir = compiledDirOf(ev.packId);
          /**
           * **Every other entry is named and given nothing**, because an entry the map omits is not
           * excluded — `selectsAll` reads an absent selection as *all of its items*, and only an empty set
           * means skip. With `force` beside it, a map naming one entry would write every item of every
           * other entry over whatever the user had made of them, which is the one thing this request must
           * not do: they asked for one item back.
           */
          const include = Object.fromEntries(registeredContentKeys(ev.packId)
            .map((key) => [key, key === selection.entryKey ? new Set([selection.label]) : new Set<string>()]));
          if (!(selection.entryKey in include)) {
            reportError({ source: 'packs', operation: 'restoreContentItem', severity: 'error', error: new Error(`Can't restore ${describeContentKey(ev.key)}: "${ev.packId}" has no content entry "${selection.entryKey}"`) });
            return;
          }
          const record = applyRecord();
          const result = importCompiledContent({
            compiledDir: dir,
            include,
            mode: 'replace-on-collision',
            force: true,
            applied: record,
            verbose: true,
          });
          appliedContent.record(ev.packId, { wrote: record.written });
          const errors = Object.entries(result).flatMap(([key, counts]) => (counts.errors ?? []).map((error) => `${key}: ${error}`));
          if (errors.length > 0) {
            reportError({ source: 'packs', operation: 'restoreContentItem', severity: 'error', error: new Error(`Couldn't restore ${describeContentKey(ev.key)}:\n  ${errors.join('\n  ')}`) });
          }
          /**
           * **Only an item that was written has been decided**, which is why this reads the record rather
           * than the absence of an error: a run that could not write this item has changed nothing about
           * it, and clearing its offer would stop the user ever being asked again about a version they
           * never received. The write itself re-stamps the entry, so this is what answers an offer the
           * write happened to leave in place.
           */
          if (record.written.has(ev.key)) appliedContent.resolveOffer(ev.packId, ev.key, { choice: 'taken' });
          // The running systems read what the write changed (the brain's flows, the chat's slash commands)
          tell({ peer: 'bus' }, { type: 'PACK_CHANGED', packId: ev.packId });
        } catch (err) {
          reportError({ source: 'packs', operation: 'restoreContentItem', severity: 'error', error: err });
        }
        emitPacksList(registry, broadcast);
      },

      /** "Keep mine": the item stays as the user wrote it, and this version is not offered again */
      DISMISS_CONTENT_OFFER: (ev, { broadcast }) => {
        const offer = appliedContent.get(ev.packId).items[ev.key]?.offer;
        appliedContent.resolveOffer(ev.packId, ev.key, {
          choice: 'dismissed',
          ...(offer?.contentHash !== undefined && { contentHash: offer.contentHash }),
        });
        emitPacksList(registry, broadcast);
      },

      /**
       * "Delete it": the other answer to an item the pack stopped shipping. The entity goes and so does its
       * entry, which is what makes the decision final — there is nothing left for a later apply to describe.
       */
      DELETE_CONTENT_ITEM: (ev, { broadcast, tell }) => {
        try {
          const item = appliedContent.get(ev.packId).items[ev.key];
          const entity = contentEntity(item?.entityType, ev.key);
          // Through the owner's own delete: a flow's nodes and wiring go with it, and an entity type whose
          // pack registered a `remove` writer is removed the way that pack removes one
          if (entity) removeContentEntity(item!.entityType!, entity.id);
          appliedContent.resolveOffer(ev.packId, ev.key, { choice: 'deleted' });
          tell({ peer: 'bus' }, { type: 'PACK_CHANGED', packId: ev.packId });
        } catch (err) {
          reportError({ source: 'packs', operation: 'deleteContentItem', severity: 'error', error: err });
        }
        emitPacksList(registry, broadcast);
      },
    },
    answers: {
      INSTALL_PACK: async (args, { raise, tell, refuse }) => {
        const { packSlug, sourceKind, sha256 } = args;
        const slugClaim = registry.claimPackOperation(packSlug);
        if (!slugClaim) throw refuse('busy', operationInProgress(packSlug));
        using claims = new DisposableStack();
        claims.use(slugClaim);
        console.log(`[packs] Install requested: ${packSlug} (source kind: ${sourceKind ?? 'default'})`);
        const isGitHub = resolveInstallSourceKind(packSlug, sourceKind) === 'github';
        let activeBus: PackBusTarget | undefined;
        const deferredBus: PackBusTarget = { send: (event) => (activeBus ?? busTarget(tell)).send(event) };
        let startAccepted: (() => boolean) | undefined;
        try {
          // Yield out of `@apackdev/state`'s initial step transaction so `acceptInstalledPack`
          // runs schema DDL (`admin.declare`) outside any EARS data unit.
          await Promise.resolve();
          const result = await runInstall(packSlug, sourceKind, undefined, {
            installedPacksFile: resolveAppEnvironment().installedPacksFile,
            sha256,
            hostVersion: getAppVersion(),
            packFormat: PACK_SNAPSHOT_FORMAT,
            beforePlace: manifest => {
              if (manifest.id === HOST_PACK_ID) throw new Error('The host is not an installable pack');
              registry.catalog.assertPackSettings(manifest);
              registry.refreshCatalog();
              const catalog = registry.catalog.getSnapshot();
              if (packRecord(manifest.id).updatesWith === 'app'
                || catalog.appPackSources.some(source => source.id === manifest.id)
                || catalog.appPackSourceProblems.some(problem => problem.id === manifest.id)) {
                throw new Error(`"${manifest.id}" is an app default. Use Replace to install your own version.`);
              }
              if (manifest.id !== packSlug) {
                const idClaim = registry.claimPackOperation(manifest.id);
                if (!idClaim) throw new PackBusyError(manifest.id);
                claims.use(idClaim);
              }
            },
            accept: candidate => {
              startAccepted = acceptInstalledPack(registry, candidate.id, deferredBus);
            },
          });
          if (!recordInstalled(result.id, isGitHub ? packSlug : undefined)) {
            await teardownPack(registry, result.id, busTarget(tell));
            throw new Error(`${result.name} was installed, but its install source and enablement could not be saved`);
          }
          const committed = await commitInStep<{ problem?: string }>(
            (settle) => raise({
              type: 'COMMIT_INSTALL',
              packId: result.id,
              start: (bus) => {
                activeBus = bus;
                return startAccepted!();
              },
              settle,
            }),
          );
          if (committed.problem) {
            throw refuse('refused', `${result.name} was installed but ${committed.problem}`);
          }
          return { packSlug, packId: result.id, packName: result.name, version: result.version };
        } catch (err) {
          if (err instanceof PackBusyError) {
            await commitInStep<void>((settle) => raise({ type: 'EMIT_LIST', settle }));
            throw refuse('busy', err.message);
          }
          if (isRefusal(err) || err instanceof Cancelled) throw err;
          const message = errorMessage(err);
          console.error(`[packs] Install failed for ${packSlug}:`, message);
          await commitInStep<void>((settle) => raise({ type: 'EMIT_LIST', settle }));
          throw refuse('refused', message);
        }
      },

      REPLACE_PACK: async (args, { raise, tell, refuse }) => {
        const { packId, packSlug, sourceKind, sha256 } = args;
        const slugClaim = registry.claimPackOperation(packSlug);
        if (!slugClaim) throw refuse('busy', operationInProgress(packSlug));
        using claims = new DisposableStack();
        claims.use(slugClaim);
        console.log(`[packs] Install requested: ${packSlug} (source kind: ${sourceKind ?? 'default'})`);
        const isGitHub = resolveInstallSourceKind(packSlug, sourceKind) === 'github';
        let activeBus: PackBusTarget | undefined;
        const deferredBus: PackBusTarget = { send: (event) => (activeBus ?? busTarget(tell)).send(event) };
        let startAccepted: (() => boolean) | undefined;
        try {
          // Yield out of `@apackdev/state`'s initial step transaction so `acceptInstalledPack`
          // runs schema DDL (`admin.declare`) outside any EARS data unit.
          await Promise.resolve();
          const result = await runInstall(packSlug, sourceKind, undefined, {
            installedPacksFile: resolveAppEnvironment().installedPacksFile,
            sha256,
            hostVersion: getAppVersion(),
            packFormat: PACK_SNAPSHOT_FORMAT,
            beforePlace: manifest => {
              if (manifest.id === HOST_PACK_ID) throw new Error('The host is not an installable pack');
              registry.catalog.assertPackSettings(manifest);
              if (manifest.id !== packId) throw new Error(`Replacement expected pack "${packId}", received "${manifest.id}"`);
              if (manifest.id !== packSlug) {
                const idClaim = registry.claimPackOperation(manifest.id);
                if (!idClaim) throw new PackBusyError(manifest.id);
                claims.use(idClaim);
              }
            },
            accept: candidate => {
              startAccepted = acceptInstalledPack(registry, candidate.id, deferredBus);
            },
          });
          if (!recordInstalled(result.id, isGitHub ? packSlug : undefined)) {
            await teardownPack(registry, result.id, busTarget(tell));
            throw new Error(`${result.name} was installed, but its install source and enablement could not be saved`);
          }
          const committed = await commitInStep<{ problem?: string }>(
            (settle) => raise({
              type: 'COMMIT_INSTALL',
              packId: result.id,
              start: (bus) => {
                activeBus = bus;
                return startAccepted!();
              },
              settle,
            }),
          );
          if (committed.problem) {
            throw refuse('refused', `${result.name} was installed but ${committed.problem}`);
          }
          return { packSlug, packId: result.id, packName: result.name, version: result.version };
        } catch (err) {
          if (err instanceof PackBusyError) {
            await commitInStep<void>((settle) => raise({ type: 'EMIT_LIST', settle }));
            throw refuse('busy', err.message);
          }
          if (isRefusal(err) || err instanceof Cancelled) throw err;
          const message = errorMessage(err);
          console.error(`[packs] Install failed for ${packSlug}:`, message);
          await commitInStep<void>((settle) => raise({ type: 'EMIT_LIST', settle }));
          throw refuse('refused', message);
        }
      },

      RESTORE_PACK: async ({ packId, sourceRevision }, { raise, tell, refuse }) => {
        if (packId === HOST_PACK_ID || !PACK_ID_PATTERN.test(packId)) {
          throw refuse('refused', 'Select an installable app default');
        }
        const claim = registry.claimPackOperation(packId);
        if (!claim) throw refuse('busy', operationInProgress(packId));
        using claims = new DisposableStack();
        claims.use(claim);
        let activeBus: PackBusTarget | undefined;
        const deferredBus: PackBusTarget = { send: (event) => (activeBus ?? busTarget(tell)).send(event) };
        let startAccepted: (() => boolean) | undefined;
        try {
          registry.refreshCatalog();
          const catalog = registry.catalog.getSnapshot();
          const source = catalog.appPackSources.find(source => source.id === packId);
          if (!source || catalog.appPackSourceProblems.some(problem => problem.id === packId)) {
            throw new Error(`App default "${packId}" is unavailable; refresh to see source diagnostics`);
          }
          if (source.sourceRevision !== sourceRevision) {
            throw new Error(`App default "${packId}" changed; refresh before restoring`);
          }
          const { packsDir, installedPacksFile } = resolveAppEnvironment();
          // Yield out of `@apackdev/state`'s initial step transaction before `acceptInstalledPack` runs schema DDL.
          await Promise.resolve();
          const result = await restoreShippedPack(packId, source.dir, packsDir, {
            installedPacksFile,
            expectedSourceRevision: sourceRevision,
            hostVersion: getAppVersion(),
            packFormat: PACK_SNAPSHOT_FORMAT,
            beforePlace: manifest => registry.catalog.assertPackSettings(manifest),
            accept: candidate => {
              startAccepted = acceptInstalledPack(registry, candidate.id, deferredBus);
            },
          });
          const committed = await commitInStep<{ problem?: string }>(
            (settle) => raise({
              type: 'COMMIT_INSTALL',
              packId,
              start: (bus) => {
                activeBus = bus;
                return startAccepted!();
              },
              settle,
            }),
          );
          if (committed.problem) {
            throw refuse('refused', `${result.name} was restored but ${committed.problem}`);
          }
          return { packId, packName: result.name, version: result.version };
        } catch (err) {
          if (isRefusal(err) || err instanceof Cancelled) throw err;
          throw refuse('refused', errorMessage(err));
        }
      },

      UNINSTALL_PACK: async ({ packId }, { raise, tell, refuse }) => {
        if (packId === HOST_PACK_ID) {
          throw refuse('refused', `"${packId}" is part of apack, so it can't be uninstalled`);
        }
        // The id names the directory the uninstall deletes, so only an installed pack's own is taken
        if (!isInstalled(packId)) {
          throw refuse('refused', `"${packId}" is not an installed pack`);
        }
        const claim = registry.claimPackOperation(packId);
        if (!claim) throw refuse('busy', operationInProgress(packId));
        using claims = new DisposableStack();
        claims.use(claim);
        console.log(`[packs] Uninstall requested: ${packId}`);
        try {
          const cacheDir = fs.realpathSync(path.join(resolveAppEnvironment().packsDir, packId));
          await runUninstall(packId, undefined, { installedPacksFile: resolveAppEnvironment().installedPacksFile });
          await teardownPack(registry, packId, busTarget(tell));
          await commitInStep<void>((settle) => raise({ type: 'COMMIT_UNINSTALL', packId, cacheDir, settle }));
          return { packId };
        } catch (err) {
          if (isRefusal(err) || err instanceof Cancelled) throw err;
          const message = errorMessage(err);
          console.error(`[packs] Uninstall failed for ${packId}:`, message);
          throw refuse('refused', message);
        }
      },

      UPDATE_APP_PACK: async ({ packId, sourceRevision }, { raise, tell, refuse }) => {
        const claim = registry.claimPackOperation(packId);
        if (!claim) throw refuse('busy', operationInProgress(packId));
        using claims = new DisposableStack();
        claims.use(claim);
        let activeBus: PackBusTarget | undefined;
        const deferredBus: PackBusTarget = { send: (event) => (activeBus ?? busTarget(tell)).send(event) };
        let startAccepted: (() => boolean) | undefined;
        let enabled = false;
        try {
          registry.refreshCatalog();
          const catalog = registry.catalog.getSnapshot();
          const source = catalog.appPackSources.find(source => source.id === packId);
          if (!source || catalog.appPackSourceProblems.some(problem => problem.id === packId)) {
            throw new Error(`App source "${packId}" is unavailable; refresh to see source diagnostics`);
          }
          if (source.sourceRevision !== sourceRevision) {
            throw new Error(`App source "${packId}" changed; refresh before updating`);
          }
          const { packsDir, installedPacksFile } = resolveAppEnvironment();
          // Yield out of `@apackdev/state`'s initial step transaction before `acceptInstalledPack` runs schema DDL.
          await Promise.resolve();
          const result = await updateShippedPack(packId, source.dir, packsDir, {
            installedPacksFile,
            expectedSourceRevision: sourceRevision,
            hostVersion: getAppVersion(),
            packFormat: PACK_SNAPSHOT_FORMAT,
            beforePlace: manifest => registry.catalog.assertPackSettings(manifest),
            accept: candidate => {
              enabled = packRecord(packId).enabled;
              if (enabled) startAccepted = acceptInstalledPack(registry, candidate.id, deferredBus);
            },
          });
          const committed = await commitInStep<{ problem?: string }>(
            (settle) => raise({
              type: 'COMMIT_UPDATE',
              packId,
              enabled,
              ...(startAccepted
                ? {
                    start: (bus: PackBusTarget) => {
                      activeBus = bus;
                      return startAccepted!();
                    },
                  }
                : {}),
              settle,
            }),
          );
          if (committed.problem) {
            throw refuse('refused', `${result.name} was updated but ${committed.problem}`);
          }
          return { packId, version: result.version };
        } catch (err) {
          if (isRefusal(err) || err instanceof Cancelled) throw err;
          await commitInStep<void>((settle) => raise({ type: 'EMIT_LIST', settle }));
          throw refuse('refused', errorMessage(err));
        }
      },

      UPDATE_PACK: async ({ packId }, { raise, tell, refuse }) => {
        const entry = packRecord(packId);
        if (entry.updatesWith === 'app' || !entry.installedFrom) {
          throw refuse(
            'refused',
            entry.updatesWith === 'app' ? 'Use the selected app-source update for an app-managed pack' : 'Pack has no update source',
          );
        }
        const claim = registry.claimPackOperation(packId);
        if (!claim) throw refuse('busy', operationInProgress(packId));
        using claims = new DisposableStack();
        claims.use(claim);

        const sourceSlug = entry.installedFrom.split('@')[0];
        // Install the release the update check found (it may be a beta prerelease); fall back to latest
        const target = entry.availableTag ? `${sourceSlug}@${entry.availableTag}` : sourceSlug;
        console.log(`[packs] Update requested: ${packId} from ${target}`);

        let activeBus: PackBusTarget | undefined;
        const deferredBus: PackBusTarget = { send: (event) => (activeBus ?? busTarget(tell)).send(event) };
        let startAccepted: (() => boolean) | undefined;
        try {
          await Promise.resolve();
          const result = await installPackFromGitHub(target, undefined, {
            hostVersion: getAppVersion(),
            packFormat: PACK_SNAPSHOT_FORMAT,
            beforePlace: manifest => {
              if (manifest.id !== packId) throw new Error(`${target} holds the pack "${manifest.id}", not "${packId}"`);
              registry.catalog.assertPackSettings(manifest);
            },
            accept: candidate => {
              if (entry.enabled) startAccepted = acceptInstalledPack(registry, candidate.id, deferredBus);
            },
          });
          if (!recordUpdateInstalled(packId)) {
            if (entry.enabled) await teardownPack(registry, packId, busTarget(tell));
            else registry.refreshCatalog();
            throw new Error(`Updated ${packId}, but its update record could not be saved`);
          }
          const committed = await commitInStep<{ problem?: string }>(
            (settle) => raise({
              type: 'COMMIT_UPDATE',
              packId,
              enabled: entry.enabled,
              ...(startAccepted
                ? {
                    start: (bus: PackBusTarget) => {
                      activeBus = bus;
                      return startAccepted!();
                    },
                  }
                : {}),
              settle,
            }),
          );
          if (committed.problem) {
            throw refuse('refused', `Updated to ${result.version} but ${committed.problem}`);
          }
          return { packId, version: result.version };
        } catch (err) {
          if (isRefusal(err) || err instanceof Cancelled) throw err;
          const message = errorMessage(err);
          console.error(`[packs] Update failed for ${packId}:`, message);
          await commitInStep<void>((settle) => raise({ type: 'EMIT_LIST', settle }));
          throw refuse('refused', message);
        }
      },

      TOGGLE_PACK_ENABLED: async ({ packId }, { raise, tell, signal, refuse }) => {
        if (packId === HOST_PACK_ID) throw refuse('refused', `"${packId}" is part of apack`);

        let claim = registry.claimPackOperation(packId);
        while (!claim) {
          // The pack's own disable is still tearing down: wait for it to settle and then apply the new toggle
          const teardown = teardowns.get(packId);
          if (!teardown) {
            // Refused as every operation on a busy pack is, and said so: each window shows the state that holds
            reportError({ source: 'packs', operation: 'setPackEnabled', severity: 'error', error: new Error(operationInProgress(packId)) });
            if (isInstalled(packId)) {
              await commitInStep<void>((settle) => raise({ type: 'EMIT_ENABLED', packId, enabled: packRecord(packId).enabled, settle }));
            }
            throw refuse('busy', operationInProgress(packId));
          }
          await teardown;
          // If the asking client disconnected before we acquired the claim or mutated disk, stop cleanly.
          if (signal.aborted) throw new Cancelled('toggle cancelled while waiting for teardown');
          claim = registry.claimPackOperation(packId);
        }

        using claims = new DisposableStack();
        claims.use(claim);
        if (!isInstalled(packId)) {
          const message = `${packId} is not an installed pack`;
          reportError({ source: 'packs', operation: 'setPackEnabled', severity: 'error', error: new Error(message) });
          throw refuse('refused', message);
        }
        const entry = packRecord(packId);
        const newEnabled = !entry.enabled;

        try {
          if (newEnabled) {
            registry.refreshCatalog(resolveAppEnvironment().packsDir);
            registry.catalog.assertPackEnabled(packId, true);
          }
        } catch (error) {
          const message = errorMessage(error);
          reportError({ source: 'packs', operation: 'setPackEnabled', severity: 'error', error: new Error(message) });
          await commitInStep<void>((settle) => raise({ type: 'EMIT_ENABLED', packId, enabled: entry.enabled, settle }));
          throw refuse('refused', message);
        }

        if (!setPackEnabled(packId, newEnabled)) {
          const message = `Couldn't save that ${packId} is ${newEnabled ? 'enabled' : 'disabled'}; the current state is unchanged.`;
          reportError({ source: 'packs', operation: 'setPackEnabled', severity: 'error', error: new Error(message) });
          await commitInStep<void>((settle) => raise({ type: 'EMIT_ENABLED', packId, enabled: entry.enabled, settle }));
          throw refuse('refused', message);
        }

        if (!newEnabled) {
          const hadSystems = registry.getRegisteredPackSystemIds(packId).length > 0;
          if (!hadSystems) {
            await Promise.resolve();
            await teardownPack(registry, packId, busTarget(tell));
            await commitInStep<void>((settle) => raise({ type: 'COMMIT_DISABLE', packId, emitEnabled: true, settle }));
            return { packId, enabled: false };
          }
          let resolveTeardown!: () => void;
          const teardownGate = new Promise<void>((resolve) => { resolveTeardown = resolve; });
          teardowns.set(packId, teardownGate);
          try {
            await commitInStep<void>((settle) => raise({ type: 'EMIT_ENABLED', packId, enabled: false, settle }));
            await teardownPack(registry, packId, busTarget(tell));
            await commitInStep<void>((settle) => raise({ type: 'COMMIT_DISABLE', packId, emitEnabled: false, settle }));
            return { packId, enabled: false };
          } finally {
            teardowns.delete(packId);
            claims.dispose();
            resolveTeardown();
          }
        }

        // Yield out of `@apackdev/state`'s initial step transaction so `prepareActivatePack` runs
        // schema DDL (`admin.declare`) outside any EARS data unit before `COMMIT_ENABLE` runs data writes.
        await Promise.resolve();
        const prepared = prepareActivatePack(registry, packId);
        try {
          await commitInStep<void>((settle) => raise({
            type: 'COMMIT_ENABLE',
            packId,
            ...(prepared ? { start: (bus: PackBusTarget) => prepared.start(bus) } : {}),
            settle,
          }));
        } catch (err) {
          prepared?.abort();
          throw err;
        }
        return { packId, enabled: true };
      },

      DEV_RELOAD: async (args, { raise, refuse }) => {
        const env = resolveAppEnvironment().env;
        if ((env !== 'development' && env !== 'test') || !isDevPackRequestAuthorized(args)) {
          throw refuse('forbidden', 'Dev pack reload is only available over the local control socket in development or test.');
        }
        const claim = registry.claimPackOperation(args.packId);
        if (!claim) throw refuse('busy', 'another operation on this pack is in progress');
        using claims = new DisposableStack();
        claims.use(claim);
        let prepared: Awaited<ReturnType<typeof preparePackReload>> | undefined;
        try {
          prepared = await preparePackReload(registry, args.packId);
          const outcome = await commitInStep<DevPackCommitOutcome>(
            (settle) => raise({ type: 'COMMIT_DEV', commit: (bus) => prepared!.commit(bus), settle }),
          );
          if (!outcome.ok) throw refuse('refused', outcome.problem);
          return { ok: true as const };
        } catch (err) {
          prepared?.abort();
          if (isRefusal(err) || err instanceof Cancelled) throw err;
          throw refuse('refused', errorMessage(err));
        }
      },

      DEV_INSTALL: async (args, { raise, refuse }) => {
        const env = resolveAppEnvironment().env;
        if ((env !== 'development' && env !== 'test') || !isDevPackRequestAuthorized(args)) {
          throw refuse('forbidden', 'Dev pack install is only available over the local control socket in development or test.');
        }
        try {
          const prepared = await prepareDevPackInstall(registry, args.root);
          try {
            const outcome = await commitInStep<DevPackCommitOutcome>(
              (settle) => raise({ type: 'COMMIT_DEV', commit: (bus) => prepared.commit(bus), settle }),
            );
            if (!outcome.ok) throw refuse('refused', outcome.problem);
            return { packId: prepared.id };
          } catch (err) {
            prepared.abort();
            throw err;
          } finally {
            prepared.release();
          }
        } catch (err) {
          if (err instanceof DevPackBusyError) throw refuse('busy', err.message);
          if (isRefusal(err) || err instanceof Cancelled) throw err;
          throw refuse('refused', errorMessage(err));
        }
      },
    },
  });
}

const _contractMatches: StateMatchesContract<ReturnType<typeof createPacksSystem>, Contract> = true;
void _contractMatches;
