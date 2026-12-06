// The flows editor follows `flows/list` and `flows/graph` directly in `@apackdev/state`: no Vue bounce events and no
// `writes.refreshes` re-subscriptions. While any optimistic graph write is unanswered, `follows.graph` snapshots are
// buffered in `serverGraph` so an older snapshot cannot undo an edit on screen; when the last write settles, any held
// snapshot (delivered before `ASK_ANSWERED` by the server's `caughtUp` barrier) or rollback snapshot on refusal is
// applied immediately.
import { beforeEach, expect, it, vi } from 'vitest';
import { system, type EventsOf, type Outcome } from '@apackdev/state';
import { defectGuard } from '@apackdev/state/testing';
import { startFeTestRuntime } from '@apackdev/sdk/testing';
import type { EdgeEntity, NodeEntity } from '#generated/types.ts';
import type { EARS } from '#generated/ears.ts';
import type { FlowExtendedData } from '#features/flows/be/types.ts';

const layouts = vi.hoisted(() => [] as Array<(positions: Record<string, { x: number; y: number }>) => void>);
vi.mock('#features/flows/fe/canvas/layout-utils.ts', async original => ({
  ...await original<typeof import('#features/flows/fe/canvas/layout-utils.ts')>(),
  calculateLayoutAsync: vi.fn(() => new Promise<Record<string, { x: number; y: number }>>(resolve => layouts.push(resolve))),
}));

const { default: flowsState } = await import('#features/flows/fe/state.ts');

interface RecordedAsk {
  name: string;
  args: Record<string, unknown>;
  done: (outcome: Outcome<unknown>) => void;
}

interface FollowSub {
  feature: string;
  view: string;
  args: unknown;
  updated: (value: unknown) => void;
  stopped: boolean;
}

const node = (id: string, label = id) => ({ id, entityType: 'Node', createdAt: 1, nodeType: 'listener', label, scope: 'entry', eventType: 'flow.entry' }) as unknown as NodeEntity;
const edge = (id: string, source: string, target: string) => ({ id, source, target, kind: 'transitions_to' }) as unknown as EdgeEntity;

function start() {
  const asks: RecordedAsk[] = [];
  const follows: FollowSub[] = [];
  const guard = defectGuard();
  const sys = system({ side: 'window', onDefect: guard.onDefect });
  sys.attach({
    tell: () => {},
    ask: (_to, name, args, _progress, done) => {
      asks.push({ name, args: (args ?? {}) as Record<string, unknown>, done });
      return () => {};
    },
    follow: (feature, view, args, updated) => {
      const sub: FollowSub = { feature, view, args, updated, stopped: false };
      follows.push(sub);
      return { stop: () => { sub.stopped = true; } };
    },
  });
  const handle = sys.start('default-setup/flows', flowsState);

  const asked = (name: string, nth = 0) => {
    const ask = asks.filter(a => a.name === name)[nth];
    if (!ask) throw new Error(`no ${name} #${nth} was asked`);
    return ask;
  };
  const end = async (ask: RecordedAsk, outcome: Outcome<unknown>) => {
    ask.done(outcome);
    await Promise.resolve();
  };
  const pushList = (flows: Array<{ id: EARS.EntityId; label: string }>, rootFlowId?: EARS.EntityId) => {
    const sub = [...follows].reverse().find(f => f.view === 'list' && !f.stopped);
    if (!sub) throw new Error('No active flows/list follow');
    sub.updated({ ok: true, value: { flows, rootFlowId } });
  };
  const pushGraph = (flowId: string, value: FlowExtendedData | null) => {
    const sub = [...follows].reverse().find(
      f => f.view === 'graph' && (f.args as { flowId?: string } | undefined)?.flowId === flowId,
    );
    if (!sub) throw new Error(`No flows/graph follow registered for ${flowId}`);
    sub.updated({ ok: true, value });
  };
  const pushNodes = (flowId: string, ...nodes: NodeEntity[]) => pushGraph(flowId, { nodes, edges: [] });

  return {
    sys,
    asks,
    follows,
    asked,
    pushList,
    pushGraph,
    pushNodes,
    answer: (ask: RecordedAsk, value?: unknown) => end(ask, { ok: true, value }),
    refuse: (ask: RecordedAsk, message: string) => end(ask, { ok: false, failure: { kind: 'failed', message } }),
    read: () => sys.read(handle),
    data: () => sys.read(handle).data,
    labels: () => sys.read(handle).data.graph.nodes.map(each => each.label),
    send: (event: EventsOf<typeof flowsState>) => sys.send(handle, event),
    cleanup: () => {
      guard.assertNone();
      sys.stop();
      guard[Symbol.dispose]();
    },
  };
}

