import { afterEach, describe, expect, it, vi } from 'vitest';
import { dial, join, memoryPair, type Origin, type Port } from '@apackdev/link';
import { state, type StepLog } from '@apackdev/state';
import { createBus, createParticipantClaims, HOST, type BackendBus } from '@apackdev/host/bus';
import {
  BUS_CLAIM_ASK,
  BUS_LINK_TARGET,
  BUS_SEND_ASK,
  decodeBusEnvelope,
  decodeDiagnosticCause,
  encodeBusSendPayload,
  encodeDiagnosticSending,
  LINK_CLAIM_CONFLICT,
} from '@apackdev/host/transport/link-protocol';
import { createViewHost, type ViewHost } from '@apackdev/host/views';
import { createNativePackTestRegistry } from '@apackdev/host/testing';
import { currentClient, type Message } from '@apackdev/sdk/events';
import { defineViews, type ViewUpdate } from '@apackdev/sdk/framework';
import { bindHost } from '@apackdev/sdk/runtime';
import { _createTestEngine } from '@apackdev/sdk/testing';
import { RootEventEmitter } from '../../src/transport/emitter.ts';
import { createLinkBus, type LinkBusPacks } from '../../src/transport/link-bus.ts';

function createNoopPort(onTell?: (to: string, event: unknown, cause?: string) => void): Port {
  return {
    tell: (to, event, how) => onTell?.(to, event, how?.cause),
    ask: (_to, _name, _args, _heard, ended) => {
      ended({ ok: false, failure: { kind: 'unavailable', message: 'not implemented' } });
      return () => {};
    },
    follow: (_feature, _view, _args, _shown, over) => {
      over({ kind: 'unavailable', message: 'not implemented' });
      return { stop: () => {} };
    },
  };
}

function askPromise(port: Port, to: string, name: string, args: unknown, cause?: string) {
  return new Promise<{ ok: true; value: unknown } | { ok: false; failure: { kind: string; message: string } }>((resolve) => {
    port.ask(to, name, args, () => {}, (outcome) => resolve(outcome), cause ? { cause } : undefined);
  });
}

const sharedEmitter = new RootEventEmitter();
bindHost({ transport: { rootEvents: sharedEmitter } } as never);

