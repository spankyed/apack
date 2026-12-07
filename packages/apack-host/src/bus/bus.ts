// The backend bus: runs every registered `@apackdev/state` backend system in one shared `System`, routes client
// and peer events to them, validates outgoing surface sends, and manages pack activation, reload, and teardown.
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  system,
  type Clock,
  type Defect,
  type Handle,
  type Port,
  type PortOutcome,
  type PortSending,
  type State,
  type StepLog,
  type System,
  type Transact,
} from '@apackdev/state';
import { newCall, type Message } from '@apackdev/sdk/events';
import { isState, type PackSystemLogic } from '@apackdev/sdk/framework';
import { reportError } from '@apackdev/sdk/logger';
import { _registerEnforcedWriteUnitReader } from '@apackdev/sdk/ears';
import type { PackRegistry } from '../packs/registry.ts';
import { HOST } from '../refs.ts';
import { attachMessageOrigin } from '../transport/link-protocol.ts';
import { deliverAs } from './delivery.ts';
import { createAnnouncer } from './announce.ts';
import { createRouter } from './routing.ts';

type StateEvent = { type: string; [key: string]: unknown };

const ROLE_PEERS = ['role:brain', 'role:code'] as const;

const defaultClock: Clock = {
  now: () => Date.now(),
  after: (ms, fn) => {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
};

/** A message in for a system (INCOMING) or out for a surface (OUTGOING) */
export type BusEvent =
  | { type: 'INCOMING'; message: Message }
  | { type: 'OUTGOING'; message: Message };

/** Restarts a pack's systems: stops each running one, then starts those still registered */
export type ReloadPackEvent = { type: 'RELOAD_PACK'; packId: string; systemIds: string[] };
export type TeardownPackEvent = { type: 'TEARDOWN_PACK'; systemIds: string[]; packId?: string; afterStop?: () => void };
export type ActivatePackEvent = { type: 'ACTIVATE_PACK'; packId: string; systemIds: string[] };
/** A client loaded a pack's frontend after connecting: its systems send their startup data */
export type PackClientConnectedEvent = { type: 'PACK_CLIENT_CONNECTED'; packId: string };
/**
 * A pack was activated, reloaded or torn down while the app runs, or its content was imported: what it
 * registers (its slash commands) and the content it applied may differ, so every running system can refresh
 * what it reads. Raised once the change is complete. Boot raises nothing: the systems start after it.
 */
export type PackChangedEvent = { type: 'PACK_CHANGED'; packId: string };
/** Raised once every row the app holds has been replaced and the new world is built (`services.appData`) */
export type DataReplacedEvent = { type: 'DATA_REPLACED' };
/** Raised when a local tool says it committed to the app's database from its own process */
export type DataChangedElsewhereEvent = { type: 'DATA_CHANGED_ELSEWHERE' };
/** Raised after restarting a pack's systems, once they're in the system and can receive events */
export type SystemsSpawnedEvent = { type: 'SYSTEMS_SPAWNED'; systemIds: string[] };

export type BackendEvents =
  | BusEvent
  | { type: 'CLIENT_CONNECTED' }
  | ReloadPackEvent
  | TeardownPackEvent
  | ActivatePackEvent
  | PackClientConnectedEvent
  | PackChangedEvent
  | DataReplacedEvent
  | DataChangedElsewhereEvent
  | SystemsSpawnedEvent
  | { type: 'SYSTEMS_STOPPED'; afterStop(): void };

/** The events a bus source can feed it: OUTGOING for sends to surfaces from outside a system (`broadcast`) */
export type BusSourceEvent = Extract<
  BackendEvents,
  { type: 'INCOMING' | 'OUTGOING' | 'CLIENT_CONNECTED' | 'PACK_CLIENT_CONNECTED' }
>;

/** Committed snapshot value of a running `@apackdev/state` backend system. */
export interface StateSystemValue {
  readonly at?: string;
  readonly data: Record<string, unknown>;
  readonly pending?: Record<string, unknown>;
}

/** Handle to one running backend system inside a `BackendBus`. */
export interface RunningSystemRef {
  readonly ref: string;
  readonly handle: Handle<unknown, any, any>;
  /** Current committed `@apackdev/state` value (`{ at?, data, pending? }`). */
  read(): StateSystemValue | undefined;
  /** Sends an event directly to this running system through the bus's `@apackdev/state` kernel. */
  send(event: StateEvent): void;
  /** Subscribes to committed changes for this system; returns an unsubscribe function. */
  subscribe(listener: (snapshot: StateSystemValue) => void): () => void;
}

/** Running status of the backend bus. */
export type BusStatus = 'stopped' | 'awaitingClient' | 'clientSeen';

/** Parameters for dispatching a native ask through `BackendBus.ask(...)` (serialized on the bus queue). */
export interface BusAskRequest {
  readonly to: string;
  readonly name: string;
  readonly args: unknown;
  readonly client?: string;
  readonly sender?: string;
  readonly call?: string;
  readonly diagnostics?: Message['diagnostics'];
  readonly how?: PortSending;
  readonly onProgress: (update: unknown, how?: PortSending) => void;
  readonly onDone: (outcome: PortOutcome, how?: PortSending) => void;
}

/** The running backend bus hosting all registered `@apackdev/state` systems. */
export interface BackendBus {
  /** The single shared `@apackdev/state` `System` running all backend systems. */
  readonly system: System;
  /** The `@apackdev/state` `Port` of `system` (pass directly to `@apackdev/link`'s `accept`). */
  readonly port: Port;
  /** Current lifecycle status: `'stopped'`, `'awaitingClient'`, or `'clientSeen'`. */
  readonly status: BusStatus;
  /** Starts listening for events and starts all registered backend systems. Returns `this` for chaining. */
  start(): this;
  /** Stops listening and stops all running backend systems. */
  stop(): void;
  /** Sends a bus event (`INCOMING`, `OUTGOING`, `CLIENT_CONNECTED`, pack lifecycle events, etc.). */
  send(event: BackendEvents | StateEvent): void;
  /**
   * Dispatches a native ask through the bus queue using the same delivery, abort, diagnostics, and wire-origin
   * plumbing as `INCOMING` asks. Returns a cancel function that aborts the ask (or skips it if still queued).
   */
  ask(request: BusAskRequest): () => void;
  /** Returns the running system reference for `id`, or `undefined` if not currently running. */
  getSystem(id: string): RunningSystemRef | undefined;
  /** Reads the committed `@apackdev/state` value for a running system, or `undefined`. */
  read(id: string): StateSystemValue | undefined;
  /** Subscribes to unhandled fatal errors on the bus; returns an unsubscribe function. */
  onError(listener: (error: unknown) => void): () => void;
}

export interface BusOptions {
  /** The registered packs whose systems the bus runs */
  registry: Pick<
    PackRegistry,
    'getRegisteredSystems' | 'getRegisteredPackSystemIds' | 'getSurfaceEventValidationMap' | 'getEventValidationMap' | 'askKinds'
  > & Partial<Pick<PackRegistry, 'designation'>>;
  /** The systems the bus runs, by id; defaults to every system in `registry` */
  systems?(): ReadonlyMap<string, PackSystemLogic>;
  /** Delivers a message a system sent to a frontend surface */
  onOutgoing(message: Message): void;
  /**
   * The connection that claimed a ref, for a name no pack registered (`host/drive`). A message addressed to one
   * is delivered to that connection rather than checked against a surface's declared events, since no pack
   * describes it. Absent in a bus with no claims, which is every bus but the app's.
   */
  participantClient?(ref: string): string | undefined;
  /** Feeds the bus client events (INCOMING, CLIENT_CONNECTED, PACK_CLIENT_CONNECTED) and sends to surfaces (OUTGOING); returns the unsubscribe */
  listen(send: (event: BusSourceEvent) => void): () => void;
  /**
   * Packs whose frontend code a client loads after connecting. A connection's CLIENT_CONNECTED, and a
   * pack's activation, skip their systems: the client sends PACK_CLIENT_CONNECTED for each once it has
   * tried to load the pack's frontend (whether or not that loaded any surfaces), and again each time its
   * subscription reconnects, so they get it once per client connection.
   */
  clientLoadedPacks?(): Iterable<string>;
  /** Messages the bus sends to clients after each client connection's CLIENT_CONNECTED reached the systems */
  connectedEvents?(): Message[];
  /** Optional clock override; defaults to standard wall time + `setTimeout`. */
  clock?: Clock;
  /** Optional transactional wrapper passed to `@apackdev/state`'s `system({ transact })`. */
  transact?: Transact;
  /** Optional observer invoked for every `@apackdev/state` kernel defect in addition to `reportError`. */
  onDefect?(defect: Defect): void;
  /** Optional observer invoked after every `@apackdev/state` step commits. */
  onStep?(step: StepLog): void;
  /** Optional observer invoked for every event dequeued by the bus (including `OUTGOING` before a client connects). */
  onEvent?(event: BackendEvents): void;
}

interface PendingBusAsk {
  readonly request: BusAskRequest;
  cancelled: boolean;
  cancel?: () => void;
}

type QueueItem = BackendEvents | { readonly type: 'BUS_ASK'; readonly entry: PendingBusAsk };

/** Creates a backend bus backed by one shared `@apackdev/state` `System`. */
export function createBus(options: BusOptions): BackendBus {
  const { registry } = options;
  const systems = options.systems ?? registry.getRegisteredSystems;
  const clientLoadedPacks = () => new Set(options.clientLoadedPacks?.() ?? []);
  const errorListeners = new Set<(error: unknown) => void>();

  const notifyError = (error: unknown) => {
    for (const listener of errorListeners) {
      try {
        listener(error);
      } catch {
        // An observer failing must not break other observers
      }
    }
  };

  const sys = system({
    side: 'backend',
    name: 'backend',
    clock: options.clock ?? defaultClock,
    ...(options.transact ? { transact: options.transact } : {}),
    ...(options.onStep ? { log: options.onStep } : {}),
    onDefect: (defect) => {
      const error = defect.error ?? new Error(defect.message);
      reportError({
        source: defect.ref ?? HOST.bus,
        operation: 'state',
        severity: 'diagnostic',
        error,
      });
      options.onDefect?.(defect);
    },
  });

  let started = false;
  const isStopped = (): boolean => !started;
  let stopListening: (() => void) | undefined;
  const detaches: Array<() => void> = [];
  const handles = new Map<string, RunningSystemRef>();

  const router = createRouter({
    sys,
    registry,
    isRunning: (ref) => handles.has(ref),
    onOutgoing: (message) => options.onOutgoing(message),
    ...(options.participantClient ? { participantClient: options.participantClient } : {}),
    onFact: (fact) => { queue.push(fact); },
  });

  const announcer = createAnnouncer({
    registry,
    systemIds: () => systems().keys(),
    clientLoadedPacks,
    isRunning: (ref) => handles.has(ref),
    tell: (id, event) => deliverAs({ to: id }, event, () => {
      sys.port.tell(id, event);
    }),
    ...(options.connectedEvents ? { connectedEvents: options.connectedEvents } : {}),
    sendOutgoing: (message) => { queue.push({ type: 'OUTGOING', message }); },
  });

  const queue: QueueItem[] = [];
  let draining = false;
  let scheduledDrain = false;

  const scheduleDrain = () => {
    if (scheduledDrain || isStopped()) return;
    scheduledDrain = true;
    queueMicrotask(() => {
      scheduledDrain = false;
      if (!isStopped()) drain();
    });
  };

  /**
   * Enqueues a bus event from a `@apackdev/state` flush callback (`down` port or named peer).
   * During `flush()`, `sys` holds `flushing = true`, so we never re-enter `sys` directly from inside the
   * callback: if an outer `drain()` is active it will pick the event up synchronously right after `flush()`
   * finishes; otherwise a microtask drains it immediately after `step()` exits `flushing`.
   */
  const enqueueFromFlush = (event: BackendEvents) => {
    if (isStopped()) return;
    queue.push(event);
    if (!draining) scheduleDrain();
  };

  /**
   * Delivers an `OUTGOING` broadcast from `@apackdev/state`'s `down` port during `flush()`.
   * `notifyOutgoing` never re-enters `sys`, so when no outer `drain()` is active we deliver it synchronously
   * (preserving synchronous broadcast visibility for `setup`-triggered updates such as `onPackCatalogChanged`).
   * Any non-`OUTGOING` events enqueued by listeners while `sys` is still flushing defer to a microtask.
   */
  const deliverOutgoingFromFlush = (event: Extract<BackendEvents, { type: 'OUTGOING' }>) => {
    if (isStopped()) return;
    queue.push(event);
    if (draining) return;
    draining = true;
    try {
      while (queue.length > 0 && !isStopped() && queue[0]!.type === 'OUTGOING') {
        processEvent(queue.shift()!);
      }
      if (queue.length > 0 && !isStopped()) scheduleDrain();
    } catch (error) {
      notifyError(error);
      throw error;
    } finally {
      draining = false;
      if (queue.length > 0 && !isStopped()) scheduleDrain();
    }
  };

  const busWriteUnitScope = new AsyncLocalStorage<boolean>();
  const runBusWork = <T>(fn: () => T): T => (options.transact ? busWriteUnitScope.run(true, fn) : fn());

  const withDrain = (fn: () => void) => {
    if (draining) {
      fn();
      return;
    }
    draining = true;
    try {
      runBusWork(() => {
        fn();
        while (queue.length > 0 && !isStopped()) {
          const next = queue.shift()!;
          processEvent(next);
        }
      });
    } catch (error) {
      notifyError(error);
      throw error;
    } finally {
      draining = false;
      if (queue.length > 0 && !isStopped()) scheduleDrain();
    }
  };

  const drain = () => {
    if (draining || isStopped()) return;
    draining = true;
    try {
      runBusWork(() => {
        while (queue.length > 0 && !isStopped()) {
          const next = queue.shift()!;
          processEvent(next);
        }
      });
    } catch (error) {
      notifyError(error);
      throw error;
    } finally {
      draining = false;
      if (queue.length > 0 && !isStopped()) scheduleDrain();
    }
  };

  function readSystem(id: string): StateSystemValue | undefined {
    const entry = handles.get(id);
    if (!entry) return undefined;
    return sys.read(entry.handle) as StateSystemValue | undefined;
  }

  function makeRunningRef(id: string, handle: Handle<unknown, any, any>): RunningSystemRef {
    return {
      ref: id,
      handle,
      read: () => (handles.get(id)?.handle === handle ? (sys.read(handle) as StateSystemValue | undefined) : undefined),
      send: (event) => {
        if (isStopped() || handles.get(id)?.handle !== handle) return;
        withDrain(() => {
          deliverAs({ to: id }, event, () => {
            sys.port.tell(id, event);
          });
        });
      },
      subscribe: (listener) => sys.subscribe((changed) => {
        if (!changed.includes(id) || handles.get(id)?.handle !== handle) return;
        const snap = sys.read(handle) as StateSystemValue | undefined;
        if (snap !== undefined) listener(snap);
      }),
    };
  }

  function spawnSystems(systemIds: readonly string[], registered: ReadonlyMap<string, PackSystemLogic>): string[] {
    const spawned = systemIds.filter((id) => registered.has(id));
    for (const id of spawned) {
      const entry = registered.get(id)!;
      if (!isState(entry)) {
        throw new Error(`Backend system "${id}" must be an @apackdev/state State definition.`);
      }
      const handle = sys.start(id, entry as State<any, any, any, never>);
      handles.set(id, makeRunningRef(id, handle));
    }
    return spawned;
  }

  function stopSystems(systemIds: readonly string[]): void {
    for (const id of new Set(systemIds)) {
      const entry = handles.get(id);
      if (!entry) continue;
      handles.delete(id);
      sys.stop(entry.handle);
    }
  }

  function processEvent(item: QueueItem): void {
    if (item.type === 'BUS_ASK') {
      const { entry } = item;
      if (entry.cancelled) return;
      entry.cancel = router.askSystem(entry.request, () => entry.cancelled);
      if (entry.cancelled) entry.cancel();
      return;
    }
    const event = item;
    options.onEvent?.(event);

    switch (event.type) {
      case 'INCOMING':
        router.routeIncoming(event.message);
        break;

      case 'OUTGOING':
        if (announcer.clientSeen) router.notifyOutgoing(event.message);
        break;

      case 'CLIENT_CONNECTED':
        announcer.clientConnected();
        break;

      case 'PACK_CLIENT_CONNECTED':
        announcer.packClientConnected(event.packId);
        break;

      case 'PACK_CHANGED':
        announcer.fact({ type: 'PACK_CHANGED', packId: event.packId });
        break;

      case 'DATA_REPLACED':
      case 'DATA_CHANGED_ELSEWHERE':
        announcer.fact(event);
        break;

      case 'SYSTEMS_SPAWNED':
        announcer.systemsSpawned(event.systemIds);
        break;

      case 'RELOAD_PACK': {
        announcer.packStarting(event.packId);
        stopSystems(event.systemIds);
        const spawned = spawnSystems(event.systemIds, systems());
        if (spawned.length > 0 && !clientLoadedPacks().has(event.packId)) {
          queue.unshift({ type: 'SYSTEMS_SPAWNED', systemIds: spawned });
        }
        break;
      }

      case 'TEARDOWN_PACK': {
        announcer.packStopped(event.packId);
        stopSystems(event.systemIds);
        if (event.afterStop) {
          queue.push({ type: 'SYSTEMS_STOPPED', afterStop: event.afterStop });
        }
        break;
      }

      case 'SYSTEMS_STOPPED': {
        event.afterStop();
        break;
      }

      case 'ACTIVATE_PACK': {
        announcer.packStarting(event.packId);
        const spawned = spawnSystems(event.systemIds, systems());
        if (spawned.length > 0 && !clientLoadedPacks().has(event.packId)) {
          queue.unshift({ type: 'SYSTEMS_SPAWNED', systemIds: spawned });
        }
        break;
      }
    }
  }

  function settlePendingOnStop(items: readonly QueueItem[]): void {
    for (const item of items) {
      if (item.type === 'BUS_ASK') {
        if (!item.entry.cancelled) {
          item.entry.cancelled = true;
          try {
            item.entry.request.onDone({
              ok: false,
              failure: {
                kind: 'unavailable',
                message: `No "${item.entry.request.to}" system is running to answer "${item.entry.request.name}"`,
              },
            });
          } catch (error) {
            notifyError(error);
          }
        }
      } else if (item.type === 'TEARDOWN_PACK' && item.afterStop) {
        try { item.afterStop(); } catch (error) { notifyError(error); }
      } else if (item.type === 'SYSTEMS_STOPPED') {
        try { item.afterStop(); } catch (error) { notifyError(error); }
      }
    }
  }

  function send(event: BackendEvents | StateEvent): void {
    if (isStopped()) {
      settlePendingOnStop([event as BackendEvents]);
      return;
    }
    queue.push(event as BackendEvents);
    drain();
  }

  function ask(request: BusAskRequest): () => void {
    if (isStopped()) {
      request.onDone({
        ok: false,
        failure: {
          kind: 'unavailable',
          message: `No "${request.to}" system is running to answer "${request.name}"`,
        },
      });
      return () => {};
    }
    const entry: PendingBusAsk = { request, cancelled: false };
    queue.push({ type: 'BUS_ASK', entry });
    drain();
    return () => {
      if (entry.cancelled) return;
      entry.cancelled = true;
      entry.cancel?.();
    };
  }

  const bus: BackendBus = {
    system: sys,
    port: sys.port,
    get status(): BusStatus {
      if (!started) return 'stopped';
      return announcer.clientSeen ? 'clientSeen' : 'awaitingClient';
    },
    start() {
      if (started) return bus;
      started = true;
      announcer.reset();

      // Attach down-port for surface broadcasts and named peers for bus/role routing
      detaches.push(
        sys.attach({
          tell: (to, event, how) => {
            if (isStopped()) return;
            const message: Message = {
              to,
              event: event as StateEvent,
              call: newCall(),
            };
            attachMessageOrigin(message, how?.origin);
            deliverOutgoingFromFlush({
              type: 'OUTGOING',
              message,
            });
          },
          ask: (_to, _name, _args, _progress, done) => {
            done({ ok: false, failure: { kind: 'unavailable', message: 'Backend systems cannot ask a window' } });
            return () => {};
          },
          follow: (_feature, _view, _args, _updated, failed) => {
            failed({ kind: 'unavailable', message: 'Backend systems cannot follow a window view' });
            return { stop: () => {} };
          },
        }),
        sys.peer('bus', {
          tell: (_peer, event) => {
            if (isStopped()) return;
            enqueueFromFlush(event as BackendEvents);
          },
        }),
        sys.peer('feature', {
          tell: (_peer, raw, how) => {
            if (isStopped()) return;
            const envelope = raw as {
              type: 'TELL' | 'BROADCAST';
              to: string;
              event: StateEvent;
            };
            const message: Message = {
              to: envelope.to,
              event: envelope.event,
              call: newCall(),
            };
            attachMessageOrigin(message, how?.origin);
            if (envelope.type === 'BROADCAST') {
              deliverOutgoingFromFlush({ type: 'OUTGOING', message });
            } else {
              enqueueFromFlush({ type: 'INCOMING', message });
            }
          },
        }),
        ...ROLE_PEERS.map((peer) =>
          sys.peer(peer, {
            tell: (name, event, how) => {
              if (isStopped()) return;
              const role = name.slice('role:'.length);
              const target = registry.designation?.(role);
              if (!target) return;
              const message: Message = {
                to: target,
                event: event as StateEvent,
                call: newCall(),
              };
              attachMessageOrigin(message, how?.origin);
              enqueueFromFlush({
                type: 'INCOMING',
                message,
              });
            },
          }),
        ),
      );

      // Listen before starting systems so sends made during startup are captured
      if (options.transact) {
        detaches.push(_registerEnforcedWriteUnitReader(() => busWriteUnitScope.getStore() === true));
      }
      stopListening = options.listen((event) => send(event));

      const machines = systems();
      withDrain(() => {
        spawnSystems([...machines.keys()], machines);
      });
      return bus;
    },
    stop() {
      if (!started) return;
      started = false;
      stopListening?.();
      stopListening = undefined;
      const pending = queue.splice(0);
      handles.clear();
      sys.stop();
      for (const detach of detaches) detach();
      detaches.length = 0;
      settlePendingOnStop(pending);
    },
    send,
    ask,
    getSystem: (id) => handles.get(id),
    read: (id) => readSystem(id),
    onError: (listener) => {
      errorListeners.add(listener);
      return () => {
        errorListeners.delete(listener);
      };
    },
  };

  return bus;
}