/** A flow open in the editor, as its first graph read left it */
function open(flowId = 'Flow-first', ...nodes: NodeEntity[]) {
  const ctx = start();
  ctx.send({ type: 'OPEN_ENTITY', id: flowId as EARS.EntityId });
  ctx.pushNodes(flowId, ...(nodes.length ? nodes : [node('Node-first')]));
  return ctx;
}

beforeEach(() => {
  layouts.length = 0;
});

it('opens a flow on its graph view\'s first read, asking the backend nothing', () => {
  const ctx = start();
  try {
    ctx.send({ type: 'NODE.REVEAL', flowId: 'Flow-first', nodeId: 'Node-first' });
    expect(ctx.asks).toEqual([]);
    expect(ctx.data().pendingFlow?.flowId).toBe('Flow-first');
    expect(ctx.follows.filter(f => f.view === 'graph').map(f => f.args)).toEqual([{ flowId: 'Flow-first' }]);

    ctx.pushNodes('Flow-first', node('Node-first'));
    expect(ctx.data()).toMatchObject({ selectedFlowId: 'Flow-first', editingNodeId: 'Node-first', selectedNodeId: 'Node-first', pendingFlow: undefined });
    expect(ctx.read().at).toBe('view');
  } finally {
    ctx.cleanup();
  }
});

it('opens the flow asked for last, ignoring late reads from a stopped follow', () => {
  const ctx = start();
  try {
    ctx.send({ type: 'NODE.REVEAL', flowId: 'Flow-first', nodeId: 'Node-first' });
    const firstSub = ctx.follows.find(f => f.view === 'graph' && (f.args as { flowId?: string })?.flowId === 'Flow-first')!;
    ctx.send({ type: 'NODE.REVEAL', flowId: 'Flow-second', nodeId: 'Node-second' });
    expect(firstSub.stopped).toBe(true);

    // Late delivery on stopped follow is dropped by the kernel.
    firstSub.updated({ ok: true, value: { nodes: [node('Node-first')], edges: [] } });
    expect(ctx.data().selectedFlowId).toBeUndefined();

    ctx.pushNodes('Flow-second', node('Node-second'));
    expect(ctx.data()).toMatchObject({ selectedFlowId: 'Flow-second', editingNodeId: 'Node-second' });
  } finally {
    ctx.cleanup();
  }
});

it('reveals a node of the shown flow at once, and says so when the flow no longer has it', () => {
  const ctx = open();
  try {
    ctx.send({ type: 'NODE.REVEAL', flowId: 'Flow-first', nodeId: 'Node-first' });
    expect(ctx.data().editingNodeId).toBe('Node-first');
    ctx.send({ type: 'NODE.REVEAL', flowId: 'Flow-first', nodeId: 'Node-missing' });
    expect(ctx.data().canvasError).toContain('Node-missing');
    expect(ctx.data().pendingFlow).toBeUndefined();
  } finally {
    ctx.cleanup();
  }
});