describe('createLinkBus (@apackdev/link bus hub)', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0).reverse()) fn();
    sharedEmitter.removeAllListeners();
  });

  function setup(options: {
    bus?: BackendBus;
    views?: ViewHost;
    packs?: LinkBusPacks;
  } = {}) {
    const emitter = sharedEmitter;
    const claims = createParticipantClaims();
    const packs: LinkBusPacks = options.packs ?? {
      getEventValidationMap: () => new Map([
        ['memo-pack/memos', new Set(['ADD_MEMO'])],
        [HOST.settings, new Set(['GET_SETTINGS', 'UPDATE_SETTINGS', 'RESET_APP'])],
        [HOST.application, new Set(['ENTITY_EXISTS'])],
      ]),
      getSurfaceEventValidationMap: () => new Map([
        ['memo-pack/memos', new Set(['MEMO_ADDED'])],
        [HOST.settings, new Set(['SETTINGS_LOADED'])],
      ]),
      askKinds: (ref, type) => (ref === HOST.application && type === 'ENTITY_EXISTS' ? [] : undefined),
    };
    const views: ViewHost = options.views ?? {
      watch: () => ({ stop: () => {}, caughtUp: (then) => then() }),
      stats: () => ({ views: 0, subscriptions: 0 }),
      close: () => {},
    };
    const acceptor = createLinkBus({
      packs: () => packs,
      bus: () => options.bus,
      views: () => views,
      claims,
      rootEvents: emitter,
    });
    cleanups.push(() => acceptor.close('ended'));

    const connectClient = (owner: string) => {
      const [clientTransport, serverTransport] = memoryPair();
      const received: Message[] = [];
      const link = dial(clientTransport);
      const remote = join(link, createNoopPort((to, payload, cause) => {
        const msg = decodeBusEnvelope(to, payload, decodeDiagnosticCause(cause));
        if (msg) received.push(msg);
      }));
      acceptor.take(serverTransport, owner);
      cleanups.push(() => link.close());
      return { link, remote, received, owner };
    };

    return { emitter, claims, packs, views, acceptor, connectClient };
  }

  it('carries every Message envelope field (Required<Omit<Message, "client">>) and stamps connectionId', async () => {
    const { emitter, connectClient } = setup();
    const incoming: Message[] = [];
    emitter.onIncoming((message) => incoming.push(message));

    const client = connectClient('window:1:1');
    const whole: Required<Omit<Message, 'client'>> = {
      diagnostics: { traceparent: '00-11111111111111111111111111111111-2222222222222222-01' },
      to: 'memo-pack/memos',
      event: { type: 'ADD_MEMO' },
      from: 'default-setup',
      via: 'action:Summarise',
      sender: 'memo-pack/memos',
      call: 'c-1',
      answering: 'c-0',
    };

    const outcome = await askPromise(
      client.remote,
      BUS_LINK_TARGET,
      BUS_SEND_ASK,
      { ...encodeBusSendPayload(whole), client: 'forged-client' },
      encodeDiagnosticSending(whole.diagnostics)?.cause,
    );
    expect(outcome).toEqual({ ok: true, value: undefined });
    expect(incoming).toEqual([{ ...whole, client: 'window:1:1' }]);
  });

  it('refuses unaddressable senders and refuses SETTINGS_MUTATIONS over the link lane', async () => {
    const { connectClient } = setup();
    const client = connectClient('window:2:1');

    const badSender = await askPromise(
      client.remote,
      BUS_LINK_TARGET,
      BUS_SEND_ASK,
      encodeBusSendPayload({ to: 'memo-pack/memos', event: { type: 'ADD_MEMO' }, sender: 'memo-pack/typo' }),
    );
    expect(badSender).toMatchObject({ ok: false, failure: { kind: 'BAD_REQUEST' } });

    const forbiddenSettings = await askPromise(
      client.remote,
      BUS_LINK_TARGET,
      BUS_SEND_ASK,
      encodeBusSendPayload({ to: HOST.settings, event: { type: 'UPDATE_SETTINGS' } }),
    );
    expect(forbiddenSettings).toMatchObject({ ok: false, failure: { kind: 'FORBIDDEN' } });

    const forbiddenAsk = await askPromise(client.remote, HOST.settings, 'UPDATE_SETTINGS', {});
    expect(forbiddenAsk).toMatchObject({ ok: false, failure: { kind: 'FORBIDDEN' } });
  });

  it('enforces exclusive participant claims, accepts claimed senders, and releases claims when the link ends', async () => {
    const { emitter, connectClient, acceptor } = setup();
    const incoming: Message[] = [];
    emitter.onIncoming((message) => incoming.push(message));

    const first = connectClient('tool:1');
    const second = connectClient('tool:2');

    expect(await askPromise(first.remote, BUS_LINK_TARGET, BUS_CLAIM_ASK, { as: HOST.drive })).toEqual({ ok: true, value: undefined });
    expect(await askPromise(second.remote, BUS_LINK_TARGET, BUS_CLAIM_ASK, { as: HOST.drive })).toMatchObject({
      ok: false,
      failure: { kind: LINK_CLAIM_CONFLICT },
    });

    // Claimed participant is accepted as a sender
    expect(await askPromise(
      first.remote,
      BUS_LINK_TARGET,
      BUS_SEND_ASK,
      encodeBusSendPayload({ to: 'memo-pack/memos', event: { type: 'ADD_MEMO' }, sender: HOST.drive }),
    )).toEqual({ ok: true, value: undefined });
    expect(incoming.at(-1)).toMatchObject({ sender: HOST.drive, client: 'tool:1' });

    // Closing the first owner releases the claim for the second
    acceptor.gone('tool:1');
    await vi.waitFor(async () => {
      const outcome = await askPromise(second.remote, BUS_LINK_TARGET, BUS_CLAIM_ASK, { as: HOST.drive });
      expect(outcome).toEqual({ ok: true, value: undefined });
    });
  });

  it('scopes outgoing messages to the addressed connection while broadcasting unaddressed messages to all links', async () => {
    const { emitter, connectClient } = setup();
    const connected = vi.fn();
    emitter.onConnected(connected);

    const a = connectClient('window:10:1');
    const b = connectClient('window:20:1');

    await vi.waitFor(() => expect(connected).toHaveBeenCalledTimes(2));

    emitter.emitOutgoing({ to: 'memo-pack/memos', event: { type: 'MEMO_ADDED', id: 'all' } });
    emitter.emitOutgoing({ to: 'memo-pack/memos', event: { type: 'MEMO_ADDED', id: 'only-a' }, client: 'window:10:1' });
    emitter.emitOutgoing({ to: 'memo-pack/memos', event: { type: 'MEMO_ADDED', id: 'only-b' }, client: 'window:20:1' });

    await vi.waitFor(() => {
      expect(a.received).toHaveLength(2);
      expect(b.received).toHaveLength(2);
    });
    expect(a.received.map((m) => m.event.id)).toEqual(['all', 'only-a']);
    expect(b.received.map((m) => m.event.id)).toEqual(['all', 'only-b']);
  });

  it('forwards native system asks with cancellation via @apackdev/link left frames', async () => {
    const cancelled = vi.fn();
    let resolvePending: (() => void) | undefined;
    const registry = createNativePackTestRegistry();
    const appMachine = state<
      {},
      never,
      { ENTITY_EXISTS: { args: { id: string }; answer: { exists: boolean } } }
    >()({
      answers: {
        ENTITY_EXISTS: async ({ id }, { signal }) => {
          if (id === 'slow') {
            await new Promise<void>((resolve) => {
              resolvePending = resolve;
              signal.addEventListener('abort', () => {
                cancelled();
                resolve();
              }, { once: true });
            });
          }
          return { exists: id === 'Note-1' };
        },
      },
    });
    registry.registerPack({
      id: 'host',
      features: {
        application: {
          system: {
            machine: appMachine,
            receives: ['ENTITY_EXISTS'],
            asks: { ENTITY_EXISTS: [] },
          },
        },
      },
    });
    const liveBus = createBus({
      registry,
      onOutgoing: () => {},
      listen: () => () => {},
    }).start();
    cleanups.push(() => liveBus.stop());

    const { connectClient } = setup({ bus: liveBus, packs: registry });
    const client = connectClient('window:30:1');

    expect(await askPromise(client.remote, HOST.application, 'ENTITY_EXISTS', { id: 'Note-1' })).toEqual({
      ok: true,
      value: { exists: true },
    });
    expect(await askPromise(client.remote, HOST.application, 'ENTITY_EXISTS', { id: 'Note-missing' })).toEqual({
      ok: true,
      value: { exists: false },
    });

    const cancel = client.remote.ask(HOST.application, 'ENTITY_EXISTS', { id: 'slow' }, () => {}, () => {});
    await vi.waitFor(() => expect(resolvePending).toBeDefined());
    cancel();
    await vi.waitFor(() => expect(cancelled).toHaveBeenCalledOnce());
  });

  it('preserves currentClient(), propagates wire origin both ways, and aborts on disconnect for native @apackdev/link asks', async () => {
    let observedClient: string | undefined;
    let askAborted = false;
    let releaseAsk: (() => void) | undefined;

    type AskDefs = {
      ENTITY_EXISTS: { args: { id: string }; answer: { exists: boolean; client?: string }; progress: { pct: number } };
    };
    const appState = state<{}, never, AskDefs>()({
      answers: {
        ENTITY_EXISTS: async (args, { signal, progress }) => {
          observedClient = currentClient();
          progress({ pct: 50 });
          if (args.id === 'hold') {
            await new Promise<void>((resolve) => {
              releaseAsk = resolve;
              signal.addEventListener('abort', () => {
                askAborted = true;
                resolve();
              }, { once: true });
            });
          }
          return { exists: true, client: observedClient };
        },
      },
    });

    const registry = createNativePackTestRegistry();
    registry.registerPack({
      id: 'host',
      features: {
        application: {
          system: {
            machine: appState,
            receives: ['ENTITY_EXISTS'],
            asks: { ENTITY_EXISTS: [] },
          },
        },
      },
    });
    const steps: StepLog[] = [];
    const liveBus = createBus({
      registry,
      onOutgoing: () => {},
      listen: () => () => {},
      onStep: (step) => steps.push(step),
    }).start();
    cleanups.push(() => liveBus.stop());

    const { connectClient, acceptor } = setup({ bus: liveBus, packs: registry });
    const client = connectClient('window:31:1:session-a');

    const inboundOrigin: Origin = { from: 'win-sys-1', step: 7, opId: 3, ref: 'host/application' };
    let progressOrigin: Origin | undefined;
    let answerOrigin: Origin | undefined;
    const immediate = await new Promise<{ ok: true; value: unknown } | { ok: false; failure: { kind: string; message: string } }>((resolve) => {
      client.remote.ask(
        HOST.application,
        'ENTITY_EXISTS',
        { id: 'fast' },
        (_update, how) => { progressOrigin = how?.origin; },
        (outcome, how) => { answerOrigin = how?.origin; resolve(outcome); },
        { origin: inboundOrigin },
      );
    });
    expect(immediate).toEqual({ ok: true, value: { exists: true, client: 'window:31:1:session-a' } });
    expect(observedClient).toBe('window:31:1:session-a');
    expect(steps.some((step) => step.handled.some((h) => h.kind === 'ask' && h.origin?.from === 'win-sys-1' && h.origin?.step === 7))).toBe(true);
    expect(progressOrigin?.from).toBeDefined();
    expect(answerOrigin?.from).toBeDefined();
    expect(steps.some((step) => step.systemId === answerOrigin?.from && step.number === answerOrigin?.step)).toBe(true);

    // Start a long-running native ask and disconnect the link -> handler's AbortSignal must abort
    client.remote.ask(HOST.application, 'ENTITY_EXISTS', { id: 'hold' }, () => {}, () => {});
    await vi.waitFor(() => expect(releaseAsk).toBeDefined());
    expect(askAborted).toBe(false);

    acceptor.gone('window:31:1:session-a');
    await vi.waitFor(() => expect(askAborted).toBe(true));
  });

  it('streams EARS view updates via follow and stops watches on unfollow or link close', async () => {
    const watchers = new Map<string, { emit: (u: ViewUpdate) => void; stopped: boolean }>();
    const views: ViewHost = {
      watch: (request, observer) => {
        const entry = { emit: observer, stopped: false };
        watchers.set(`${request.ref}:${request.view}`, entry);
        queueMicrotask(() => observer({ ok: true, value: ['v1'], commit: 1 }));
        return {
          stop: () => { entry.stopped = true; },
          caughtUp: (then) => then(),
        };
      },
      stats: () => ({ views: watchers.size, subscriptions: watchers.size }),
      close: () => {},
    };

    const { connectClient, acceptor } = setup({ views });
    const client = connectClient('window:40:1');
    const seen: ViewUpdate[] = [];
    const sub = client.remote.follow(
      'memo-pack/memos',
      'list',
      { filter: 'all' },
      (update) => seen.push(update as ViewUpdate),
      () => {},
    );

    await vi.waitFor(() => expect(seen).toEqual([{ ok: true, value: ['v1'], commit: 1 }]));
    watchers.get('memo-pack/memos:list')!.emit({ ok: true, value: ['v1', 'v2'], commit: 2 });
    await vi.waitFor(() => expect(seen).toHaveLength(2));

    sub.stop();
    await vi.waitFor(() => expect(watchers.get('memo-pack/memos:list')!.stopped).toBe(true));

    // Also verify link close stops active watches
    client.remote.follow('memo-pack/memos', 'detail', {}, () => {}, () => {});
    await vi.waitFor(() => expect(watchers.has('memo-pack/memos:detail')).toBe(true));
    acceptor.gone('window:40:1');
    await vi.waitFor(() => expect(watchers.get('memo-pack/memos:detail')!.stopped).toBe(true));
  });

  it('holds outgoing tell events and ask answers behind dirty elmdb view updates via caughtUp', async () => {
    const engine = _createTestEngine({ entityTypes: ['Memo'] });
    const memoMachine = state<{}, never, { CREATE: { args: { title: string }; answer: { created: string } } }>()({
      answers: {
        CREATE: ({ title }) => {
          engine.create('Memo', { title });
          return { created: title };
        },
      },
    });
    const registry = createNativePackTestRegistry();
    registry.registerPack({
      id: 'memo-pack',
      features: {
        memos: {
          system: {
            machine: memoMachine,
            receives: ['CREATE'],
            asks: { CREATE: [] },
          },
          surface: { receives: ['MEMO_CREATED'] },
          views: defineViews({
            titles: () => engine.query('Memo').ids().map((id) => String(engine.getAttr(id, 'title'))),
          }),
        },
      },
    });
    const views = createViewHost({ ears: () => engine, packs: registry });
    cleanups.push(() => views.close());

    const liveBus = createBus({
      registry,
      onOutgoing: () => {},
      listen: () => () => {},
    }).start();
    cleanups.push(() => liveBus.stop());

    const { acceptor, emitter } = setup({ views, packs: registry, bus: liveBus });
    const [clientTransport, serverTransport] = memoryPair();
    const link = dial(clientTransport);
    cleanups.push(() => link.close());

    const arrivalOrder: string[] = [];
    let latestTitles: string[] = [];
    let titlesAtTell: string[] | undefined;

    const remote = join(link, createNoopPort((to, payload, cause) => {
      const msg = decodeBusEnvelope(to, payload, decodeDiagnosticCause(cause));
      if (msg?.event.type === 'MEMO_CREATED') {
        titlesAtTell = [...latestTitles];
        arrivalOrder.push(`tell:${String((msg.event as { title?: string }).title)}`);
      }
    }));
    acceptor.take(serverTransport, 'window:50:1');

    remote.follow(
      'memo-pack/memos',
      'titles',
      undefined,
      (update) => {
        const u = update as ViewUpdate<string[]>;
        if (u.ok) {
          latestTitles = u.value;
          arrivalOrder.push(`view:${u.value.join(',')}`);
        }
      },
      () => {},
    );
    await vi.waitFor(() => expect(arrivalOrder).toEqual(['view:']));

    // 1. Native ask commits to elmdb -> view update must arrive BEFORE ask answer.
    const answer = await askPromise(remote, 'memo-pack/memos', 'CREATE', { title: 'alpha' });
    expect(answer).toEqual({ ok: true, value: { created: 'alpha' } });
    expect(latestTitles).toEqual(['alpha']);
    expect(arrivalOrder).toEqual(['view:', 'view:alpha']);

    // 2. Outgoing tell emitted right after an elmdb commit -> view update must arrive BEFORE tell.
    engine.create('Memo', { title: 'beta' });
    emitter.emitOutgoing({
      to: 'memo-pack/memos',
      event: { type: 'MEMO_CREATED', title: 'beta' },
    });
    await vi.waitFor(() => expect(titlesAtTell).toBeDefined());
    expect(titlesAtTell).toEqual(['alpha', 'beta']);
    expect(arrivalOrder).toEqual(['view:', 'view:alpha', 'view:alpha,beta', 'tell:beta']);
  });
});
