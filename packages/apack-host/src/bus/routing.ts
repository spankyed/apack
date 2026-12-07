// Routing between the backend's systems and its clients: an incoming message delivered to the system it names (an
// event told, or a declared ask dispatched and answered back to its sender), a send to a surface checked against
// what that surface declares before it goes out, and each distinct drop reported once. It keeps no queue and no
// lifecycle: whoever runs the systems says which are running and when a message is handled.
import type { PortOutcome, PortSending, System } from '@apackdev/state';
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
  senderSuffix,
  SURFACE_EVENT_TYPES,
  type Message,
} from '@apackdev/sdk/events';
import { SYSTEM_EVENT_TYPES } from '@apackdev/sdk/framework';
import { reportError } from '@apackdev/sdk/logger';
import { _withPerformanceCarrier } from '@apackdev/sdk/runtime';
import { isPlainObject } from '@apackdev/sdk/utils/pure';
import { carrySettingsRequest } from '../features/settings/be/access.ts';
import type { PackRegistry } from '../packs/registry.ts';
import { HOST } from '../refs.ts';
import { carryMessageOrigin, messageOrigin } from '../transport/link-protocol.ts';
import type { BusAskRequest, DataChangedElsewhereEvent, DataReplacedEvent, PackChangedEvent } from './bus.ts';
import { answerUnavailable, deliverAs } from './delivery.ts';

type StateEvent = { type: string; [key: string]: unknown };

/** Internal bus events accepted via `INCOMING` messages addressed to `HOST.bus`. */
const ALLOWED_INCOMING_BUS_EVENTS = new Set<string>([
  'PACK_CHANGED',
  'DATA_REPLACED',
  'DATA_CHANGED_ELSEWHERE',
]);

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

/** What a message addressed to `host/bus` reports: a fact about the app every running system hears */
export type BusFact = PackChangedEvent | DataReplacedEvent | DataChangedElsewhereEvent;

export interface RouterOptions {
  readonly sys: System;
  readonly registry: Pick<PackRegistry, 'getSurfaceEventValidationMap' | 'getEventValidationMap' | 'askKinds'>;
  /** Whether a system is running under `ref` */
  isRunning(ref: string): boolean;
  /** Delivers a checked message to the clients */
  onOutgoing(message: Message): void;
  /** The connection that claimed a ref no pack registered (`host/drive`) */
  participantClient?(ref: string): string | undefined;
  /** A fact addressed to `host/bus`, for every running system to hear */
  onFact(fact: BusFact): void;
}

export interface Router {
  /** Delivers a message to the system it names: an answer settled, a cancel taken, an event told or an ask dispatched */
  routeIncoming(message: Message): void;
  /** Sends a message to a surface when the surface declares its event, and reports it once when it does not */
  notifyOutgoing(message: Message): void;
  /** Dispatches a native ask to a running system, unless `isCancelled` says its asker left; returns what cancels it */
  askSystem(request: BusAskRequest, isCancelled: () => boolean): () => void;
}

export function createRouter({ sys, registry, isRunning, onOutgoing, participantClient, onFact }: RouterOptions): Router {
  /**
   * The drops already reported, keyed by surface/system, event type, sender, and answering flag, so each
   * distinct drop is reported once per bus. Prevents log-surface feedback loops and noisy repeat flooding.
   */
  const reportedDrops = new Set<string>();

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
      const claimed = participantClient?.(surfaceId);
      if (claimed !== undefined) {
        const claimedMessage: Message = { ...message, client: message.client ?? claimed };
        carryMessageOrigin(message, claimedMessage);
        onOutgoing(claimedMessage);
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
    onOutgoing(message);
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
        onFact({ type: 'PACK_CHANGED', packId: incoming.packId });
      } else {
        onFact({ type: incoming.type as 'DATA_REPLACED' | 'DATA_CHANGED_ELSEWHERE' });
      }
      return;
    }

    const kinds = registry.askKinds(to, incoming.type);
    if (isRunning(to)) {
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

  function askSystem(request: BusAskRequest, isCancelled: () => boolean): () => void {
    const { to, name, args, client, sender, diagnostics, how, onProgress, onDone } = request;
    if (!isRunning(to)) {
      onDone({ ok: false, failure: { kind: 'unavailable', message: `No "${to}" system is running to answer "${name}"` } });
      return () => {};
    }
    const kinds = registry.askKinds(to, name);
    if (kinds === undefined) {
      onDone({ ok: false, failure: { kind: 'unavailable', message: `System "${to}" does not declare ask "${name}"` } });
      return () => {};
    }
    const payload = isPlainObject(args) ? args : {};
    const incomingEvent = { ...payload, type: name };
    return dispatchStateAsk(sys, to, name, args, {
      incomingEvent,
      kinds,
      sender,
      client,
      call: request.call,
      diagnostics,
      how,
      onProgress: (update, outHow) => {
        if (!isCancelled()) onProgress(update, outHow);
      },
      onDone: (outcome, outHow) => {
        if (!isCancelled()) onDone(outcome, outHow);
      },
      onAborted: () => {
        if (!isCancelled()) {
          onDone({ ok: false, failure: { kind: 'unavailable', message: 'Connection ended' } });
        }
      },
    });
  }

  return { routeIncoming, notifyOutgoing, askSystem };
}
