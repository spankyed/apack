import { afterEach, describe, expect, it } from 'vitest';
import { createRenderer, defineComponent, h, nextTick, watch } from 'vue';
import { forNet } from '@apackdev/state';
import { vueBinding } from '@apackdev/state/vue';
import type { Surface, SurfaceChrome, SurfaceLifecycleEvent } from '@apackdev/sdk/fe';
import type { ViewUpdate } from '@apackdev/sdk/framework';
import { resolveName, type FeatureRef } from '@apackdev/sdk/ids';
import { _currentDelivery } from '@apackdev/sdk/events';
import { computeCrumbs, createShell, HOST, provideHostState, useHostState, type ShellRuntime } from '../../../../src/fe/index.ts';
import { fakeShell, settle, surface as emptySurface } from './fakes.ts';

const PACK_ID = 'notes-pack';
const NOTES_REF = `${PACK_ID}/notes` as FeatureRef;
const OTHER_REF = 'other-pack/board' as FeatureRef;

interface NotesNet {
  systems: {
    notes: {
      events: { type: 'PING'; noteId: string };
      asks: {
        LIST_NOTES: { args: {}; answer: { items: string[] }; progress: number };
        SAVE_NOTE: { args: { id: string; title: string }; answer: { ok: true }; refuses: 'invalid' };
      };
    };
  };
  surfaces: {
    notes: { events: NotesEvents };
  };
  views: {
    notes: {
      summary: { args: {}; result: { count: number } };
    };
  };
}

type NotesShape = {
  data: {
    started: boolean;
    ownsAppLayout: boolean;
    items: string[];
    progressChunks: number[];
    selectedId: string | null;
    summaryCount: number | null;
    summaryError: string | null;
    saveError: string | null;
    savedCount: number;
  };
  calls: {
    save: { single: { id: string; title: string } };
  };
  states: {
    list: {};
    detail: {};
  };
};

type NotesEvents =
  | SurfaceLifecycleEvent
  | { type: 'OPEN_DETAIL'; id: string }
  | { type: 'TRAIL_CLICK'; target: string }
  | { type: 'SEND_PING'; noteId: string }
  | { type: 'SAVE'; id: string; title: string }
  | { type: 'CANCEL_SAVE' };

const notesForNet = forNet<NotesNet>((name) => resolveName(name, PACK_ID));

function buildNotesState(hooks: { onExit?: () => void } = {}) {
  return notesForNet<NotesShape, NotesEvents, {}>()({
    data: {
      started: false,
      ownsAppLayout: false,
      items: [],
      progressChunks: [],
      selectedId: null,
      summaryCount: null,
      summaryError: null,
      saveError: null,
      savedCount: 0,
    },
    initial: 'list',
    run: ({ onExit }) => {
      onExit(() => { hooks.onExit?.(); });
    },
    loads: (load) => ({
      items: load('notes', 'LIST_NOTES', {
        progress: (chunks, { data }) => ({
          data: { progressChunks: [...data.progressChunks, ...chunks] },
        }),
        done: (outcome) => {
          if (outcome.ok) return { data: { items: outcome.value.items } };
        },
      }),
    }),
    follows: (follow) => ({
      summary: follow('notes', 'summary', {
        updated: (update) => {
          if (update.ok) return { data: { summaryCount: update.value.count, summaryError: null } };
          return { data: { summaryError: update.failure.message } };
        },
      }),
    }),
    calls: ({ single }) => ({
      save: single('notes', 'SAVE_NOTE', {
        done: (outcome, { data }) => {
          if (outcome.ok) return { data: { savedCount: data.savedCount + 1, saveError: null } };
          return { data: { saveError: `${outcome.failure.kind}:${outcome.failure.message}` } };
        },
      }),
    }),
    on: {
      SURFACE_STARTED: (ev) => ({ data: { started: true, ownsAppLayout: ev.ownsAppLayout } }),
      OPEN_DETAIL: (ev) => ({ at: 'detail', data: { selectedId: ev.id } }),
      TRAIL_CLICK: (ev) => {
        if (ev.target === 'list') return { at: 'list', data: { selectedId: null } };
      },
      SEND_PING: (ev, { tell }) => {
        tell('notes', { type: 'PING', noteId: ev.noteId });
      },
      SAVE: (ev, { call }) => {
        call('save', { id: ev.id, title: ev.title });
      },
      CANCEL_SAVE: (_ev, { cancel }) => {
        cancel('save');
      },
    },
    states: {
      list: {},
      detail: {},
    },
  });
}

