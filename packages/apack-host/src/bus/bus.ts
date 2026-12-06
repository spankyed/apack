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
import {
  _answered,
  _askEnded,
  _askSignal,
  _CALL_KEY,
  _cancelAsk,
  _clientOf,
  _currentDelivery,
  _failedAnswer,
  _isPendingAsk,
  _progressed,
  _replyTo,
  _settleAsk,
  newCall,
  senderSuffix,
  SURFACE_EVENT_TYPES,
  type Message,
} from '@apackdev/sdk/events';
import { isState, SYSTEM_EVENT_TYPES, type PackSystemLogic } from '@apackdev/sdk/framework';
import { reportError } from '@apackdev/sdk/logger';
import { _registerEnforcedWriteUnitReader } from '@apackdev/sdk/ears';
import { _withPerformanceCarrier } from '@apackdev/sdk/runtime';
import { isPlainObject } from '@apackdev/sdk/utils/pure';
import { carrySettingsRequest } from '../features/settings/be/access.ts';
import type { PackRegistry } from '../packs/registry.ts';
import { HOST } from '../refs.ts';
import { attachMessageOrigin, carryMessageOrigin, messageOrigin } from '../transport/link-protocol.ts';
import { answerUnavailable, deliverAs } from './delivery.ts';

type StateEvent = { type: string; [key: string]: unknown };

const ROLE_PEERS = ['role:brain', 'role:code'] as const;

/** Internal bus events accepted via `INCOMING` messages addressed to `HOST.bus`. */
const ALLOWED_INCOMING_BUS_EVENTS = new Set<string>([
  'PACK_CHANGED',
  'DATA_REPLACED',
  'DATA_CHANGED_ELSEWHERE',
]);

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

interface DispatchAskOptions {
  readonly incomingEvent: object;
  readonly kinds: readonly string[];
  readonly sender?: string;
  readonly client?: string;
  readonly call?: string;
  readonly diagnostics?: Message['diagnostics'];
  readonly how?: PortSending;
  readonly onProgress: (update: unknown, how?: PortSending) => void;
  readonly onDone: (outcome: PortOutcome, how?: PortSending) => void;
  readonly onAborted?: () => void;
  readonly onEnter?: (delivery: ReturnType<typeof _currentDelivery>) => void;
}

/**
 * Single ask dispatch path for both `INCOMING` bus asks and direct `BackendBus.ask(...)` calls
 * (e.g. from `@apackdev/link`). Wires performance carrier, `deliverAs`, `_askSignal` / `_askEnded`,
 * progress, wire `origin` (`how`), and cancellation.
 */
function dispatchStateAsk(
  sys: System,
  ref: string,
  asked: string,
  args: unknown,
  options: DispatchAskOptions,
): () => void {
  const { incomingEvent, kinds, sender, client, call, diagnostics, how } = options;
  const ask = { kinds, taken: false };

  return _withPerformanceCarrier(diagnostics, () =>
    deliverAs({ to: ref, sender, client, ...(call !== undefined ? { call } : {}), ...(diagnostics ? { diagnostics } : {}) }, incomingEvent, () => {
      const delivery = _currentDelivery();
      if (delivery?.ask) delivery.ask.taken = true;
      options.onEnter?.(delivery);
      const signal = _askSignal(call, _clientOf(delivery));
      if (signal.aborted) {
        _askEnded(call);
        options.onAborted?.();
        return () => {};
      }

      let settled = false;
      let cancel: (() => void) | undefined;
      const abortActive = () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', abortActive);
        _askEnded(call);
        cancel?.();
        options.onAborted?.();
      };
      const onProgress = (update: unknown, outHow?: PortSending) => {
        if (!settled && !signal.aborted) options.onProgress(update, outHow);
      };
      const onDone = (outcome: PortOutcome, outHow?: PortSending) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', abortActive);
        _askEnded(call);
        if (signal.aborted) {
          options.onAborted?.();
          return;
        }
        options.onDone(outcome, outHow);
      };

      cancel = sys.port.ask(ref, asked, args, onProgress, onDone, how);
      if (!settled) {
        if (signal.aborted) abortActive();
        else signal.addEventListener('abort', abortActive, { once: true });
      }

      return () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', abortActive);
        _askEnded(call);
        cancel?.();
      };
    }, ask),
  );
}

