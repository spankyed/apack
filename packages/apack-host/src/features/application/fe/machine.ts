// The app shell: the host `application` feature's frontend state, running on one per-window `@apackdev/state`
// `System` alongside every host and pack surface. Its I/O arrives as options (types.ts); the renderer composes it
// with the API client and the window, a pack's tests with fakes.
import {
  given,
  system,
  windowFrame,
  type Asks,
  type Clock,
  type Defect,
  type Handle,
  type State,
  type System,
  type Value,
  type ViewHost,
  type WireOrigin,
} from '@apackdev/state';
import {
  hostClock,
  isState,
  processHotkeys,
  type HostShellEvent,
  type HostShellState,
  type ShellPanelSizes,
  type Surface,
  type SurfaceEvent,
} from '@apackdev/sdk/fe';
import { splitRef } from '@apackdev/sdk/ids';
import { _askOverClient, _CALL_KEY, newCall, senderSuffix, type Message } from '@apackdev/sdk/events';
import { reportError } from '@apackdev/sdk/logger';
import { _isFeHostBound } from '@apackdev/sdk/runtime';
import { isPlainObject } from '@apackdev/sdk/utils/pure';
import { wallClock } from './clock.ts';
import {
  selectDefaultSurfaceDeclaration,
  getEligibleSurface,
  selectSurfaceDeclaration,
} from '../../../fe/surface-selection.ts';
import { surfaceNavigationItems } from '../../../fe/surface-navigation.ts';
import { notifySurfaceActor, sendToSurfaceActor } from '../../../fe/surface-delivery.ts';
import { HOST } from '../../../refs.ts';
import { hostState } from '../../../state.ts';
import { attachMessageOrigin, messageOrigin } from '../../../transport/link-protocol.ts';
import {
  checkEntityOpening,
  createEntityOpeningState,
  type EntityOpeningShape,
  type EntityOpeningState,
} from './entity-opening.ts';
import { subscribeConnection } from './connection.ts';
import { listenHotkeys, listenMouse } from './input.ts';
import {
  chatMaximized,
  chatRestored,
  initialPanelSizes,
  inspectionToggled,
  resized,
} from './layout.ts';
import {
  announcePackClientReady,
  createPackFrontendLoaderState,
  type PackFrontendLoaderState,
} from './pack-frontends.ts';
import { historyAfter, neighbourOf, withHostLast } from './surfaces.ts';
import type {
  ShellContext,
  ShellEvent,
  ShellOptions,
  ShellParams,
  SurfaceRequest,
} from './types.ts';

/** The title of the page that says the backend has not answered, which is the page a connection takes down */
const UNREACHABLE = 'Unable to connect';

const ROLE_PEERS = ['role:brain', 'role:code'] as const;

export type ShellShape = {
  data: ShellContext;
  starts: {
    entityOpening: EntityOpeningState;
    packLoader: PackFrontendLoaderState;
  };
  states: {
    onboarding: {
      states: {
        letter: {};
        wizard: {};
      };
    };
    running: {
      states: {
        connecting: {};
        unreachable: {};
        connected: {};
      };
    };
    error: {};
  };
};

/**
 * Compiles only while the shell accepts every event the SDK's `HostShellEvent` lets frontend code send, and holds
 * the state `HostShellState` lets frontend code read: a change to either side fails the typecheck here, not a pack
 * at runtime.
 */
function satisfiesHostShell<_Contract extends [true, true]>(): void {}
satisfiesHostShell<[
  [HostShellEvent] extends [ShellEvent] ? true : false,
  ShellContext extends HostShellState ? true : false,
]>();

/** Whether a pack frontend may still add surfaces: the loaded packs not read yet, or a load running or queued */
function packFrontendsPending(context: Pick<ShellContext, 'loadedPacksRead' | 'packLoadRunning' | 'packLoadQueued'>): boolean {
  return !context.loadedPacksRead || context.packLoadRunning || context.packLoadQueued;
}

/**
 * What the user is told when a surface isn't here: the title and the detail, for `notify.error`.
 *
 * Opening and sending can each be refused at once or after waiting for pack frontends, and one function writes
 * every one of those so the wording can't differ by which branch the app happened to take.
 */
function refusal({ surface, select, sender }: SurfaceRequest, detail?: string): [string, string] {
  const suffix = senderSuffix(sender);
  return [`Couldn't ${select ? 'open' : 'reach'} ${surface}`, `${detail ?? `No surface is declared at "${surface}".`}${suffix && ` Sent${suffix}.`}`];
}

function resolveWindowClock(override?: Clock): Clock {
  if (override) return override;
  if (_isFeHostBound()) {
    const feClock = hostClock();
    if (feClock) return feClock;
  }
  return wallClock;
}

function stripCallKey(event: SurfaceEvent): SurfaceEvent {
  if (!(_CALL_KEY in event)) return event;
  return Object.fromEntries(Object.entries(event).filter(([key]) => key !== _CALL_KEY)) as SurfaceEvent;
}

export interface ShellRuntime {
  /** The per-window `@apackdev/state` frontend system running `host/application` and every active surface. */
  readonly system: System;
  /** Starts the shell state, initial surfaces, and window/connection/catalog listeners. Returns `this`. */
  start(): this;
  /** Stops the shell, all running surfaces, and all listeners cleanly. Idempotent. */
  stop(): void;
  /** Sends an event to the `host/application` shell state. */
  send(event: ShellEvent): void;
  /** Reads the current `host/application` state snapshot directly from `system`. */
  read(): Value<ShellShape> | undefined;
  /** Resolves a registered surface object by ref from the frontend pack registry. */
  surface(ref: string): Surface | undefined;
  /** Resolves the shell's ordered surfaces from the frontend pack registry. */
  surfaces(): readonly Surface[];
  /** Reads a running surface's current `@apackdev/state` snapshot by ref. */
  readSurface<D = Record<string, unknown>>(ref: string): { readonly at?: string; readonly data: D } | undefined;
  /** Sends an event directly to a running surface by ref. */
  sendToSurface(ref: string, event: SurfaceEvent): void;
  /** Reads the entity-opening child state (for diagnostics and tests). */
  entityOpening(): Value<EntityOpeningShape> | undefined;
  /** Observes events delivered to the shell and its running surfaces (for diagnostics, E2E and drive). */
  onEvent(listener: (record: { to: string; event: SurfaceEvent }) => void): { unsubscribe(): void };
}

interface ShellRuntimeBridge {
  isConnected(): boolean;
  hasSurface(ref: string): boolean;
  afterExternalStep(): void;
}

/**
 * The host `application` frontend `@apackdev/state` definition.
 * Exported directly so `apack-state-graph` can analyze the shell state graph and `HostSurfaces` can type it.
 */