const notesChrome: SurfaceChrome<{ readonly at?: string; readonly data: { readonly selectedId: string | null } }> = {
  default: { label: 'Notes', target: 'list' },
  menu: [{ label: 'New Note', event: { type: 'NEW_NOTE' } }],
  states: {
    list: {
      breadcrumb: { label: 'Notes', target: 'list' },
    },
    detail: {
      breadcrumb: (s) => ({ label: `Note ${s.data.selectedId ?? ''}`, target: 'detail' }),
      menu: (s) => [{ label: 'Delete Note', event: { type: 'DELETE_NOTE', id: s.data.selectedId ?? '' } }],
    },
  },
};

type BoardEvent = SurfaceLifecycleEvent | { type: 'SET_FILTER'; filter: string };

const boardForNet = forNet<{ systems: {}; surfaces: {}; views: {} }>((name) => resolveName(name, 'other-pack'));
function buildBoardState(hooks: { onExit?: () => void } = {}) {
  return boardForNet<{ data: { startedCount: number; filter: string } }, BoardEvent, {}>()({
    data: { startedCount: 0, filter: '' },
    run: ({ onExit }) => { onExit(() => hooks.onExit?.()); },
    on: {
      SURFACE_STARTED: (_ev, { data }) => ({ data: { startedCount: data.startedCount + 1 } }),
      SET_FILTER: (ev) => ({ data: { filter: ev.filter } }),
    },
  });
}

const activeShells: ShellRuntime[] = [];
afterEach(() => {
  for (const shell of activeShells.splice(0)) shell.stop();
});

function startFakeShell(surfaces: Surface[]) {
  const fake = fakeShell({ surfaces });
  const shell = createShell(fake.options, { ownsLastActiveSurface: true }).start();
  activeShells.push(shell);
  fake.client.connect();
  return { fake, shell };
}