it.each(['leave', 'list'] as const)('opens nothing once the user has gone to %s', where => {
  const ctx = start();
  try {
    ctx.send({ type: 'NODE.REVEAL', flowId: 'Flow-first', nodeId: 'Node-first' });
    const firstSub = ctx.follows.find(f => f.view === 'graph' && (f.args as { flowId?: string })?.flowId === 'Flow-first')!;
    if (where === 'leave') ctx.send({ type: 'SURFACE_DEACTIVATED' });
    else ctx.send({ type: 'TRAIL_CLICK', target: 'list' });
    expect(firstSub.stopped).toBe(true);
    firstSub.updated({ ok: true, value: { nodes: [node('Node-first')], edges: [] } });
    expect(ctx.data().selectedFlowId).toBeUndefined();
  } finally {
    ctx.cleanup();
  }
});

it('follows the shown flow\'s later reads, keeping the open node editor', () => {
  const ctx = open();
  try {
    ctx.send({ type: 'NODE.DOUBLE_CLICK', nodeId: 'Node-first' });
    ctx.pushNodes('Flow-first', node('Node-first', 'renamed elsewhere'), node('Node-added'));
    expect(ctx.labels()).toEqual(['renamed elsewhere', 'Node-added']);
    expect(ctx.data().editingNodeId).toBe('Node-first');
  } finally {
    ctx.cleanup();
  }
});

it('holds a read behind an unanswered write, and applies the held snapshot once the write is answered', async () => {
  const ctx = open('Flow-first', node('Node-first', 'stored'));
  try {
    ctx.send({ type: 'NODE.UPDATE', nodeId: 'Node-first' as EARS.EntityId, updates: { label: 'typed' } });
    const write = ctx.asked('UPDATE_NODE');
    // A read arriving while the write is in flight is buffered rather than undoing optimistic state.
    ctx.pushNodes('Flow-first', node('Node-first', 'stored'));
    expect(ctx.labels()).toEqual(['typed']);

    // Server's caughtUp barrier flushes the committed view before answering the ask.
    ctx.pushNodes('Flow-first', node('Node-first', 'typed (server)'));
    expect(ctx.labels()).toEqual(['typed']);

    await ctx.answer(write);
    expect(ctx.labels()).toEqual(['typed (server)']);
    expect(ctx.data().pendingGraphWrites).toEqual({});
  } finally {
    ctx.cleanup();
  }
});

it('takes the next read as it comes when nothing was held behind an answered write', async () => {
  const ctx = open('Flow-first', node('Node-first', 'stored'));
  try {
    ctx.send({ type: 'NODE.UPDATE', nodeId: 'Node-first' as EARS.EntityId, updates: { label: 'typed' } });
    await ctx.answer(ctx.asked('UPDATE_NODE'));
    expect(ctx.labels()).toEqual(['typed']);
    ctx.pushNodes('Flow-first', node('Node-first', 'typed'));
    expect(ctx.data().pendingGraphWrites).toEqual({});
  } finally {
    ctx.cleanup();
  }
});

it('waits for every write to be answered before applying buffered reads', async () => {
  const ctx = open('Flow-first', node('Node-first', 'stored'));
  try {
    ctx.send({ type: 'NODE.UPDATE', nodeId: 'Node-first' as EARS.EntityId, updates: { label: 'ty' } });
    ctx.send({ type: 'NODE.UPDATE', nodeId: 'Node-first' as EARS.EntityId, updates: { label: 'typed' } });
    ctx.pushNodes('Flow-first', node('Node-first', 'ty'));
    await ctx.answer(ctx.asked('UPDATE_NODE', 0));
    expect(ctx.labels(), 'second write still pending — buffered first read must not undo it').toEqual(['typed']);

    ctx.pushNodes('Flow-first', node('Node-first', 'typed'));
    await ctx.answer(ctx.asked('UPDATE_NODE', 1));
    expect(ctx.labels()).toEqual(['typed']);
    expect(ctx.data().pendingGraphWrites).toEqual({});
  } finally {
    ctx.cleanup();
  }
});