export function createShellState(options: ShellOptions, runtime: ShellRuntimeBridge) {
  const { packs, catalog, client, packFrontends, storage, notify, target } = options;

  const entityOptions = {
    client,
    catalog,
    bindings: () => packs.surfaceBindings(),
    isConnected: () => runtime.isConnected(),
    hasSurface: (ref: string) => runtime.hasSurface(ref),
  };

  const entityOpeningState = createEntityOpeningState(entityOptions);
  const packLoaderState = createPackFrontendLoaderState(client, packFrontends);

  const selectedDefaultSurfaceId = (
    surfaceIds: readonly string[],
    acceptedPackRuntimes: Readonly<Record<string, string>>,
  ): string | undefined => {
    const declaration = selectDefaultSurfaceDeclaration(catalog);
    if (!declaration) return undefined;
    const bindings = packs.surfaceBindings();
    const binding = bindings.get(declaration.featureRef);
    const accepted = getEligibleSurface(catalog, bindings, declaration.featureRef);
    if (!accepted || !surfaceIds.includes(accepted.id)) return undefined;
    if (binding?.registrationId !== undefined && acceptedPackRuntimes[binding.packId] !== binding.registrationId) {
      return undefined;
    }
    return accepted.id;
  };

  const currentSurface = (
    surfaceIds: readonly string[],
    acceptedPackRuntimes: Readonly<Record<string, string>>,
    ref: string,
  ): Surface | undefined => {
    const bindings = packs.surfaceBindings();
    const binding = bindings.get(ref);
    const accepted = getEligibleSurface(catalog, bindings, ref);
    if (!accepted || !surfaceIds.includes(accepted.id)) return undefined;
    if (binding?.registrationId !== undefined && acceptedPackRuntimes[binding.packId] !== binding.registrationId) {
      return undefined;
    }
    return accepted;
  };

  const unavailable = (ref: string): string | undefined => {
    const declaration = selectSurfaceDeclaration(catalog, ref);
    if (declaration?.origin === 'native') return declaration.enabled === true ? undefined : `The pack providing "${ref}" is disabled.`;
    if (catalog.status() !== 'ready') return catalog.status() === 'loading' ? undefined : 'Surface declarations are unavailable.';
    if (!declaration) return `No surface is declared at "${ref}".`;
    if (declaration.origin === 'source') return `The pack providing "${ref}" is not installed.`;
    if (declaration.enabled !== true) return `The pack providing "${ref}" is disabled.`;
  };

  /** Sizes the user chose, which the next window opens with; sizes set for the moment are assigned without it */
  const saved = (sizes: ShellPanelSizes): ShellPanelSizes => {
    storage.savePanelSizes(sizes);
    return sizes;
  };

  const supersedeWaitingOpens = (
    awaitingSurface: readonly (SurfaceRequest & { events: SurfaceEvent[] })[],
  ): Array<SurfaceRequest & { events: SurfaceEvent[] }> => awaitingSurface
    .filter((request) => !request.select || request.entityToken || request.events.length > 0)
    .map((request) => (request.select && !request.entityToken ? { ...request, select: false } : request));

  const applyShellState = (
    event: Extract<ShellEvent, { type: 'CLIENT_CONNECTED' }>,
    data: { readonly ownsLastActiveSurface: boolean; readonly activeSurfaceId: string; readonly surfaceIds: readonly string[] },
    raise: (ev: ShellEvent) => void,
  ): Partial<ShellContext> => {
    const { surfaceVisibility, lastActiveSurface } = event;
    const patch: Partial<ShellContext> = { surfaceVisibility };
    if (data.ownsLastActiveSurface && lastActiveSurface) patch.wantsDefaultSurface = false;
    if (!data.ownsLastActiveSurface || !lastActiveSurface || lastActiveSurface === data.activeSurfaceId) return patch;
    if (data.surfaceIds.includes(lastActiveSurface)) {
      raise({ type: 'SELECT_SURFACE_BY_SHELL', surface: lastActiveSurface });
    } else {
      patch.pendingSurfaceId = lastActiveSurface;
    }
    return patch;
  };

  return hostState<ShellShape, ShellEvent>()({
    initial: 'running',
    data: {
      surfaceIds: given,
      surfaceVisibility: {},
      commands: [],
      activeSurfaceId: given,
      defaultSurfaceId: given,
      wantsDefaultSurface: given,
      surfaceHistory: given,
      historyIndex: 0,
      surfaceGenerations: given,
      defaultToggles: { canvas: false },
      panelSizes: given,
      hotkeysDisabled: false,
      hotkeys: {},
      ownsLastActiveSurface: given,
      pendingSurfaceId: given,
      awaitingSurface: [],
      busSubscribed: false,
      packLoadRunning: false,
      packLoadQueued: false,
      packFrontendsNeedRefresh: false,
      acceptedPackRuntimes: {},
      packsWithFrontend: [],
      packsUnloadedWhileLoading: [],
      loadedPacksRead: false,
    },
    starts: () => ({
      entityOpening: entityOpeningState,
      packLoader: packLoaderState,
    }),
    setup: ({ raise }) => {
      const raiseAndFlush = (event: ShellEvent) => {
        raise(event);
        runtime.afterExternalStep();
      };
      const stopCatalog = catalog.subscribe(() => raiseAndFlush({ type: 'SURFACE_DECLARATIONS_CHANGED' }));
      const stopHotkeys = listenHotkeys(target, raiseAndFlush);
      const stopMouse = listenMouse(target, raiseAndFlush);
      return () => {
        stopMouse();
        stopHotkeys();
        stopCatalog();
      };
    },
    states: {
      onboarding: {
        initial: 'letter',
        on: {
          ONBOARDING_COMPLETE: (_event, { data }) => ({
            at: 'running.connected',
            data: { panelSizes: saved(chatRestored(data.panelSizes)) },
          }),
        },
        states: {
          letter: {
            on: {
              CLOSE_DEV_LETTER: (_event, { raise }) => {
                const threads = packs.designation('threads');
                if (threads) raise({ type: 'SELECT_SURFACE', surface: threads });
                return { at: 'onboarding.wizard' };
              },
            },
          },
          wizard: {},
        },
      },
      running: {
        initial: 'connecting',
        states: {
          connecting: {
            // Half a minute without a connection is when the user is told, and never when the shell stops waiting
            // for one: a clock says how long it has been, and cannot say that the backend will not answer.
            run: async ({ sleep }) => {
              await sleep(30_000);
              return { at: 'running.unreachable' };
            },
            failed: () => {},
            on: {
              CLIENT_CONNECTED: (event, { data, raise }) => {
                const applied = applyShellState(event, data, raise);
                if (event.hasOnboarded === false) {
                  return {
                    at: 'onboarding.letter',
                    data: {
                      ...applied,
                      // Maximized for the moment, so not saved
                      panelSizes: { ...data.panelSizes, chatMaximized: true },
                    },
                  };
                }
                return { at: 'running.connected', data: applied };
              },
            },
          },
          // Still waiting, with the user told. A connection that arrives now takes the page down and carries on:
          // a backend slow to start on a busy machine, or on a first boot, is not one that failed.
          unreachable: {
            run: async ({ outside, onExit }) => {
              onExit(() => notify.clearErrorPage(UNREACHABLE));
              const details = await outside(() => client.describeConnection());
              notify.errorPage(UNREACHABLE, details);
            },
            failed: () => {},
            on: {
              CLIENT_CONNECTED: (event, { data, raise }) => {
                const applied = applyShellState(event, data, raise);
                if (event.hasOnboarded === false) {
                  return {
                    at: 'onboarding.letter',
                    data: {
                      ...applied,
                      panelSizes: { ...data.panelSizes, chatMaximized: true },
                    },
                  };
                }
                return { at: 'running.connected', data: applied };
              },
            },
          },
          connected: {
            on: {
              // The backend reconnected (after a crash and restart, say)
              CLIENT_CONNECTED: (event, { data, raise }) => ({
                at: 'running.connected',
                data: applyShellState(event, data, raise),
              }),
            },
          },
        },
      },
      // The backend failed for good and said so: nothing but a reload brings the window back from here
      error: {},
    },
    on: {
      DELIVER_ENTITY: (event, { tell }) => {
        tell({ peer: 'shellDeliver' }, { type: 'DELIVER', ref: event.surface, event: event.event });
      },

      NOTIFY_ERROR: (event, { tell }) => {
        tell({ peer: 'shellNotify' }, { type: 'ERROR', title: event.title, detail: event.detail });
      },

      SURFACE_DECLARATIONS_CHANGED: (_event, { data, raise, tell, child }) => {
        const claimed = selectedDefaultSurfaceId(data.surfaceIds, data.acceptedPackRuntimes) ?? null;
        const patch: Partial<ShellContext> = { defaultSurfaceId: claimed };
        if (data.wantsDefaultSurface && !data.pendingSurfaceId && claimed) {
          raise({ type: 'SELECT_SURFACE_BY_SHELL', surface: claimed });
        }
        // A frontend may be admitted before its declaration frame reaches this window. Reconcile
        // from accepted bindings when that frame arrives, without keeping a second pending inventory.
        const bindings = packs.surfaceBindings();
        const changedOwners = new Set([...bindings]
          .filter(([ref, accepted]) => accepted.registrationId
            && getEligibleSurface(catalog, bindings, ref)
            && (!data.surfaceIds.includes(ref) || data.acceptedPackRuntimes[accepted.packId] !== accepted.registrationId))
          .map(([, accepted]) => accepted.packId));
        const pending = new Set<string>();
        for (const packId of changedOwners) {
          const accepted = [...bindings.values()].filter((binding) => binding.packId === packId);
          if (!accepted.every((binding) => getEligibleSurface(catalog, bindings, binding.binding.id))) continue;
          pending.add(packId);
          raise({
            type: 'PACK_FRONTEND_LOADED',
            packId,
            registrationId: accepted[0]!.registrationId!,
            surfaceIds: accepted.map((binding) => binding.binding.id),
          });
        }
        const waiting: Array<SurfaceRequest & { events: SurfaceEvent[] }> = [];
        for (const request of data.awaitingSurface) {
          if (currentSurface(data.surfaceIds, data.acceptedPackRuntimes, request.surface)) {
            raise(request.select
              ? { type: 'OPEN_SURFACE', surface: request.surface, events: request.events, entityToken: request.entityToken }
              : { type: 'SEND_TO_SURFACE', surface: request.surface, events: request.events, ...request.sender, answering: request.answering, call: request.call });
          } else if (
            unavailable(request.surface)
            || (catalog.status() === 'ready' && !packFrontendsPending(data) && !pending.has(splitRef(request.surface)?.packId ?? ''))
          ) {
            if (request.entityToken) {
              tell(child('entityOpening'), {
                type: 'REFUSED',
                token: request.entityToken,
                detail: unavailable(request.surface) ?? `The surface "${request.surface}" could not be loaded.`,
              });
            } else if (!request.answering) {
              const [title, detail] = refusal(
                request,
                unavailable(request.surface)
                  ?? (selectSurfaceDeclaration(catalog, request.surface) ? `The surface "${request.surface}" could not be loaded.` : undefined),
              );
              tell({ peer: 'shellNotify' }, { type: 'ERROR', title, detail });
            } else {
              const suffix = senderSuffix(request.sender);
              tell({ peer: 'shellNotify' }, {
                type: 'WARN',
                args: [`[shell] Dropped an answer for "${request.surface}": no surface is registered there${suffix && `, answering${suffix}`}`],
              });
            }
          } else {
            waiting.push(request);
          }
        }
        patch.awaitingSurface = waiting;
        if (data.pendingSurfaceId) {
          if (unavailable(data.pendingSurfaceId)) patch.pendingSurfaceId = null;
          else if (currentSurface(data.surfaceIds, data.acceptedPackRuntimes, data.pendingSurfaceId)) {
            raise({ type: 'SELECT_SURFACE_BY_SHELL', surface: data.pendingSurfaceId });
          }
        }
        tell(child('entityOpening'), { type: 'CHANGED' });
        return { data: patch };
      },

      APPLICATION_HOTKEYS: (event) => ({ data: { hotkeys: event.hotkeys } }),

      BUS_SUBSCRIBED: (_event, { data, tell, child }) => {
        if (!data.packFrontendsNeedRefresh) {
          for (const packId of data.packsWithFrontend) {
            const registrationId = data.acceptedPackRuntimes[packId]!;
            tell({ peer: 'shellHost' }, { type: 'ANNOUNCE_PACK_READY', packId, registrationId });
          }
        }
        if (data.packLoadRunning) {
          return { data: { busSubscribed: true, packLoadQueued: true } };
        }
        tell(child('packLoader'), {
          type: 'START',
          acceptedPackRuntimes: data.acceptedPackRuntimes,
          refresh: data.packFrontendsNeedRefresh,
        });
        return { data: { busSubscribed: true, packLoadRunning: true, packLoadQueued: false } };
      },

      BUS_CONNECTION_LOST: (_event, { tell, child }) => {
        tell(child('entityOpening'), { type: 'CANCEL' });
        // Stop the attempt, not the accepted frontend. The next authoritative read determines removals.
        tell(child('packLoader'), { type: 'STOP' });
        return {
          data: {
            busSubscribed: false,
            packLoadRunning: false,
            packLoadQueued: false,
            packFrontendsNeedRefresh: true,
            packsUnloadedWhileLoading: [],
          },
        };
      },

      LOAD_PACK_FRONTENDS: (_event, { data, tell, child }) => {
        if (!data.busSubscribed) return;
        if (data.packLoadRunning) {
          return { data: { packLoadQueued: true } };
        }
        tell(child('packLoader'), {
          type: 'START',
          acceptedPackRuntimes: data.acceptedPackRuntimes,
          refresh: data.packFrontendsNeedRefresh,
        });
        return { data: { packLoadRunning: true, packLoadQueued: false } };
      },

      PACK_FRONTENDS_SETTLED: (event, { data, raise, tell, child }) => {
        const { loadedPacksError, failedPacks } = event;
        const refresh = data.packFrontendsNeedRefresh && (!!loadedPacksError || !!failedPacks?.length);
        const patch: Partial<ShellContext> = { packFrontendsNeedRefresh: refresh };

        // A refused replacement unloads the frontend it would have replaced: that one no longer matches what this
        // connection runs, its systems were never told it is ready, and its settings binding ended with the
        // previous connection. The next run loads the pack afresh.
        const refusedIncumbents = (failedPacks ?? []).map((failed) => failed.packId).filter((id) => id in data.acceptedPackRuntimes);
        const acceptedPackRuntimes = Object.fromEntries(
          Object.entries(data.acceptedPackRuntimes).filter(([id]) => !refusedIncumbents.includes(id)),
        );
        for (const packId of refusedIncumbents) {
          raise({ type: 'PACK_SURFACES_UNLOADED', packId, refused: true });
        }

        // Every result of the run that finished has arrived, so nothing is left to drop
        if (data.packsUnloadedWhileLoading.length > 0) patch.packsUnloadedWhileLoading = [];

        if (data.packLoadQueued) {
          patch.packLoadQueued = false;
          tell(child('packLoader'), { type: 'START', acceptedPackRuntimes, refresh });
        } else {
          patch.packLoadRunning = false;
          tell(child('packLoader'), { type: 'STOP' });
          // Loading has settled: a surface still asked for is one no loaded pack provides
          if (data.awaitingSurface.length > 0 && catalog.status() !== 'loading') {
            const refused = data.awaitingSurface;
            patch.awaitingSurface = [];
            for (const request of refused) {
              if (request.entityToken) {
                tell(child('entityOpening'), {
                  type: 'REFUSED',
                  token: request.entityToken,
                  detail: unavailable(request.surface) ?? `The surface "${request.surface}" could not be loaded.`,
                });
              } else if (!request.answering) {
                const [title, detail] = refusal(
                  request,
                  unavailable(request.surface)
                    ?? (selectSurfaceDeclaration(catalog, request.surface) ? `The surface "${request.surface}" could not be loaded.` : undefined),
                );
                tell({ peer: 'shellNotify' }, { type: 'ERROR', title, detail });
              } else {
                const suffix = senderSuffix(request.sender);
                tell({ peer: 'shellNotify' }, {
                  type: 'WARN',
                  args: [`[shell] Dropped an answer for "${request.surface}": no surface is registered there${suffix && `, answering${suffix}`}`],
                });
              }
            }
          }
        }

        if (loadedPacksError) {
          const firstRead = !data.loadedPacksRead;
          if (firstRead) {
            tell({ peer: 'shellNotify' }, {
              type: 'ERROR',
              title: "Add-on packs couldn't be loaded",
              detail: loadedPacksError,
              warn: ['[shell] Failed to read the loaded packs:', loadedPacksError],
            });
          } else {
            tell({ peer: 'shellNotify' }, {
              type: 'WARN',
              args: ['[shell] Failed to read the loaded packs:', loadedPacksError],
            });
          }
        } else if (!data.loadedPacksRead) {
          patch.loadedPacksRead = true;
        }

        if (failedPacks?.length) {
          const names = failedPacks.map((p) => p.packId).join(', ');
          const reason = (p: { packId: string; error: string }) =>
            refusedIncumbents.includes(p.packId) ? `${p.error} Its previous frontend was unloaded.` : p.error;
          const details = failedPacks.map((p) => `${p.packId}: ${reason(p)}`).join('\n');
          tell({ peer: 'shellNotify' }, {
            type: 'ERROR',
            title: `Couldn't load ${names}`,
            detail: failedPacks.map(reason).join('\n'),
            warn: [`[shell] Failed to load the frontend of ${names}:\n${details}`],
          });
        }

        return { data: patch };
      },

      PACK_FRONTEND_LOADED: (event, { data, raise, tell }) => {
        const { packId, registrationId, surfaceIds: packSurfaceIds } = event;

        // The pack was unloaded while its frontend was loading: keep its surfaces out, since nothing would ever take
        // them out again, and undo what the load registered
        if (data.packsUnloadedWhileLoading.includes(packId)) {
          tell({ peer: 'shellHost' }, { type: 'UNLOAD_PACK', packId });
          return {
            data: {
              packsUnloadedWhileLoading: data.packsUnloadedWhileLoading.filter((id) => id !== packId),
            },
          };
        }

        // A newer acceptance already replaced this one: the event is stale, and its successor merges instead
        if (packSurfaceIds?.some((id) => {
          const accepted = packs.surfaceBindings().get(id);
          return accepted?.registrationId !== undefined && accepted.registrationId !== registrationId;
        })) return;

        if (packSurfaceIds?.some((id) => !getEligibleSurface(catalog, packs.surfaceBindings(), id))) {
          // The catalog explicitly disabled the pack while its frontend loaded: take the committed frontend back
          // out, since nothing else would. When the declaration hasn't arrived in the catalog yet (newly installed)
          // or the catalog is still settling, leave the binding in place until the catalog catches up.
          const withdrawn = catalog.status() === 'ready'
            && packSurfaceIds.some((id) => {
              const decl = selectSurfaceDeclaration(catalog, id);
              return decl !== undefined && decl.enabled !== true;
            });
          if (withdrawn) raise({ type: 'PACK_SURFACES_UNLOADED', packId, refused: true });
          return;
        }

        const previous = data.surfaceIds.filter((id) => id.startsWith(`${packId}/`));
        const newSurfaceIds = packSurfaceIds ?? [];

        if (previous.length > 0) {
          // Stop replaced surfaces first so `onExit` runs and their refs are released before starting replacements.
          tell({ peer: 'shellLifecycle' }, {
            type: 'STOP_FOR_RELOAD',
            stopIds: previous,
            packId,
            registrationId,
            surfaceIds: packSurfaceIds,
          });
          return;
        }

        if (newSurfaceIds.length > 0) {
          // Start new surfaces in `sys` before committing `data.surfaceIds` so every subscriber sees running states.
          tell({ peer: 'shellLifecycle' }, {
            type: 'START_PACK_SURFACES',
            surfaceIds: newSurfaceIds,
            packId,
            registrationId,
            packSurfaceIds,
          });
          return;
        }

        raise({ type: '_COMMIT_PACK_FRONTEND', packId, registrationId, surfaceIds: packSurfaceIds });
      },

      _START_PACK_SURFACES: (event, { raise, tell }) => {
        const newSurfaceIds = event.surfaceIds ?? [];
        if (newSurfaceIds.length > 0) {
          tell({ peer: 'shellLifecycle' }, {
            type: 'START_PACK_SURFACES',
            surfaceIds: newSurfaceIds,
            packId: event.packId,
            registrationId: event.registrationId,
            packSurfaceIds: event.surfaceIds,
          });
          return;
        }
        raise({ type: '_COMMIT_PACK_FRONTEND', packId: event.packId, registrationId: event.registrationId, surfaceIds: event.surfaceIds });
      },

      _COMMIT_PACK_FRONTEND: (event, { data, raise, tell }) => {
        const { packId, registrationId, surfaceIds: packSurfaceIds } = event;
        const acceptedPackRuntimes = { ...data.acceptedPackRuntimes, [packId]: registrationId };

        // Only an accepted load reaches this point. Replace this owner's surfaces together;
        // failed candidates never retire the incumbent or disturb its selection.
        const previous = data.surfaceIds.filter((id) => id.startsWith(`${packId}/`));
        const retained = data.surfaceIds.filter((id) => !id.startsWith(`${packId}/`));
        const newSurfaceIds = packSurfaceIds ?? [];
        const firstPrevious = data.surfaceIds.findIndex((id) => id.startsWith(`${packId}/`));
        const position = firstPrevious < 0 ? retained.length : firstPrevious;
        const surfaceIds = withHostLast([...retained.slice(0, position), ...newSurfaceIds, ...retained.slice(position)]);
        const defaultSurfaceId = selectedDefaultSurfaceId(surfaceIds, acceptedPackRuntimes) ?? null;
        const replacingActive = previous.includes(data.activeSurfaceId);
        const activeSurfaceId = replacingActive
          ? (newSurfaceIds.includes(data.activeSurfaceId) ? data.activeSurfaceId : surfaceIds[0])
          : data.activeSurfaceId;

        const surfaceGenerations: Record<string, number> = { ...data.surfaceGenerations };
        for (const nextId of newSurfaceIds) {
          surfaceGenerations[nextId] = (data.surfaceGenerations[nextId] ?? 0) + 1;
        }

        const packsWithFrontend = packSurfaceIds === null
          ? data.packsWithFrontend.filter((id) => id !== packId)
          : data.packsWithFrontend.includes(packId) ? [...data.packsWithFrontend] : [...data.packsWithFrontend, packId];

        const patch: Partial<ShellContext> = {
          surfaceIds,
          surfaceGenerations,
          acceptedPackRuntimes,
          packsWithFrontend,
          defaultSurfaceId,
          ...(activeSurfaceId ? { activeSurfaceId } : {}),
        };

        if (newSurfaceIds.length > 0) {
          const ownsAppLayout = data.ownsLastActiveSurface;
          for (const id of newSurfaceIds) {
            tell({ peer: 'shellDeliver' }, {
              type: 'DELIVER',
              ref: id,
              event: { type: 'SURFACE_STARTED', ownsAppLayout },
            });
          }
          if (replacingActive && activeSurfaceId) {
            tell({ peer: 'shellDeliver' }, {
              type: 'DELIVER',
              ref: activeSurfaceId,
              event: { type: 'SURFACE_ACTIVATED' },
            });
          }
          const added = new Set<string>(newSurfaceIds);
          const claimed = selectedDefaultSurfaceId(surfaceIds, acceptedPackRuntimes);
          if (claimed && added.has(claimed)) {
            patch.defaultSurfaceId = claimed;
            patch.wantsDefaultSurface = false;
            if (data.wantsDefaultSurface && !data.pendingSurfaceId) {
              raise({ type: 'SELECT_SURFACE_BY_SHELL', surface: claimed });
            }
          }
          const pending = data.pendingSurfaceId;
          if (pending && added.has(pending)) raise({ type: 'SELECT_SURFACE_BY_SHELL', surface: pending });

          // Surfaces asked to open while their pack loaded open now, with their events
          const arrived = data.awaitingSurface.filter((work) => added.has(work.surface));
          if (arrived.length > 0) {
            patch.awaitingSurface = data.awaitingSurface.filter((work) => !added.has(work.surface));
            for (const { surface, events, select, sender, answering, call, entityToken } of arrived) {
              raise(select
                ? { type: 'OPEN_SURFACE', surface, events, entityToken }
                : { type: 'SEND_TO_SURFACE', surface, events, ...sender, answering, call });
            }
          }
        } else if (replacingActive && activeSurfaceId) {
          tell({ peer: 'shellDeliver' }, {
            type: 'DELIVER',
            ref: activeSurfaceId,
            event: { type: 'SURFACE_ACTIVATED' },
          });
        }

        if (packSurfaceIds !== null && data.busSubscribed) {
          tell({ peer: 'shellHost' }, { type: 'ANNOUNCE_PACK_READY', packId, registrationId });
        }

        return { data: patch };
      },

      PACK_RUNTIMES_UPDATED: (event, { data, raise, tell, child }) => {
        const { runtimes } = event;
        const accepted = data.acceptedPackRuntimes;
        tell(child('entityOpening'), { type: 'RUNTIMES_UPDATED', runtimes });
        if (data.packFrontendsNeedRefresh
          || Object.keys(accepted).length !== Object.keys(runtimes).length
          || Object.entries(runtimes).some(([id, revision]) => accepted[id] !== revision)) {
          raise({ type: 'LOAD_PACK_FRONTENDS' });
        }
      },

      PACK_SURFACES_UNLOADED: (event, { data, tell, child }) => {
        const { packId, refused } = event;
        tell(child('entityOpening'), { type: 'UNLOADED', packId });
        const removedSurfaceIds = data.surfaceIds.filter((id) => id.startsWith(`${packId}/`));

        const patch: Partial<ShellContext> = {
          acceptedPackRuntimes: Object.fromEntries(Object.entries(data.acceptedPackRuntimes).filter(([id]) => id !== packId)),
        };
        if (data.packsWithFrontend.includes(packId)) {
          patch.packsWithFrontend = data.packsWithFrontend.filter((id) => id !== packId);
        }
        if (!refused && data.packLoadRunning && !data.packsUnloadedWhileLoading.includes(packId)) {
          patch.packsUnloadedWhileLoading = [...data.packsUnloadedWhileLoading, packId];
        }
        if (data.awaitingSurface.some((work) => splitRef(work.surface)?.packId === packId)) {
          patch.awaitingSurface = data.awaitingSurface.filter((work) => splitRef(work.surface)?.packId !== packId);
        }

        if (removedSurfaceIds.length === 0) {
          tell({ peer: 'shellHost' }, { type: 'UNLOAD_PACK', packId });
          return { data: patch };
        }

        const removeSet = new Set(removedSurfaceIds);
        const remaining = data.surfaceIds.filter((id) => !removeSet.has(id));
        const surfaceVisibility = { ...data.surfaceVisibility };
        for (const id of removedSurfaceIds) {
          delete surfaceVisibility[id];
        }

        const needsNavigate = removeSet.has(data.activeSurfaceId);
        const defaultSurfaceId = selectedDefaultSurfaceId(remaining, patch.acceptedPackRuntimes!) ?? null;
        const activeSurfaceId = needsNavigate ? (remaining[0] ?? data.activeSurfaceId) : data.activeSurfaceId;

        patch.surfaceIds = remaining;
        patch.surfaceVisibility = surfaceVisibility;
        patch.activeSurfaceId = activeSurfaceId;
        patch.defaultSurfaceId = defaultSurfaceId;

        tell({ peer: 'shellLifecycle' }, {
          type: 'UNLOAD_PACK_SURFACES',
          surfaceIds: removedSurfaceIds,
          packId,
          ...(needsNavigate ? { activateId: activeSurfaceId } : {}),
        });

        return { data: patch };
      },

      _FINISH_PACK_UNLOAD: (event, { tell }) => {
        tell({ peer: 'shellHost' }, { type: 'UNLOAD_PACK', packId: event.packId });
        if (event.activateId) {
          tell({ peer: 'shellDeliver' }, {
            type: 'DELIVER',
            ref: event.activateId,
            event: { type: 'SURFACE_ACTIVATED' },
          });
        }
      },

      SURFACE_VISIBILITY_UPDATED: (event) => ({ data: { surfaceVisibility: event.surfaceVisibility } }),

      COMMANDS_UPDATED: (event) => ({ data: { commands: event.commands } }),

      SET_SURFACE_VISIBILITY: (event, { data, tell }) => {
        const { surface, visible } = event;
        tell('application', { type: 'SET_SURFACE_VISIBILITY', surface, visible });
        return { data: { surfaceVisibility: { ...data.surfaceVisibility, [surface]: visible } } };
      },

      OPEN_ENTITY: (event, { tell, child }) => {
        tell(child('entityOpening'), event);
        return { data: { wantsDefaultSurface: false, pendingSurfaceId: null } };
      },

      ENTITY_OPEN_FINISHED: (event, { data }) => ({
        data: { awaitingSurface: data.awaitingSurface.filter((request) => request.entityToken !== event.token) },
      }),

      OPEN_SURFACE: (event, { data, raise, tell, read, child }) => {
        const { surface, events, entityToken } = event;
        if (!entityToken) tell(child('entityOpening'), { type: 'CANCEL' });
        const awaitingSurface = supersedeWaitingOpens(data.awaitingSurface);
        const request: SurfaceRequest & { events: SurfaceEvent[] } = {
          surface,
          events,
          entityToken,
          select: true,
          sender: {},
        };

        const emitRefusal = (detail?: string) => {
          if (request.entityToken) {
            tell(child('entityOpening'), {
              type: 'REFUSED',
              token: request.entityToken,
              detail: detail ?? unavailable(request.surface) ?? `The surface "${request.surface}" could not be loaded.`,
            });
            return;
          }
          const [title, message] = refusal(
            request,
            detail ?? unavailable(request.surface)
              ?? (selectSurfaceDeclaration(catalog, request.surface) ? `The surface "${request.surface}" could not be loaded.` : undefined),
          );
          tell({ peer: 'shellNotify' }, { type: 'ERROR', title, detail: message });
        };

        if (entityToken) {
          const opening = checkEntityOpening(read(child('entityOpening')), entityToken, entityOptions);
          if (!opening.current) return { data: { awaitingSurface } };
          if (opening.problem) {
            emitRefusal(opening.problem);
            return { data: { awaitingSurface } };
          }
        }
        const reason = unavailable(surface);
        if (reason) {
          emitRefusal(reason);
          return { data: { awaitingSurface } };
        }
        if (!currentSurface(data.surfaceIds, data.acceptedPackRuntimes, surface)) {
          if (catalog.status() === 'loading' || packFrontendsPending(data)) {
            return { data: { awaitingSurface: [...awaitingSurface, request] } };
          }
          emitRefusal();
          return { data: { awaitingSurface } };
        }

        if (entityToken) tell(child('entityOpening'), { type: 'READY', token: entityToken });
        if (data.activeSurfaceId !== surface) raise({ type: 'SELECT_SURFACE_BY_SHELL', surface });
        if (data.defaultToggles.canvas) raise({ type: 'DEFAULT_TOGGLE', area: 'canvas' });
        if (events.length > 0 || entityToken) {
          raise({ type: 'DELIVER_SURFACE_EVENTS', surface, events, entityToken });
        }
        return { data: { awaitingSurface } };
      },

      SEND_TO_SURFACE: (event, { data, raise, tell }) => {
        const { surface, events, from, via, asker, answering, call, diagnostics } = event;
        const request: SurfaceRequest & { events: SurfaceEvent[] } = {
          surface,
          events,
          select: false,
          sender: { from, via, asker, diagnostics },
          answering,
          call,
        };
        const emitRefusal = (detail?: string) => {
          if (!request.answering) {
            const [title, message] = refusal(
              request,
              detail ?? unavailable(request.surface)
                ?? (selectSurfaceDeclaration(catalog, request.surface) ? `The surface "${request.surface}" could not be loaded.` : undefined),
            );
            tell({ peer: 'shellNotify' }, { type: 'ERROR', title, detail: message });
          } else {
            const suffix = senderSuffix(request.sender);
            tell({ peer: 'shellNotify' }, {
              type: 'WARN',
              args: [`[shell] Dropped an answer for "${request.surface}": no surface is registered there${suffix && `, answering${suffix}`}`],
            });
          }
        };
        const reason = unavailable(surface);
        if (reason) {
          emitRefusal(reason);
          return;
        }
        if (!currentSurface(data.surfaceIds, data.acceptedPackRuntimes, surface)) {
          if (catalog.status() === 'loading' || packFrontendsPending(data)) {
            return { data: { awaitingSurface: [...data.awaitingSurface, request] } };
          }
          emitRefusal();
          return;
        }
        if (events.length > 0) {
          raise({
            type: 'DELIVER_SURFACE_EVENTS',
            surface,
            events,
            asker,
            answering,
            call,
            diagnostics,
          });
        }
      },

      OPEN_SURFACE_FROM_APP: (event, { data, raise, tell }) => {
        if (!data.ownsLastActiveSurface) return;
        const { surface, events = [] } = event;
        const deliverable = Array.isArray(events) && events.every((e) => isPlainObject(e) && typeof e.type === 'string');
        if (typeof surface !== 'string' || !deliverable) {
          tell({ peer: 'shellNotify' }, {
            type: 'ERROR',
            title: "Couldn't open a surface",
            detail: `A pack asked the app to open "${String(surface)}" with events it can't deliver`,
          });
          return;
        }
        raise({ type: 'OPEN_SURFACE', surface, events: events as SurfaceEvent[] });
      },

      DELIVER_SURFACE_EVENTS: (event, { data, tell, child }) => {
        const { surface, events, asker, entityToken, answering, call, diagnostics } = event;
        if (entityToken) {
          tell(child('entityOpening'), { type: 'DELIVER', token: entityToken });
          return;
        }
        if (!currentSurface(data.surfaceIds, data.acceptedPackRuntimes, surface) || !runtime.hasSurface(surface)) {
          const detail = `The surface "${surface}" is no longer ready.`;
          if (!answering) {
            const [title, message] = refusal({ surface, select: false, sender: { asker }, answering, call }, detail);
            tell({ peer: 'shellNotify' }, { type: 'ERROR', title, detail: message });
          } else {
            tell({ peer: 'shellNotify' }, {
              type: 'WARN',
              args: [`[shell] Dropped an answer for "${surface}": no surface is registered there`],
            });
          }
          return;
        }
        const callInfo = { call, answering, diagnostics };
        for (const e of events) {
          tell({ peer: 'shellDeliver' }, { type: 'DELIVER', ref: surface, event: e, asker, call: callInfo });
        }
      },

      TRAIL_CLICK: (event, { data, tell, child }) => {
        tell(child('entityOpening'), { type: 'CANCEL' });
        const ref = data.defaultToggles.canvas ? (data.defaultSurfaceId ?? data.activeSurfaceId) : data.activeSurfaceId;
        tell({ peer: 'shellDeliver' }, { type: 'DELIVER', ref, event });
      },

      DEFAULT_TOGGLE: (_event, { data }) => ({
        data: {
          defaultToggles: { canvas: !data.defaultToggles.canvas },
        },
      }),

      SELECT_SURFACE: (event, { data, tell, child }) => {
        tell(child('entityOpening'), { type: 'CANCEL' });
        const patch: Partial<ShellContext> = {
          awaitingSurface: supersedeWaitingOpens(data.awaitingSurface),
        };
        const newSurface = currentSurface(data.surfaceIds, data.acceptedPackRuntimes, event.surface);
        if (newSurface) {
          if (data.pendingSurfaceId) patch.pendingSurfaceId = null;
          if (data.wantsDefaultSurface) patch.wantsDefaultSurface = false;
          if (data.panelSizes.chatMaximized) {
            patch.panelSizes = saved(chatRestored(data.panelSizes));
          }
          if (data.activeSurfaceId !== newSurface.id) {
            tell({ peer: 'shellDeliver' }, { type: 'DELIVER', ref: data.activeSurfaceId, event: { type: 'SURFACE_DEACTIVATED' } });
            tell({ peer: 'shellDeliver' }, { type: 'DELIVER', ref: newSurface.id, event: { type: 'SURFACE_ACTIVATED' } });
          }
          patch.activeSurfaceId = newSurface.id;
          patch.defaultToggles = { ...data.defaultToggles, canvas: false };
          if (data.activeSurfaceId !== newSurface.id) {
            Object.assign(patch, historyAfter(data, event.surface, event.historyIndex));
          }
          if (data.ownsLastActiveSurface && data.activeSurfaceId !== newSurface.id) {
            tell('application', { type: 'SET_LAST_ACTIVE_SURFACE', surface: newSurface.id });
          }
        }
        return { data: patch };
      },

      SELECT_SURFACE_BY_SHELL: (event, { data, tell }) => {
        const newSurface = currentSurface(data.surfaceIds, data.acceptedPackRuntimes, event.surface);
        if (!newSurface) return;
        const patch: Partial<ShellContext> = {};
        if (data.pendingSurfaceId) patch.pendingSurfaceId = null;
        if (data.wantsDefaultSurface) patch.wantsDefaultSurface = false;
        if (data.panelSizes.chatMaximized) {
          patch.panelSizes = saved(chatRestored(data.panelSizes));
        }
        if (data.activeSurfaceId !== newSurface.id) {
          tell({ peer: 'shellDeliver' }, { type: 'DELIVER', ref: data.activeSurfaceId, event: { type: 'SURFACE_DEACTIVATED' } });
          tell({ peer: 'shellDeliver' }, { type: 'DELIVER', ref: newSurface.id, event: { type: 'SURFACE_ACTIVATED' } });
        }
        patch.activeSurfaceId = newSurface.id;
        patch.defaultToggles = { ...data.defaultToggles, canvas: false };
        if (data.activeSurfaceId !== newSurface.id) {
          Object.assign(patch, historyAfter(data, event.surface, undefined));
        }
        if (data.ownsLastActiveSurface && data.activeSurfaceId !== newSurface.id) {
          tell('application', { type: 'SET_LAST_ACTIVE_SURFACE', surface: newSurface.id });
        }
        return { data: patch };
      },

      RESIZE_PANEL: (event, { data }) => ({
        data: { panelSizes: saved(resized(data.panelSizes, event.panel, event.size)) },
      }),

      TOGGLE_INSPECTION_PANEL: (_event, { data }) => ({
        data: { panelSizes: saved(inspectionToggled(data.panelSizes)) },
      }),

      MAXIMIZE_CHAT: (_event, { data }) => ({
        data: { panelSizes: saved(chatMaximized(data.panelSizes)) },
      }),

      RESTORE_CHAT: (_event, { data }) => ({
        data: { panelSizes: saved(chatRestored(data.panelSizes)) },
      }),

      SWITCH_SURFACE_UP: (_event, { data, raise }) => {
        const next = neighbourOf(
          surfaceNavigationItems(catalog, packs.surfaceBindings(), data.surfaceVisibility)
            .filter((surface) => surface.visible && surface.loaded),
          data.activeSurfaceId,
          'up',
        );
        if (next) raise({ type: 'SELECT_SURFACE', surface: next.id });
      },

      SWITCH_SURFACE_DOWN: (_event, { data, raise }) => {
        const next = neighbourOf(
          surfaceNavigationItems(catalog, packs.surfaceBindings(), data.surfaceVisibility)
            .filter((surface) => surface.visible && surface.loaded),
          data.activeSurfaceId,
          'down',
        );
        if (next) raise({ type: 'SELECT_SURFACE', surface: next.id });
      },

      NAVIGATE_BACK: (event, { data, tell, child }) => {
        tell(child('entityOpening'), { type: 'CANCEL' });
        tell({ peer: 'shellDeliver' }, { type: 'DELIVER', ref: data.activeSurfaceId, event: { type: event.type } });
      },

      NAVIGATE_FORWARD: (event, { data, tell, child }) => {
        tell(child('entityOpening'), { type: 'CANCEL' });
        tell({ peer: 'shellDeliver' }, { type: 'DELIVER', ref: data.activeSurfaceId, event: { type: event.type } });
      },

      FORWARD_HOTKEY: (event, { data, tell }) => {
        const hotkeyEvent = event.event;
        const activeId = data.activeSurfaceId;
        const bindings = packs.surfaceBindings();
        // Surfaces not open receive only their global hotkeys
        for (const id of data.surfaceIds) {
          if (id === activeId) continue;
          const surface = bindings.get(id)?.binding;
          const globalActions = surface?.hotkeys?.filter((h) => h.global).map((h) => h.action);
          if (globalActions?.length) {
            tell({ peer: 'shellDeliver' }, {
              type: 'DELIVER',
              ref: id,
              event: { ...hotkeyEvent, allowedActions: new Set(globalActions) },
            });
          }
        }
        // The surface open receives all of them
        tell({ peer: 'shellDeliver' }, { type: 'DELIVER', ref: activeId, event: { ...hotkeyEvent } });
      },

      PROCESS_GLOBAL_HOTKEY: (event, { data, raise }) => {
        if (data.hotkeysDisabled) return;
        const { hotkeyEvent, originalEvent } = event;
        const actionType = processHotkeys(hotkeyEvent, data.hotkeys, {
          toggleInspectionPanel: 'TOGGLE_INSPECTION_PANEL',
          switchSurfaceUp: 'SWITCH_SURFACE_UP',
          switchSurfaceDown: 'SWITCH_SURFACE_DOWN',
        });
        if (actionType) {
          originalEvent?.preventDefault();
          raise({ type: actionType });
        } else {
          raise({ type: 'FORWARD_HOTKEY', event: hotkeyEvent });
        }
      },

      HOTKEYS_RECORDING_START: () => ({ data: { hotkeysDisabled: true } }),
      HOTKEYS_RECORDING_END: () => ({ data: { hotkeysDisabled: false } }),

      BACKEND_ERROR: (event, { tell }) => {
        tell({ peer: 'shellNotify' }, { type: 'ERROR_PAGE', title: 'Something went wrong', detail: event.error });
        return { at: 'error' };
      },

      SYSTEM_ERROR: (event, { tell }) => {
        // A diagnostic is for whoever is building the app or a pack, and it is already in the Logs surface.
        if (event.severity === 'diagnostic') return;
        if (event.severity === 'fatal') {
          tell({ peer: 'shellNotify' }, {
            type: 'ERROR_PAGE',
            title: event.title ?? 'Something went wrong',
            detail: { message: event.message, stack: event.stack },
          });
          return;
        }
        tell({ peer: 'shellNotify' }, {
          type: 'ERROR',
          title: event.title ?? 'Something went wrong',
          detail: event.message,
        });
      },

      NOOP: () => {},
    },
  });
}