interface IncomingAskObserver {
  accepted: boolean;
  active: boolean;
  onDone: (outcome: PortOutcome) => void;
}

const incomingAskObservers = new WeakMap<object, IncomingAskObserver>();

/**
 * @internal Attaches a synchronous outcome observer to an incoming ask emitted on `rootEvents`.
 * Used by host services (`services.onboarding.complete`, pack/action `services.settings.set`/`reset`)
 * to route mutations through their owning backend systems (`applicationSystem`, `settingsSystem`)
 * without reporting refusals as unhandled `reportError` diagnostics or silently deferring while draining.
 */
export function _observeIncomingAsk(
  event: object,
  onDone: (outcome: PortOutcome) => void,
): { readonly accepted: boolean; done(): void } {
  const observer: IncomingAskObserver = { accepted: false, active: true, onDone };
  incomingAskObservers.set(event, observer);
  return {
    get accepted() {
      return observer.accepted;
    },
    done() {
      observer.active = false;
    },
  };
}

/** Dispatches an `INCOMING` bus message representing a declared ask and bridges replies/errors back onto the bus. */
function dispatchIncomingAsk(
  sys: System,
  ref: string,
  message: Message,
  kinds: readonly string[],
): void {
  const { event: incoming, sender, client, call, diagnostics } = message;
  const { type: asked, [_CALL_KEY]: _ignoredCall, ...args } = incoming;
  carrySettingsRequest(incoming, args);
  const observer = incomingAskObservers.get(incoming);
  if (observer && !observer.active) return;

  const origin = messageOrigin(message);
  let reply: ReturnType<typeof _replyTo> | undefined;
  dispatchStateAsk(sys, ref, asked, args, {
    incomingEvent: incoming,
    kinds,
    sender,
    client,
    call,
    diagnostics,
    ...(origin ? { how: { origin } } : {}),
    onEnter: (delivery) => {
      if (sender !== undefined) reply = _replyTo(delivery);
    },
    onProgress: (update) => {
      reply?.(_progressed(asked, update));
    },
    onDone: (outcome) => {
      if (observer?.active) {
        observer.onDone(outcome);
        return;
      }
      if (outcome.ok) {
        reply?.(_answered(asked, outcome.value));
        return;
      }
      if (reply) {
        reply(_failedAnswer(asked, outcome.failure));
      } else if (outcome.failure.kind !== 'unavailable') {
        reportError({
          error: new Error(outcome.failure.message),
          title: `${asked} failed`,
          source: ref,
        });
      }
    },
  });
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

  let kernelStepDepth = 0;

  const sys = system({
    side: 'backend',
    name: 'backend',
    clock: options.clock ?? defaultClock,
    transact: (fn) => {
      kernelStepDepth++;
      try {
        return options.transact ? options.transact(fn) : fn();
      } finally {
        kernelStepDepth--;
      }
    },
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

  let status: BusStatus = 'stopped';
  const isStopped = (): boolean => status === 'stopped';
  let awaitingFrontends = new Set<string>();
  let stopListening: (() => void) | undefined;
  const detaches: Array<() => void> = [];
  const handles = new Map<string, RunningSystemRef>();

  /**
   * The drops already reported, keyed by surface/system, event type, sender, and answering flag, so each
   * distinct drop is reported once per bus. Prevents log-surface feedback loops and noisy repeat flooding.
   */
  const reportedDrops = new Set<string>();

  const queue: QueueItem[] = [];
  let draining = false;
  let scheduledDrain = false;

  const scheduleDrain = () => {
    if (scheduledDrain || status === 'stopped') return;
    scheduledDrain = true;
    queueMicrotask(() => {
      scheduledDrain = false;
      if (status !== 'stopped') drain();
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

  function awaiting(previous: ReadonlySet<string>, packId: string): Set<string> {
    const next = new Set(previous);
    if (clientLoadedPacks().has(packId)) next.add(packId);
    else next.delete(packId);
    return next;
  }

  function publishable(ids: string[], pendingPacks: ReadonlySet<string>): string[] {
    const pending = new Set([...pendingPacks].flatMap((id) => registry.getRegisteredPackSystemIds(id)));
    return ids.filter((id) => !pending.has(id));
  }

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
        if (status === 'stopped' || handles.get(id)?.handle !== handle) return;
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

  function sendToRunning(systemIds: Iterable<string>, event: StateEvent): void {
    for (const id of systemIds) {
      if (!handles.has(id)) continue;
      deliverAs({ to: id }, event, () => {
        sys.port.tell(id, event);
      });
    }
  }

  function askToPublish(systemIds: Iterable<string>): void {
    for (const id of systemIds) {
      if (handles.has(id)) {
        const event = { type: 'SEND_STATE' };
        deliverAs({ to: id }, event, () => {
          sys.port.tell(id, event);
        });
      } else {
        console.warn(`[bus] SEND_STATE: system "${id}" isn't running`);
      }
    }
  }

  function notifyOutgoing(message: Message): void {
    if (_settleAsk(message)) return;
    const { to: surfaceId, event: { type } } = message;
    const sender = senderSuffix(message);
    const answering = message.answering !== undefined;
    const accepted = registry.getSurfaceEventValidationMap().get(surfaceId);
    const reportDrop = (text: string) => {
      const pair = `${surfaceId}/${type}/${sender}/${answering}`;
      if (reportedDrops.has(pair)) return;
      reportedDrops.add(pair);
      reportError({
        source: 'bus',
        operation: 'broadcast',
        ...(answering ? { answering } : {}),
        severity: 'diagnostic',
        error: new Error(text),
      });
    };
    if (accepted === undefined) {
      const claimed = options.participantClient?.(surfaceId);
      if (claimed !== undefined) {
        const claimedMessage: Message = { ...message, client: message.client ?? claimed };
        carryMessageOrigin(message, claimedMessage);
        options.onOutgoing(claimedMessage);
        return;
      }
      if ((SURFACE_EVENT_TYPES as readonly string[]).includes(type)) return;
      reportDrop(answering
        ? `Dropped the answer "${type}"${sender} to "${surfaceId}", which no registered pack declares as a surface that receives events. Nothing holds an asker open, so this is most likely a race: the asking pack unloaded before the answer landed.`
        : `Dropped "${type}" sent${sender} to "${surfaceId}", which no registered pack declares as a surface that receives events. Check the id, or give the surface's own pack a system that declares what it sends there.`);
      return;
    }
    if (!accepted.has(type)) {
      reportDrop(answering
        ? `Dropped the answer "${type}"${sender} to the "${surfaceId}" surface, which declares no such event. \`reply\` is typed against the answering system's outgoing events and cannot be checked against the asking surface's inbox, so this compiles: either the asking surface must declare "${type}" among what its pack's systems emit to it, or the answer has to be an event it already declares.`
        : `Dropped "${type}" sent${sender} to the "${surfaceId}" surface, which declares no such event. A surface receives what its own pack's systems declare they emit: add it to that system's outgoing events, or send an event the surface handles.`);
      return;
    }
    options.onOutgoing(message);
  }

  function reportUndeclaredIncoming(to: string, type: string, message: Message): void {
    const accepted = registry.getEventValidationMap().get(to);
    if (accepted === undefined || accepted.has('*') || accepted.has(type)) return;
    if ((SYSTEM_EVENT_TYPES as readonly string[]).includes(type)) return;
    const sender = senderSuffix(message);
    const answering = message.answering !== undefined;
    const pair = `${to}/${type}/${sender}/${answering}`;
    if (reportedDrops.has(pair)) return;
    reportedDrops.add(pair);
    reportError({
      source: 'bus',
      operation: 'tell',
      ...(answering ? { answering } : {}),
      severity: 'diagnostic',
      error: new Error(answering
        ? `Answered "${type}"${sender} to the "${to}" system, which declares no such event — it will be ignored. \`reply\` is typed against the answering side's outgoing events and cannot be checked against the asking system's incoming, so this compiles: either "${to}" must declare "${type}" among its contract's incoming events, or the answer has to be an event it already declares.`
        : `Sent "${type}"${sender} to the "${to}" system, which declares no such event — it will be ignored. A system receives what its contract's incoming events declare: add it there, or send an event the system handles.`),
    });
  }

  function routeIncoming(message: Message): void {
    if (_settleAsk(message)) return;
    if (_cancelAsk(message)) return;
    const { to, event: incoming, sender, client, call, diagnostics } = message;

    // Messages addressed directly to `host/bus` (e.g. `untypedTell(HOST.bus, { type: 'DATA_REPLACED' })`)
    if (to === HOST.bus) {
      if (!ALLOWED_INCOMING_BUS_EVENTS.has(incoming.type)) {
        const senderDesc = senderSuffix(message);
        const pair = `${HOST.bus}/${incoming.type}/${senderDesc}/false`;
        if (!reportedDrops.has(pair)) {
          reportedDrops.add(pair);
          reportError({
            source: 'bus',
            operation: 'tell',
            severity: 'diagnostic',
            error: new Error(`Refused incoming event "${incoming.type}"${senderDesc} addressed to "${HOST.bus}": not an allowed bus event.`),
          });
        }
        return;
      }
      if (incoming.type === 'PACK_CHANGED') {
        if (typeof incoming.packId !== 'string') {
          reportUndeclaredIncoming(to, incoming.type, message);
          return;
        }
        queue.push({ type: 'PACK_CHANGED', packId: incoming.packId });
      } else {
        queue.push({ type: incoming.type as 'DATA_REPLACED' | 'DATA_CHANGED_ELSEWHERE' });
      }
      return;
    }

    const kinds = registry.askKinds(to, incoming.type);
    if (handles.has(to)) {
      reportUndeclaredIncoming(to, incoming.type, message);
      if (kinds !== undefined) {
        dispatchIncomingAsk(sys, to, message, kinds);
        return;
      }
      const delivered = _CALL_KEY in incoming
        ? Object.fromEntries(Object.entries(incoming).filter(([key]) => key !== _CALL_KEY)) as StateEvent
        : incoming;
      if (delivered !== incoming) carrySettingsRequest(incoming, delivered);
      const origin = messageOrigin(message);
      deliverAs({ to, sender, client, call, diagnostics }, delivered, () => {
        sys.port.tell(to, delivered, origin ? { origin } : undefined);
      });
    } else if (kinds !== undefined || _isPendingAsk(call)) {
      answerUnavailable(message, `No "${to}" system is running to answer "${incoming.type}"`);
    } else if (!(SYSTEM_EVENT_TYPES as readonly string[]).includes(incoming.type)) {
      console.warn(`[bus] routeIncoming: system "${to}" not found (may be reloading), dropping event "${incoming.type}"`);
    }
  }

  function processBusAsk(entry: PendingBusAsk): void {
    if (entry.cancelled) return;
    const { request } = entry;
    const { to, name, args, client, sender, diagnostics, how, onProgress, onDone } = request;
    if (!handles.has(to)) {
      onDone({ ok: false, failure: { kind: 'unavailable', message: `No "${to}" system is running to answer "${name}"` } });
      return;
    }
    const kinds = registry.askKinds(to, name);
    if (kinds === undefined) {
      onDone({ ok: false, failure: { kind: 'unavailable', message: `System "${to}" does not declare ask "${name}"` } });
      return;
    }
    const payload = isPlainObject(args) ? args : {};
    const incomingEvent = { ...payload, type: name };
    entry.cancel = dispatchStateAsk(sys, to, name, args, {
      incomingEvent,
      kinds,
      sender,
      client,
      call: request.call,
      diagnostics,
      how,
      onProgress: (update, outHow) => {
        if (!entry.cancelled) onProgress(update, outHow);
      },
      onDone: (outcome, outHow) => {
        if (!entry.cancelled) onDone(outcome, outHow);
      },
      onAborted: () => {
        if (!entry.cancelled) {
          onDone({ ok: false, failure: { kind: 'unavailable', message: 'Connection ended' } });
        }
      },
    });
    if (entry.cancelled) entry.cancel();
  }

  function processEvent(item: QueueItem): void {
    if (item.type === 'BUS_ASK') {
      processBusAsk(item.entry);
      return;
    }
    const event = item;
    options.onEvent?.(event);

    switch (event.type) {
      case 'INCOMING':
        routeIncoming(event.message);
        break;

      case 'OUTGOING':
        if (status === 'clientSeen') notifyOutgoing(event.message);
        break;

      case 'CLIENT_CONNECTED': {
        status = 'clientSeen';
        const clientLoaded = new Set<string>();
        for (const packId of clientLoadedPacks()) {
          for (const id of registry.getRegisteredPackSystemIds(packId)) clientLoaded.add(id);
        }
        const targets = [...systems().keys()].filter((id) => !clientLoaded.has(id));
        sendToRunning(targets, { type: 'CLIENT_CONNECTED' });
        askToPublish(targets);
        for (const message of options.connectedEvents?.() ?? []) {
          queue.push({ type: 'OUTGOING', message });
        }
        break;
      }

      case 'PACK_CLIENT_CONNECTED': {
        awaitingFrontends.delete(event.packId);
        const running = systems();
        const targets = registry.getRegisteredPackSystemIds(event.packId).filter((id) => running.has(id));
        sendToRunning(targets, { type: 'CLIENT_CONNECTED' });
        if (status === 'clientSeen') askToPublish(targets);
        break;
      }

      case 'PACK_CHANGED': {
        const running = [...systems().keys()];
        sendToRunning(running, { type: 'PACK_CHANGED', packId: event.packId });
        if (status === 'clientSeen') askToPublish(publishable(running, awaitingFrontends));
        break;
      }

      case 'DATA_REPLACED':
      case 'DATA_CHANGED_ELSEWHERE': {
        const running = [...systems().keys()];
        sendToRunning(running, event);
        if (status === 'clientSeen') askToPublish(publishable(running, awaitingFrontends));
        break;
      }

      case 'SYSTEMS_SPAWNED': {
        if (status !== 'clientSeen') break;
        sendToRunning(event.systemIds, { type: 'CLIENT_CONNECTED' });
        askToPublish(event.systemIds);
        break;
      }

      case 'RELOAD_PACK': {
        awaitingFrontends = awaiting(awaitingFrontends, event.packId);
        stopSystems(event.systemIds);
        const spawned = spawnSystems(event.systemIds, systems());
        if (spawned.length > 0 && !clientLoadedPacks().has(event.packId)) {
          queue.unshift({ type: 'SYSTEMS_SPAWNED', systemIds: spawned });
        }
        break;
      }

      case 'TEARDOWN_PACK': {
        const current = clientLoadedPacks();
        const nextAwaiting = new Set<string>();
        for (const id of awaitingFrontends) {
          if (current.has(id) && id !== event.packId) nextAwaiting.add(id);
        }
        awaitingFrontends = nextAwaiting;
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
        awaitingFrontends = awaiting(awaitingFrontends, event.packId);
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
    if (status === 'stopped') {
      settlePendingOnStop([event as BackendEvents]);
      return;
    }
    if (event.type === 'INCOMING') {
      const msg = (event as Extract<BackendEvents, { type: 'INCOMING' }>).message;
      const observer = incomingAskObservers.get(msg.event);
      if (observer) {
        if (!handles.has(msg.to)) return;
        if (draining || kernelStepDepth > 0) {
          // Cannot re-enter the state kernel synchronously while a step is draining or running
          // (including async call/run/arm settlement callbacks). Refuse synchronously if
          // `host/settings` is busy; otherwise let the caller run inside the active outer
          // step transaction (never enqueue a deferred ask whose refusal or rollback would be
          // detached from the caller).
          if (msg.to === HOST.settings) {
            const at = handles.get(HOST.settings)?.read()?.at;
            if (at === 'replacingData' || at === 'resetting') {
              const message = at === 'replacingData'
                ? 'App data is being replaced. Change the settings once it has finished.'
                : 'The app is being reset. Change the settings once it has finished.';
              observer.accepted = true;
              observer.onDone({ ok: false, failure: { kind: 'refused', message } });
            }
          }
          return;
        }
        observer.accepted = true;
      }
    }
    queue.push(event as BackendEvents);
    drain();
  }

  function ask(request: BusAskRequest): () => void {
    if (status === 'stopped') {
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
    get status() {
      return status;
    },
    start() {
      if (status !== 'stopped') return bus;
      status = 'awaitingClient';
      awaitingFrontends = new Set(clientLoadedPacks());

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
            if (status === 'stopped') return;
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
              if (status === 'stopped') return;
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
      if (status === 'stopped') return;
      status = 'stopped';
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