it('shows a refused write\'s reason and rolls back immediately to the last server snapshot', async () => {
  const ctx = start();
  try {
    ctx.send({ type: 'OPEN_ENTITY', id: 'Flow-first' as EARS.EntityId });
    ctx.pushGraph('Flow-first', {
      nodes: [node('Node-first'), node('Node-second')],
      edges: [edge('Edge-1', 'Node-first', 'Node-second')],
    });
    ctx.send({ type: 'EDGE.DISCONNECT', edgeId: 'Edge-1' });
    expect(ctx.data().graph.edges).toEqual([]);

    await ctx.refuse(ctx.asked('DELETE_EDGE'), 'No such edge');
    expect(ctx.data().canvasError).toBe('No such edge');
    expect(ctx.data().graph.edges.map(e => e.id), 'refused edit rolls back from serverGraph without re-subscribing').toEqual(['Edge-1']);
  } finally {
    ctx.cleanup();
  }
});

it('holds no read behind an ask that is not a write over the graph', async () => {
  const ctx = open();
  try {
    ctx.send({ type: 'NODE.UPDATE', nodeId: 'Node-first' as EARS.EntityId, updates: { label: 'typed' } });
    ctx.send({ type: 'ROOT_FLOW.SET', flowId: 'Flow-first' });
    expect(Object.keys(ctx.data().pendingGraphWrites)).toHaveLength(1);
    await ctx.refuse(ctx.asked('SET_ROOT_FLOW'), 'No such flow');
    expect(ctx.data().canvasError).toBe('No such flow');
    expect(Object.keys(ctx.data().pendingGraphWrites), 'the node\'s write is still unanswered').toHaveLength(1);
  } finally {
    ctx.cleanup();
  }
});

it('keeps no ask that has ended among its pending calls', async () => {
  const ctx = open();
  try {
    ctx.send({ type: 'NODE.UPDATE', nodeId: 'Node-first' as EARS.EntityId, updates: { label: 'typed' } });
    expect(Object.keys(ctx.read().pending.updateNode)).toHaveLength(1);
    await ctx.answer(ctx.asked('UPDATE_NODE'));
    expect(Object.keys(ctx.read().pending.updateNode)).toEqual([]);
  } finally {
    ctx.cleanup();
  }
});

it('puts the node the backend made in place of the one drawn, and keeps it even if an older snapshot was buffered', async () => {
  // Creating a node reads the step palette, which the window's frontend host holds
  const stopFe = startFeTestRuntime({ catalog: { status: () => 'ready', problem: () => undefined, references: () => [],
    frontend: () => [], artifacts: () => [], blocks: () => [], events: () => [], dsl: () => [], steps: () => [], subscribe: () => () => {} } });
  const ctx = open();
  try {
    ctx.send({ type: 'NODE.CREATE', nodeType: 'transform' });
    const tempId = ctx.asked('CREATE_NODE').args.tempId as string;
    ctx.pushNodes('Flow-first', node('Node-first'));
    expect(ctx.data().graph.nodes.map(each => each.id), 'the drawn node stays while its write is unanswered').toContain(tempId);

    await ctx.answer(ctx.asked('CREATE_NODE'), { tempId, nodeId: 'Node-new' as EARS.EntityId, node: { ...node('Node-new'), nodeType: 'transform' } as NodeEntity });
    expect(ctx.data().graph.nodes.map(each => each.id)).toEqual(['Node-first', 'Node-new']);
    expect(ctx.data().selectedNodeId).toBe('Node-new');
  } finally {
    ctx.cleanup();
    stopFe();
  }
});

it('leaves the shown flow when its view reads it gone, and gives up opening one that is', () => {
  const ctx = open();
  try {
    ctx.pushGraph('Flow-first', null);
    expect(ctx.read().at).toBe('list');
    expect(ctx.data().selectedFlowId).toBeUndefined();

    ctx.send({ type: 'FLOW.SELECT', flowId: 'Flow-deleted' as EARS.EntityId });
    ctx.pushGraph('Flow-deleted', null);
    expect(ctx.data().pendingFlow).toBeUndefined();
    expect(ctx.data().canvasError).toContain('Flow-deleted');
  } finally {
    ctx.cleanup();
  }
});