export type ShellState = ReturnType<typeof createShellState>;

/**
 * Creates a per-window frontend app shell backed by one `@apackdev/state` `System` (`side: 'window'`) running both
 * the `host/application` shell state and every host and pack surface directly. Call `.start()` after binding the
 * frontend host (`bindFeHost` / `startFeTestRuntime`).
 */
export function createShell(options: ShellOptions, params: ShellParams = {}): ShellRuntime {
  const { packs, catalog, client, packFrontends, storage, notify } = options;

  const cleanups: Array<() => void> = [];
  const eventListeners = new Set<(record: { to: string; event: SurfaceEvent }) => void>();

  const emitObservedEvent = (to: string, event: SurfaceEvent): void => {
    if (eventListeners.size === 0) return;
    for (const listener of Array.from(eventListeners)) {
      try { listener({ to, event }); } catch {}
    }
  };

  let started = false;
  let stopped = false;
  let shellHandle: Handle<Value<ShellShape>, ShellEvent, Asks, {
    entityOpening: EntityOpeningState;
    packLoader: PackFrontendLoaderState;
  }> | undefined;

  const hasBrowserWindow = typeof globalThis.requestAnimationFrame === 'function'
    && typeof globalThis.document !== 'undefined';

  const frame = hasBrowserWindow
    ? windowFrame({
        hidden: () => globalThis.document.hidden,
        frame: (run) => { globalThis.requestAnimationFrame(run); },
        later: (run) => { setTimeout(run, 0); },
        onHidden: (listener) => {
          const onVisibilityChange = () => { if (globalThis.document.hidden) listener(); };
          globalThis.document.addEventListener('visibilitychange', onVisibilityChange);
          cleanups.push(() => globalThis.document.removeEventListener('visibilitychange', onVisibilityChange));
        },
      })
    : undefined;

  const views: ViewHost = (feature, view, args, updated) =>
    client.watchView({ ref: feature, view, args }, (update) => {
      if (update.ok) updated({ ok: true, value: update.value });
      else updated({ ok: false, failure: { kind: 'failed', message: update.error } });
    });

  const handleDefect = (defect: Defect): void => {
    options.onDefect?.(defect);
    const err = defect.error ?? new Error(defect.message);
    reportError({
      source: defect.ref ?? 'frontend',
      operation: 'state',
      severity: 'diagnostic',
      error: err,
    });
  };

  const sys = system({
    side: 'window',
    name: 'frontend',
    views,
    clock: resolveWindowClock(options.clock),
    ...(frame ? { frame } : {}),
    onDefect: handleDefect,
  });

  type PostCommitAction =
    | {
        kind: 'deliver';
        ref: string;
        event: SurfaceEvent;
        asker?: SurfaceRequest['sender']['asker'];
        call?: Pick<Message, 'call' | 'answering' | 'diagnostics'>;
      }
    | { kind: 'announcePackReady'; packId: string; registrationId: string };
  const postCommitQueue: PostCommitAction[] = [];
  let inKernelFlush = 0;
  let flushingPostCommit = false;
  let postCommitMicrotaskScheduled = false;

  const inFlush = <T>(fn: () => T): T => {
    inKernelFlush += 1;
    try {
      return fn();
    } finally {
      inKernelFlush -= 1;
    }
  };

  const hasSurface = (ref: string): boolean => !stopped && sys.read({ ref }) !== undefined;

  const deliverSurfaceNow = (
    ref: string,
    event: SurfaceEvent,
    asker?: SurfaceRequest['sender']['asker'],
    call?: Pick<Message, 'call' | 'answering' | 'diagnostics'>,
  ): void => {
    if (!hasSurface(ref)) return;
    const origin = call ? messageOrigin(call as Message) : undefined;
    const target = { send: (delivered: SurfaceEvent) => sendToSurfaceRaw(ref, delivered, origin) };
    if (asker) sendToSurfaceActor(target, ref, event, asker, call);
    else notifySurfaceActor(target, ref, event, call);
  };

  const schedulePostCommitFlush = (): void => {
    if (flushingPostCommit || postCommitMicrotaskScheduled || postCommitQueue.length === 0 || stopped) return;
    postCommitMicrotaskScheduled = true;
    queueMicrotask(() => {
      postCommitMicrotaskScheduled = false;
      if (!stopped) flushPostCommit();
    });
  };

  const flushPostCommit = (): void => {
    if (inKernelFlush > 0) {
      schedulePostCommitFlush();
      return;
    }
    if (flushingPostCommit || stopped) return;
    flushingPostCommit = true;
    try {
      while (postCommitQueue.length > 0 && !stopped) {
        const next = postCommitQueue.shift()!;
        if (next.kind === 'deliver') {
          deliverSurfaceNow(next.ref, next.event, next.asker, next.call);
        } else {
          announcePackClientReady(client, next.packId, next.registrationId);
        }
      }
    } finally {
      flushingPostCommit = false;
    }
  };

  const rawSend = sys.send.bind(sys);
  const rawSubscribe = sys.subscribe.bind(sys);

  (sys as { subscribe: System['subscribe'] }).subscribe = ((listener: Parameters<System['subscribe']>[0]) =>
    rawSubscribe((changed, fields, changes) => inFlush(() => listener(changed, fields, changes)))
  ) as System['subscribe'];

  const sendToShell = (event: ShellEvent): void => {
    if (!shellHandle || stopped) return;
    if (inKernelFlush === 0 && !flushingPostCommit) flushPostCommit();
    emitObservedEvent(HOST.application, event as SurfaceEvent);
    rawSend(shellHandle, event);
    flushPostCommit();
  };

  const sendInternalToShell = (event: ShellEvent): void => {
    if (!shellHandle || stopped) return;
    rawSend(shellHandle, event);
  };

  (sys as { send: System['send'] }).send = ((to: Parameters<System['send']>[0], event: Parameters<System['send']>[1]) => {
    if (stopped) return;
    if (inKernelFlush === 0 && !flushingPostCommit) flushPostCommit();
    if (sys.read(to)) emitObservedEvent(to.ref, event as SurfaceEvent);
    rawSend(to, event);
    flushPostCommit();
  }) as System['send'];

  const sendToSurfaceRaw = (ref: string, event: SurfaceEvent, origin?: WireOrigin): void => {
    if (stopped || !sys.read({ ref })) return;
    emitObservedEvent(ref, event);
    sys.port.tell(ref, stripCallKey(event), origin ? { origin } : undefined);
  };

  const sendToSurface = (ref: string, event: SurfaceEvent): void => {
    if (stopped) return;
    if (inKernelFlush === 0 && !flushingPostCommit) flushPostCommit();
    sendToSurfaceRaw(ref, event);
    flushPostCommit();
  };

  // Wire upstream client transport (`tell`, `ask`, `follow`) to the frontend `System`
  cleanups.push(sys.attach({
    tell: (to, event, how) => inFlush(() => {
      const message: Message = {
        to,
        event: event as SurfaceEvent,
        call: newCall(),
      };
      attachMessageOrigin(message, how?.origin);
      client.send(message);
    }),
    ask: (to, name, args, progress, done) => inFlush(() => {
      const controller = new AbortController();
      let active = true;
      const payload = typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {};
      void _askOverClient(
        client,
        to,
        { ...payload, type: name },
        {
          signal: controller.signal,
          heard: (update) => { if (active) progress(update); },
        },
      ).then(
        (outcome) => {
          if (!active) return;
          active = false;
          if (outcome.ok) done({ ok: true, value: outcome.value });
          else done({ ok: false, failure: outcome.failure });
        },
        () => {
          active = false;
        },
      );
      return () => {
        if (!active) return;
        active = false;
        controller.abort();
      };
    }),
    follow: (feature, view, args, updated, failed) => inFlush(() => {
      const stop = client.watchView({ ref: feature, view, args }, (update) => {
        if (update.ok) updated(update.value);
        else failed({ kind: 'failed', message: update.error });
      });
      return { stop };
    }),
  }));

  for (const peer of ROLE_PEERS) {
    const role = peer.slice('role:'.length);
    cleanups.push(sys.peer(peer, {
      tell: (_name, event, how) => inFlush(() => {
        const targetRef = packs.designation(role);
        if (!targetRef) return;
        const message: Message = { to: targetRef, event: event as SurfaceEvent, call: newCall() };
        attachMessageOrigin(message, how?.origin);
        client.send(message);
      }),
    }));
  }

  cleanups.push(sys.peer('shell', {
    tell: (_name, event) => inFlush(() => {
      if (!shellHandle || stopped) return;
      emitObservedEvent(HOST.application, event as SurfaceEvent);
      rawSend(shellHandle, event as ShellEvent);
    }),
  }));

  cleanups.push(sys.peer('shellNotify', {
    tell: (_name, raw) => inFlush(() => {
      if (stopped) return;
      const event = raw as
        | { type: 'ERROR'; title: string; detail?: string; warn?: readonly unknown[] }
        | { type: 'ERROR_PAGE'; title: string; detail: import('../../../fe/client.ts').ShellFailure }
        | { type: 'WARN'; args: readonly unknown[] };
      if (event.type === 'WARN') {
        console.warn(...event.args);
      } else if (event.type === 'ERROR_PAGE') {
        notify.errorPage(event.title, event.detail);
      } else {
        if (event.warn) console.warn(...event.warn);
        notify.error(event.title, event.detail);
      }
    }),
  }));

  cleanups.push(sys.peer('shellHost', {
    tell: (_name, raw) => inFlush(() => {
      if (stopped) return;
      const event = raw as
        | { type: 'ANNOUNCE_PACK_READY'; packId: string; registrationId: string }
        | { type: 'UNLOAD_PACK'; packId: string };
      if (event.type === 'ANNOUNCE_PACK_READY') {
        // Queue behind `SURFACE_STARTED` / `SURFACE_ACTIVATED` deliveries in `postCommitQueue` so a pack's
        // surfaces always finish startup before the backend hears `packClientReady` and broadcasts back.
        postCommitQueue.push({ kind: 'announcePackReady', packId: event.packId, registrationId: event.registrationId });
        schedulePostCommitFlush();
      } else {
        packFrontends.unload(event.packId);
      }
    }),
  }));

  cleanups.push(sys.peer('shellDeliver', {
    tell: (_name, raw) => inFlush(() => {
      if (stopped) return;
      const event = raw as {
        type: 'DELIVER';
        ref: string;
        event: SurfaceEvent;
        asker?: SurfaceRequest['sender']['asker'];
        call?: Pick<Message, 'call' | 'answering' | 'diagnostics'>;
      };
      // `shellDeliver` runs during kernel `flush()`, when `sys.port.tell` queues onto `outside` and returns before
      // executing the target handler. Deferring the `notifySurfaceActor`/`sendToSurfaceActor` wrapper until right
      // after the step finishes keeps `_runDelivery` active while the target surface's handler runs.
      postCommitQueue.push({ kind: 'deliver', ref: event.ref, event: event.event, asker: event.asker, call: event.call });
      schedulePostCommitFlush();
    }),
  }));

  const resolveSurface = (ref: string): Surface | undefined =>
    packs.surfaceBindings().get(ref)?.binding ?? packs.getRegisteredSurfaces().find((surface) => surface.id === ref);

  cleanups.push(sys.peer('shellLifecycle', {
    tell: (_name, raw) => inFlush(() => {
      if (stopped) return;
      const event = raw as
        | { type: 'STOP_FOR_RELOAD'; stopIds: string[]; packId: string; registrationId: string; surfaceIds: string[] | null }
        | { type: 'START_PACK_SURFACES'; surfaceIds: string[]; packId: string; registrationId: string; packSurfaceIds: string[] | null }
        | { type: 'UNLOAD_PACK_SURFACES'; surfaceIds: string[]; packId: string; activateId?: string };

      if (event.type === 'STOP_FOR_RELOAD') {
        for (const id of event.stopIds) {
          if (sys.read({ ref: id })) sys.stop({ ref: id });
        }
        sendInternalToShell({
          type: '_START_PACK_SURFACES',
          packId: event.packId,
          registrationId: event.registrationId,
          surfaceIds: event.surfaceIds,
        });
      } else if (event.type === 'START_PACK_SURFACES') {
        const surfaces: Surface[] = [];
        for (const id of event.surfaceIds) {
          const surface = resolveSurface(id);
          if (!surface) {
            throw new Error(`Surface "${id}" is not registered in the frontend pack registry`);
          }
          if (!isState(surface.state)) {
            throw new Error(`Surface "${surface.id}" must be an @apackdev/state State definition`);
          }
          surfaces.push(surface);
        }
        for (const surface of surfaces) {
          sys.start(surface.id, surface.state as State<any, any, any, never>);
        }
        sendInternalToShell({
          type: '_COMMIT_PACK_FRONTEND',
          packId: event.packId,
          registrationId: event.registrationId,
          surfaceIds: event.packSurfaceIds,
        });
      } else {
        for (const id of event.surfaceIds) {
          if (sys.read({ ref: id })) sys.stop({ ref: id });
        }
        sendInternalToShell({
          type: '_FINISH_PACK_UNLOAD',
          packId: event.packId,
          ...(event.activateId ? { activateId: event.activateId } : {}),
        });
      }
    }),
  }));

  const bridge: ShellRuntimeBridge = {
    isConnected: () => (shellHandle && !stopped ? (sys.read(shellHandle)?.data.busSubscribed ?? false) : false),
    hasSurface,
    afterExternalStep: () => flushPostCommit(),
  };

  const shellState = createShellState(options, bridge);

  const selectedDefaultSurfaceId = (surfaceIds: readonly string[]): string | undefined => {
    const declaration = selectDefaultSurfaceDeclaration(catalog);
    const accepted = declaration ? getEligibleSurface(catalog, packs.surfaceBindings(), declaration.featureRef) : undefined;
    return accepted && surfaceIds.includes(accepted.id) ? accepted.id : undefined;
  };

  const runtime: ShellRuntime = {
    system: sys,

    start() {
      if (started || stopped) return runtime;
      started = true;

      const initialSurfaces = packs.getRegisteredSurfaces();
      const surfaceIds = withHostLast(initialSurfaces.map((surface) => surface.id));
      const initialSurfaceId = params.initialSurfaceId && surfaceIds.includes(params.initialSurfaceId)
        ? params.initialSurfaceId
        : undefined;
      const claimedDefaultId = selectedDefaultSurfaceId(surfaceIds) ?? null;
      const initialActiveSurfaceId = initialSurfaceId ?? claimedDefaultId ?? surfaceIds[0]!;
      const ownsLastActiveSurface = params.ownsLastActiveSurface ?? true;
      const surfaceGenerations = Object.fromEntries(surfaceIds.map((id) => [id, 1]));

      shellHandle = sys.start(HOST.application, shellState, {
        surfaceIds,
        activeSurfaceId: initialActiveSurfaceId,
        defaultSurfaceId: claimedDefaultId,
        wantsDefaultSurface: claimedDefaultId === null && params.initialSurfaceId === undefined,
        surfaceHistory: [initialActiveSurfaceId],
        surfaceGenerations,
        panelSizes: initialPanelSizes(storage),
        ownsLastActiveSurface,
        pendingSurfaceId: initialSurfaceId ? null : (params.initialSurfaceId ?? null),
      });

      // Start every initially registered surface directly in `sys`, then activate the active surface
      const orderedSurfaces = surfaceIds.map((id) => {
        const surface = resolveSurface(id);
        if (!surface) throw new Error(`Surface "${id}" is not registered in the frontend pack registry`);
        if (!isState(surface.state)) {
          throw new Error(`Surface "${surface.id}" must be an @apackdev/state State definition`);
        }
        return surface;
      });
      for (const surface of orderedSurfaces) {
        sys.start(surface.id, surface.state as State<any, any, any, never>);
        deliverSurfaceNow(surface.id, { type: 'SURFACE_STARTED', ownsAppLayout: ownsLastActiveSurface });
      }
      deliverSurfaceNow(initialActiveSurfaceId, { type: 'SURFACE_ACTIVATED' });
      flushPostCommit();

      // Subscribe to the backend connection once initial surfaces are running
      cleanups.push(subscribeConnection(client, {
        sendToShell: (event) => {
          sendToShell(event);
        },
        deliverToSurface: (message) => {
          const { to, event, sender } = message;
          if (!hasSurface(to)) {
            const suffix = senderSuffix(message);
            console.warn(`[shell] No surface is running at ${to} for ${event.type}${suffix && ` sent${suffix}`}`);
            return;
          }
          const asker = sender === undefined ? undefined : ({ kind: 'bus', ref: sender } as const);
          if (inKernelFlush > 0 || flushingPostCommit || postCommitQueue.length > 0) {
            postCommitQueue.push({ kind: 'deliver', ref: to, event, asker, call: message });
            flushPostCommit();
            return;
          }
          deliverSurfaceNow(to, event, asker, message);
          flushPostCommit();
        },
      }));

      return runtime;
    },

    stop() {
      if (stopped) return;
      stopped = true;
      postCommitQueue.length = 0;
      for (const cleanup of cleanups.splice(0).reverse()) cleanup();
      sys.stop();
    },

    send(event: ShellEvent) {
      if (stopped || !shellHandle) return;
      sendToShell(event);
    },

    read() {
      if (!shellHandle || stopped) return undefined;
      return sys.read(shellHandle);
    },

    surface(ref: string): Surface | undefined {
      return resolveSurface(ref);
    },

    surfaces(): readonly Surface[] {
      const ids = shellHandle && !stopped ? (sys.read(shellHandle)?.data.surfaceIds ?? []) : [];
      return ids.flatMap((id) => {
        const surface = resolveSurface(id);
        return surface ? [surface] : [];
      });
    },

    readSurface<D = Record<string, unknown>>(ref: string) {
      if (stopped) return undefined;
      return sys.read({ ref }) as { readonly at?: string; readonly data: D } | undefined;
    },

    sendToSurface,

    entityOpening(): Value<EntityOpeningShape> | undefined {
      if (!shellHandle || stopped) return undefined;
      return sys.read(sys.child(shellHandle, 'entityOpening'));
    },

    onEvent(listener: (record: { to: string; event: SurfaceEvent }) => void) {
      eventListeners.add(listener);
      return { unsubscribe: () => { eventListeners.delete(listener); } };
    },
  };

  return runtime;
}