describe('frontend @apackdev/state shell system', () => {
  it('delivers SURFACE_STARTED, runs loads/calls asks with progress and cancellation, tells, and follows views', async () => {
    const viewObservers: Array<(u: ViewUpdate) => void> = [];
    let viewStops = 0;

    const notesState = buildNotesState();
    const notesSurface: Surface = {
      id: NOTES_REF,
      label: 'Notes',
      state: notesState,
      chrome: notesChrome,
      canvas: {},
    };
    const fake = fakeShell({ surfaces: [notesSurface] });
    fake.client.watchView.mockImplementation((_req, observer) => {
      viewObservers.push(observer);
      return () => { viewStops++; };
    });
    const shell = createShell(fake.options, { ownsLastActiveSurface: true }).start();
    activeShells.push(shell);
    fake.client.connect();
    await settle();

    expect(shell.readSurface(NOTES_REF)).toMatchObject({
      at: 'list',
      data: expect.objectContaining({ started: true, ownsAppLayout: true }),
    });

    // 1. `loads` issued LIST_NOTES over client.send
    const listCall = fake.client.send.mock.calls.find(([m]) => m.event.type === 'LIST_NOTES')?.[0];
    expect(listCall).toMatchObject({ to: NOTES_REF, sender: HOST.application, event: { type: 'LIST_NOTES' } });

    fake.client.receive({
      to: HOST.application,
      answering: listCall!.call,
      event: { type: 'ASK_PROGRESS', asked: 'LIST_NOTES', update: 50 },
    });
    fake.client.receive({
      to: HOST.application,
      answering: listCall!.call,
      event: { type: 'ASK_ANSWERED', asked: 'LIST_NOTES', answer: { items: ['alpha', 'beta'] } },
    });
    await settle();

    expect(shell.readSurface(NOTES_REF)!.data).toMatchObject({
      items: ['alpha', 'beta'],
      progressChunks: [50],
    });

    // 2. `tell` routes to client.send
    shell.sendToSurface(NOTES_REF, { type: 'SEND_PING', noteId: 'n1' });
    expect(fake.client.send).toHaveBeenCalledWith(expect.objectContaining({
      to: NOTES_REF,
      event: { type: 'PING', noteId: 'n1' },
    }));

    // 3. `calls` imperative ask + refusal + cancellation
    shell.sendToSurface(NOTES_REF, { type: 'SAVE', id: 'n1', title: '' });
    const saveCall1 = fake.client.send.mock.calls.find(([m]) => m.event.type === 'SAVE_NOTE')?.[0];
    expect(saveCall1).toMatchObject({ to: NOTES_REF, event: { type: 'SAVE_NOTE', id: 'n1', title: '' } });

    fake.client.receive({
      to: HOST.application,
      answering: saveCall1!.call,
      event: { type: 'ASK_FAILED', asked: 'SAVE_NOTE', failure: { kind: 'invalid', message: 'Title required' } },
    });
    await settle();
    expect(shell.readSurface(NOTES_REF)!.data.saveError).toBe('invalid:Title required');

    // Start second save and cancel it
    shell.sendToSurface(NOTES_REF, { type: 'SAVE', id: 'n2', title: 'Draft' });
    const saveCalls = fake.client.send.mock.calls.filter(([m]) => m.event.type === 'SAVE_NOTE');
    const saveCall2 = saveCalls[saveCalls.length - 1]![0];
    shell.sendToSurface(NOTES_REF, { type: 'CANCEL_SAVE' });
    expect(fake.client.send).toHaveBeenCalledWith(
      expect.objectContaining({ to: NOTES_REF, answering: saveCall2.call, event: { type: 'ASK_CANCELLED' } }),
      expect.any(Function),
    );

    // 4. `follows` view updates (ok + error)
    expect(viewObservers).toHaveLength(1);
    viewObservers[0]!({ ok: true, value: { count: 7 }, commit: 1 });
    await settle();
    expect(shell.readSurface(NOTES_REF)!.data).toMatchObject({ summaryCount: 7, summaryError: null });

    viewObservers[0]!({ ok: false, error: 'view failed', commit: 2 });
    await settle();
    expect(shell.readSurface(NOTES_REF)!.data).toMatchObject({ summaryError: 'view failed' });

    shell.stop();
    expect(viewStops).toBe(1);
  });

  it('computes SurfaceChrome breadcrumbs and merged contextMenu via trail.ts and handles TRAIL_CLICK', async () => {
    const notesSurface: Surface = {
      id: NOTES_REF,
      label: 'Notes',
      state: buildNotesState(),
      chrome: notesChrome,
      canvas: {},
    };
    const plainSurface: Surface = {
      id: OTHER_REF,
      label: 'Board',
      state: buildBoardState(),
      canvas: {},
    };
    const { shell } = startFakeShell([notesSurface, plainSurface]);
    await settle();

    const trailOf = (surface: Surface) => {
      const snap = shell.readSurface(surface.id)!;
      return computeCrumbs({ id: surface.id, at: snap.at, data: snap.data, chrome: surface.chrome });
    };

    // Initial state: list
    expect(trailOf(notesSurface)).toEqual({
      crumbs: [{ label: 'Notes', target: 'list' }],
      menuItems: [{ label: 'New Note', event: { type: 'NEW_NOTE' } }],
      target: 'list',
    });

    // Move to detail: prepends default crumb and merges state menu with separator
    shell.sendToSurface(NOTES_REF, { type: 'OPEN_DETAIL', id: '42' });
    await settle();
    expect(trailOf(notesSurface)).toEqual({
      crumbs: [
        { label: 'Notes', target: 'list' },
        { label: 'Note 42', target: 'detail' },
      ],
      menuItems: [
        { label: 'New Note', event: { type: 'NEW_NOTE' } },
        { label: 'Delete Note', event: { type: 'DELETE_NOTE', id: '42' }, separator: true },
      ],
      target: 'detail',
    });

    // TRAIL_CLICK routes to the active surface and returns to list
    shell.send({ type: 'TRAIL_CLICK', target: 'list' });
    await settle();
    expect(trailOf(notesSurface).crumbs).toEqual([{ label: 'Notes', target: 'list' }]);

    // Switching to a @apackdev/state surface without chrome falls back to capitalized featureId
    shell.send({ type: 'SELECT_SURFACE', surface: OTHER_REF });
    await settle();
    expect(trailOf(plainSurface).crumbs).toEqual([{ label: 'Board', target: '' }]);
  });

  it('works with @apackdev/state/vue vueBinding(resolve) provide/useState directly from shell.system', async () => {
    const notesState = buildNotesState();
    const notesSurface: Surface = {
      id: NOTES_REF,
      label: 'Notes',
      state: notesState,
      canvas: {},
    };
    const { shell } = startFakeShell([notesSurface]);
    await settle();

    const { provide, useState } = vueBinding<{ notes: typeof notesState }>((name) => resolveName(name, PACK_ID));
    let observedAt = '';
    let observedSelected: string | null = null;
    let sendFn: ((ev: NotesEvents) => void) | undefined;

    const { createApp } = createRenderer<object, object>({
      createElement: () => ({}),
      createText: () => ({}),
      createComment: () => ({}),
      setText: () => {},
      setElementText: () => {},
      insert: () => {},
      remove: () => {},
      patchProp: () => {},
      parentNode: () => null,
      nextSibling: () => null,
    });

    const Comp = defineComponent({
      setup() {
        const { state, send } = useState('notes');
        sendFn = send;
        return () => {
          observedAt = state.value.at;
          observedSelected = state.value.data.selectedId;
          return h('div');
        };
      },
    });

    const app = createApp(Comp);
    provide(app, shell.system);
    app.mount({});

    expect(observedAt).toBe('list');
    expect(observedSelected).toBeNull();

    sendFn!({ type: 'OPEN_DETAIL', id: 'vue-1' });
    await settle();
    expect(observedAt).toBe('detail');
    expect(observedSelected).toBe('vue-1');

    app.unmount();
  });

  it('stops one @apackdev/state surface on pack unload without restarting sibling surfaces or resetting their state', async () => {
    let notesExits = 0;
    let boardExits = 0;
    const makeNotesSurface = (): Surface => ({
      id: NOTES_REF,
      label: 'Notes',
      state: buildNotesState({ onExit: () => { notesExits++; } }),
      canvas: {},
    });
    const boardSurface: Surface = {
      id: OTHER_REF,
      label: 'Board',
      state: buildBoardState({ onExit: () => { boardExits++; } }),
      canvas: {},
    };

    const { fake, shell } = startFakeShell([emptySurface('host/packs'), makeNotesSurface(), boardSurface]);
    await settle();
    expect(shell.system.read({ ref: NOTES_REF })).toBeDefined();
    expect(shell.system.read({ ref: OTHER_REF })).toBeDefined();

    // Mutate sibling board's in-memory state before unloading notes-pack
    shell.sendToSurface(OTHER_REF, { type: 'SET_FILTER', filter: 'keep-me' });
    await settle();
    expect(shell.readSurface(OTHER_REF)!.data).toEqual({ startedCount: 1, filter: 'keep-me' });

    // Unload notes-pack: stops only notes via per-ref handle; sibling board stays running untouched
    shell.send({ type: 'PACK_SURFACES_UNLOADED', packId: PACK_ID });
    await settle();
    expect(notesExits).toBe(1);
    expect(shell.system.read({ ref: NOTES_REF })).toBeUndefined();
    expect(boardExits).toBe(0);
    expect(shell.system.read({ ref: OTHER_REF })).toMatchObject({
      data: { startedCount: 1, filter: 'keep-me' },
    });
    expect(shell.readSurface(OTHER_REF)!.data).toEqual({ startedCount: 1, filter: 'keep-me' });

    // Reload notes-pack: starts fresh with no duplicate-ref collision and still does not disturb board
    const reloaded = makeNotesSurface();
    fake.acceptSurface(reloaded);
    shell.send({ type: 'PACK_FRONTEND_LOADED', packId: PACK_ID, registrationId: 'reg-2', surfaceIds: [reloaded.id] });
    await settle();
    expect(shell.system.read({ ref: NOTES_REF })).toBeDefined();
    expect(shell.readSurface(NOTES_REF)).toMatchObject({ at: 'list' });
    expect(boardExits).toBe(0);
    expect(shell.readSurface(OTHER_REF)!.data).toEqual({ startedCount: 1, filter: 'keep-me' });

    // Stopping shell stops all remaining surfaces cleanly
    shell.stop();
    expect(notesExits).toBe(2);
    expect(boardExits).toBe(1);
  });

  it('stops surface handles synchronously before packFrontends.unload while preserving last snapshot across Vue unmount', async () => {
    const order: string[] = [];
    const notesState = buildNotesState({ onExit: () => { order.push('surface:exit'); } });
    const notesSurface: Surface = {
      id: NOTES_REF,
      label: 'Notes',
      state: notesState,
      canvas: {},
    };
    const { fake, shell } = startFakeShell([emptySurface('host/packs'), notesSurface]);
    fake.packFrontends.unload.mockImplementation(() => { order.push('packFrontends:unload'); });
    await settle();

    // Direct `@apackdev/state/vue` binding — no custom `__v_isRef` wrapper needed.
    const { provide: providePackState, useState: usePackState } = vueBinding<{ notes: typeof notesState }>(
      (name) => resolveName(name, PACK_ID),
    );

    const { createApp } = createRenderer<object, object>({
      createElement: () => ({}),
      createText: () => ({}),
      createComment: () => ({}),
      setText: () => {},
      setElementText: () => {},
      insert: () => {},
      remove: () => {},
      patchProp: () => {},
      parentNode: () => null,
      nextSibling: () => null,
    });

    const syncErrors: unknown[] = [];
    let unmountedChild = false;
    const ChildSurface = defineComponent({
      setup() {
        const { state: notes } = usePackState('notes');
        watch(() => notes.value.data.selectedId, () => {}, { flush: 'sync' });
        return () => {
          // Accessing .at and .data must never observe undefined even right after synchronous sys.stop()
          void notes.value.at;
          void notes.value.data.selectedId;
          return h('div');
        };
      },
      unmounted() {
        unmountedChild = true;
      },
    });
    const Root = defineComponent({
      setup() {
        const { state: appState } = useHostState('application');
        return () => (appState.value.data.surfaceIds.includes(NOTES_REF) ? h(ChildSurface) : null);
      },
    });

    const app = createApp(Root);
    app.config.errorHandler = (err) => syncErrors.push(err);
    provideHostState(app, shell.system);
    providePackState(app, shell.system);
    app.mount({});

    // Unload pack: surface handle must stop synchronously BEFORE packFrontends.unload runs
    shell.send({ type: 'PACK_SURFACES_UNLOADED', packId: PACK_ID });
    expect(shell.system.read({ ref: NOTES_REF })).toBeUndefined();
    expect(order).toEqual(['surface:exit', 'packFrontends:unload']);

    await nextTick();
    expect(unmountedChild).toBe(true);
    expect(syncErrors).toEqual([]);

    app.unmount();
  });

  it('delivers SURFACE_STARTED before packClientReady fires and preserves _currentDelivery across backend replies', async () => {
    const events: Array<{ step: string; receiver: string | undefined }> = [];
    const probeState = forNet<{
      systems: {};
      surfaces: { probe: { events: SurfaceLifecycleEvent | { type: 'BACKEND_HELLO' } } };
      views: {};
    }>((name) => resolveName(name, PACK_ID))<{}, SurfaceLifecycleEvent | { type: 'BACKEND_HELLO' }>()({
      on: {
        SURFACE_STARTED: () => {
          events.push({ step: 'SURFACE_STARTED', receiver: _currentDelivery()?.receiver });
        },
        BACKEND_HELLO: () => {
          events.push({ step: 'BACKEND_HELLO', receiver: _currentDelivery()?.receiver });
        },
      },
    });
    const probeRef = `${PACK_ID}/probe` as FeatureRef;
    const probeSurface: Surface = { id: probeRef, label: 'Probe', state: probeState, canvas: {} };

    const { fake, shell } = startFakeShell([emptySurface('host/packs')]);
    fake.client.connect();
    await settle();

    // Simulate a backend client whose packClientReady synchronously pushes a startup broadcast back to the surface
    fake.client.packClientReady.mockImplementation(async () => {
      events.push({ step: 'packClientReady', receiver: _currentDelivery()?.receiver });
      fake.client.receive({ to: probeRef, event: { type: 'BACKEND_HELLO' } });
    });
    fake.client.loadedPacks.mockResolvedValue([{ id: PACK_ID, version: '1.0.0', registrationId: 'reg-1' }]);
    fake.packFrontends.load.mockImplementation(async () => {
      fake.acceptSurface(probeSurface);
      return [probeSurface];
    });

    shell.send({ type: 'LOAD_PACK_FRONTENDS' });
    await settle();

    expect(events).toEqual([
      { step: 'SURFACE_STARTED', receiver: probeRef },
      { step: 'packClientReady', receiver: undefined },
      { step: 'BACKEND_HELLO', receiver: probeRef },
    ]);
  });

  it('preserves _currentDelivery when a surface sends to the shell peer during flush, observes sys.send via onEvent, and keeps surfaceGenerations monotonic across unload/reload', async () => {
    const receivedDeliveries: Array<{ type: string; receiver: string | undefined }> = [];
    const targetRef = `${PACK_ID}/target` as FeatureRef;
    const senderRef = `${PACK_ID}/sender` as FeatureRef;

    const targetState = forNet<{
      systems: {};
      surfaces: { target: { events: SurfaceLifecycleEvent | { type: 'PING' } } };
      views: {};
    }>((name) => resolveName(name, PACK_ID))<{}, SurfaceLifecycleEvent | { type: 'PING' }>()({
      on: {
        PING: () => {
          receivedDeliveries.push({ type: 'PING', receiver: _currentDelivery()?.receiver });
        },
      },
    });

    const senderState = forNet<{
      systems: {};
      surfaces: { sender: { events: SurfaceLifecycleEvent | { type: 'TRIGGER' } } };
      views: {};
      peers: { shell: { events: { type: 'OPEN_SURFACE'; surface: string; events: Array<{ type: 'PING' }> } } };
    }>((name) => resolveName(name, PACK_ID))<{}, SurfaceLifecycleEvent | { type: 'TRIGGER' }>()({
      on: {
        TRIGGER: (_event, { tell }) => {
          tell({ peer: 'shell' }, { type: 'OPEN_SURFACE', surface: targetRef, events: [{ type: 'PING' }] });
        },
      },
    });

    const targetSurface: Surface = { id: targetRef, label: 'Target', state: targetState, canvas: {} };
    const senderSurface: Surface = { id: senderRef, label: 'Sender', state: senderState, canvas: {} };

    const { fake, shell } = startFakeShell([emptySurface('host/packs'), senderSurface, targetSurface]);
    await settle();

    const observed: Array<{ to: string; type: string }> = [];
    const sub = shell.onEvent((record) => observed.push({ to: record.to, type: record.event.type }));

    // Sending directly through shell.system.send must notify onEvent and preserve _currentDelivery on target
    shell.system.send({ ref: senderRef }, { type: 'TRIGGER' });
    await settle();

    expect(receivedDeliveries).toEqual([{ type: 'PING', receiver: targetRef }]);
    expect(observed).toEqual(expect.arrayContaining([
      { to: senderRef, type: 'TRIGGER' },
      { to: HOST.application, type: 'OPEN_SURFACE' },
      { to: targetRef, type: 'PING' },
    ]));
    sub.unsubscribe();

    // Unload and reload the pack: surfaceGenerations must monotonically increase (1 -> 2), never reset to 1
    expect(shell.read()!.data.surfaceGenerations[targetRef]).toBe(1);
    shell.send({ type: 'PACK_SURFACES_UNLOADED', packId: PACK_ID });
    await settle();
    expect(shell.read()!.data.surfaceGenerations[targetRef]).toBe(1);

    const reloadedTarget: Surface = { id: targetRef, label: 'Target', state: targetState, canvas: {} };
    fake.acceptSurface(reloadedTarget);
    shell.send({ type: 'PACK_FRONTEND_LOADED', packId: PACK_ID, registrationId: 'reg-2', surfaceIds: [reloadedTarget.id] });
    await settle();
    expect(shell.read()!.data.surfaceGenerations[targetRef]).toBe(2);
  });

  it('keeps shell and entity-opening snapshot data free of Set, Map, functions, and class/Vue instances', async () => {
    const assertPlainData = (value: unknown, path = 'root'): void => {
      if (value === null || value === undefined) return;
      const t = typeof value;
      if (t === 'string' || t === 'number' || t === 'boolean') return;
      if (t === 'function' || t === 'symbol') {
        throw new Error(`Non-plain ${t} found at ${path}`);
      }
      if (value instanceof Set || value instanceof Map || value instanceof WeakSet || value instanceof WeakMap) {
        throw new Error(`Non-plain collection ${value.constructor.name} found at ${path}`);
      }
      if (Array.isArray(value)) {
        value.forEach((item, index) => assertPlainData(item, `${path}[${index}]`));
        return;
      }
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        throw new Error(`Non-plain class instance (${proto?.constructor?.name ?? 'unknown'}) found at ${path}`);
      }
      for (const [k, v] of Object.entries(value)) {
        assertPlainData(v, `${path}.${k}`);
      }
    };

    const notesSurface = emptySurface(NOTES_REF);
    const { fake, shell } = startFakeShell([emptySurface('host/packs'), notesSurface]);
    fake.declarations.set(NOTES_REF, { ...fake.declarations.get(NOTES_REF)!, opens: ['Note'] });
    fake.bindings.set(NOTES_REF, { ...fake.bindings.get(NOTES_REF)!, opens: ['Note'] });
    fake.catalog.status.mockReturnValue('ready');
    fake.client.connect();
    fake.client.receive({ to: HOST.application, event: { type: 'CLIENT_CONNECTED', hasOnboarded: true, surfaceVisibility: {} } });

    let releaseExists!: (exists: boolean) => void;
    fake.client.entityExists.mockImplementation(() => new Promise((resolve) => { releaseExists = resolve; }));
    shell.send({ type: 'OPEN_ENTITY', id: 'Note-123' });
    await settle();

    // Inspect both shell data and mid-flight entity-opening data (`checking` state with captured target binding identity)
    assertPlainData(shell.read()!.data, 'shell.data');
    assertPlainData(shell.entityOpening()!.data, 'entityOpening.data');
    expect(() => JSON.stringify(shell.read()!.data)).not.toThrow();
    expect(() => JSON.stringify(shell.entityOpening()!.data)).not.toThrow();
    expect(shell.entityOpening()!.data.request?.target?.binding).toMatchObject({
      token: expect.any(String),
      packId: PACK_ID,
    });

    releaseExists(true);
    await settle();
  });
});