it('opens the flow it asked the backend to create, by the answer', async () => {
  const ctx = start();
  try {
    ctx.send({ type: 'FLOW.CREATE' });
    await ctx.answer(ctx.asked('CREATE_FLOW'), { flowId: 'Flow-new' as EARS.EntityId });
    expect(ctx.read().at).toBe('view');
    expect(ctx.data().pendingFlow?.flowId).toBe('Flow-new');
    ctx.pushNodes('Flow-new', node('Node-entry'));
    expect(ctx.data().selectedFlowId).toBe('Flow-new');
  } finally {
    ctx.cleanup();
  }
});

it('labels its breadcrumb from what the list view read', () => {
  const ctx = open();
  try {
    ctx.pushList([{ id: 'Flow-first' as EARS.EntityId, label: 'Main' }], 'Flow-first' as EARS.EntityId);
    expect(ctx.data()).toMatchObject({ flowLabels: { 'Flow-first': 'Main' }, rootFlowId: 'Flow-first' });
  } finally {
    ctx.cleanup();
  }
});

it('asks for the model catalog as it starts, and takes what it is answered', async () => {
  const ctx = start();
  try {
    ctx.send({ type: 'SURFACE_STARTED', ownsAppLayout: true });
    await ctx.answer(ctx.asked('GET_MODEL_CATALOG'), { models: [{ id: 'anthropic:claude' }] });
    expect(ctx.data().models).toEqual([{ id: 'anthropic:claude' }]);
  } finally {
    ctx.cleanup();
  }
});

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

it('does not apply a late layout to a different graph', async () => {
  const ctx = start();
  try {
    ctx.send({ type: 'NODE.REVEAL', flowId: 'Flow-first', nodeId: 'Node-first' });
    ctx.pushNodes('Flow-first', node('Node-first'));
    ctx.send({ type: 'NODE.REVEAL', flowId: 'Flow-second', nodeId: 'Node-second' });
    ctx.pushNodes('Flow-second', node('Node-second'));
    layouts[0]({ 'Node-first': { x: 10, y: 20 } });
    await flushMicrotasks();
    expect(ctx.data().graph.positions).toEqual({});
    layouts[1]({ 'Node-second': { x: 30, y: 40 } });
    await flushMicrotasks();
    expect(ctx.data().graph.positions).toEqual({ 'Node-second': { x: 30, y: 40 } });
  } finally {
    ctx.cleanup();
  }
});

it('applies a layout to the same flow even when its graph was rebuilt while the layout ran', async () => {
  const ctx = open();
  try {
    ctx.send({ type: 'NODE.UPDATE', nodeId: 'Node-first' as EARS.EntityId, updates: { label: 'Renamed' } });
    layouts[0]({ 'Node-first': { x: 10, y: 20 } });
    await flushMicrotasks();
    expect(ctx.data().graph.positions).toEqual({ 'Node-first': { x: 10, y: 20 } });
    expect(ctx.labels()).toEqual(['Renamed']);
  } finally {
    ctx.cleanup();
  }
});

it('drops an in-flight layout cleanly when the flows surface stops', async () => {
  const ctx = open();
  try {
    const pending = layouts[0];
    expect(pending).toBeDefined();
    ctx.sys.stop();
    pending({ 'Node-first': { x: 99, y: 88 } });
    await flushMicrotasks();
  } finally {
    ctx.cleanup();
  }
});

it('keeps following the open flow when opening another deleted flow fails, and returns to list when none was open', () => {
  const ctx = start();
  try {
    // From list (no flow open): deleted pending flow returns to list with error
    ctx.send({ type: 'FLOW.SELECT', flowId: 'Flow-gone' as EARS.EntityId });
    expect(ctx.read().at).toBe('view');
    ctx.pushGraph('Flow-gone', null);
    expect(ctx.read().at).toBe('list');
    expect(ctx.data().pendingFlow).toBeUndefined();
    expect(ctx.data().canvasError).toContain('Flow-gone');

    // With Flow-first open: opening deleted Flow-gone leaves Flow-first open AND still followed
    ctx.send({ type: 'FLOW.SELECT', flowId: 'Flow-first' as EARS.EntityId });
    ctx.pushNodes('Flow-first', node('Node-first', 'initial'));
    expect(ctx.data().selectedFlowId).toBe('Flow-first');

    ctx.send({ type: 'FLOW.SELECT', flowId: 'Flow-gone' as EARS.EntityId });
    ctx.pushGraph('Flow-gone', null);
    expect(ctx.read().at).toBe('view');
    expect(ctx.data().selectedFlowId).toBe('Flow-first');
    expect(ctx.data().pendingFlow).toBeUndefined();

    // External update to Flow-first still arrives because `follows.graph` never stopped
    ctx.pushNodes('Flow-first', node('Node-first', 'updated externally'));
    expect(ctx.labels()).toEqual(['updated externally']);

    // Returning to list keeps Flow-first previewed; double-clicking a deleted flow returns to list
    ctx.send({ type: 'GO.BACK' });
    expect(ctx.read().at).toBe('list');
    ctx.send({ type: 'FLOW.SELECT', flowId: 'Flow-gone-2' as EARS.EntityId });
    expect(ctx.read().at).toBe('view');
    ctx.pushGraph('Flow-gone-2', null);
    expect(ctx.read().at).toBe('list');
    expect(ctx.data().canvasError).toContain('Flow-gone-2');

    // Deleting the old open flow while navigating to a new pending flow does not abort the navigation
    ctx.send({ type: 'FLOW.SELECT', flowId: 'Flow-first' as EARS.EntityId });
    ctx.send({ type: 'FLOW.SELECT', flowId: 'Flow-second' as EARS.EntityId });
    ctx.pushGraph('Flow-first', null);
    expect(ctx.read().at).toBe('view');
    expect(ctx.data().pendingFlow?.flowId).toBe('Flow-second');
    ctx.pushNodes('Flow-second', node('Node-second', 'arrived'));
    expect(ctx.data().selectedFlowId).toBe('Flow-second');
    expect(ctx.labels()).toEqual(['arrived']);
  } finally {
    ctx.cleanup();
  }
});

it('ignores late write settlements from an abandoned flow after switching flows', async () => {
  const ctx = open();
  try {
    ctx.send({ type: 'NODE.UPDATE', nodeId: 'Node-first' as EARS.EntityId, updates: { label: 'Edited A' } });
    const askFromA = ctx.asked('UPDATE_NODE');

    // Switch to Flow-second before Flow-first's write settles
    ctx.send({ type: 'FLOW.SELECT', flowId: 'Flow-second' as EARS.EntityId });
    ctx.pushNodes('Flow-second', node('Node-b', 'B initial'));
    expect(ctx.data().selectedFlowId).toBe('Flow-second');

    // Start an optimistic edit on Flow-second, then settle Flow-first's write as refused
    ctx.send({ type: 'NODE.UPDATE', nodeId: 'Node-b' as EARS.EntityId, updates: { label: 'B edited' } });
    const askFromB = ctx.asked('UPDATE_NODE', 1);
    await ctx.refuse(askFromA, 'stale flow A failure');

    expect(ctx.data().canvasError).toBeUndefined();
    expect(ctx.data().graphWriteRefused).toBe(false);
    expect(ctx.labels()).toEqual(['B edited']);

    await ctx.answer(askFromB);
    expect(ctx.labels()).toEqual(['B edited']);
  } finally {
    ctx.cleanup();
  }
});
