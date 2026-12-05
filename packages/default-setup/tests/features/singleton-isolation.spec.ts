// PR 10 isolation & restart invariants across the 4 retired module singletons:
// 1. Terminal (`terminalSystem` — terminals, bellCount, openings, rewinds, sessions)
// 2. GitHub (`githubSystem` / `codeSystem` — scoped heldSignIn + bounded LRU `parents`, no token in `data`)
// 3. Threads (`threadsSystem` — explicit synchronous handle teardown without `thread-teardown.ts`)
// 4. Brain Scheduler (`flowState` `arms` — per-instance schedule isolation, >24.8-day chunking, no double-fire)
import { afterEach, describe, expect, it, vi } from 'vitest';
import { system, within } from '@apackdev/state';
import { stepRegistry } from '@apackdev/sdk/steps';
import { importFlows, manualClock, mockService, resetTestData, startApp } from '@apackdev/testing/harness';
import { repository } from '#generated/repository.ts';
import { services } from '#generated/services.ts';
import { featureSettings } from '#generated/settings.ts';
import { schedule, transform } from '#generated/flow-helpers.ts';
import { codeSystem } from '#features/code/be/system.ts';
import { terminalSystem } from '#features/code/be/features/terminal.ts';
import {
  createGitHubRuntime,
  destroyGitHubRuntime,
  gitHubOf,
  MAX_PARENT_CACHE_ENTRIES,
} from '#features/code/be/features/github.ts';
import { createGitHubSignIn } from '#features/code/be/services/github.ts';
import type { AppGitRepository } from '#features/code/be/services/app-git-repository.ts';
import { threadsSystem } from '#features/threads/be/system.ts';
import { brainSystem } from '#features/brain/be/system.ts';
import { MAX_ARM_DELAY_MS } from '#features/brain/be/services/scheduler.ts';
import {
  endAllTurns as endAllClaudeTurns,
  getHandle as getClaudeHandle,
  storeHandle as storeClaudeHandle,
} from '#features/code/be/services/claude-code/handle-store.ts';
import {
  forgetAllTurns as forgetAllCodexTurns,
  getHandle as getCodexHandle,
  storeHandle as storeCodexHandle,
} from '#features/code/be/services/codex/handle-store.ts';
import type { TerminalInfo } from '#features/code/be/types.ts';
import { recordingBroker } from './code/be/_support/recording-broker.ts';
import { answered } from './code/be/_support/answered.ts';
import { startGitHubApiStandIn } from './code/be/_support/github-api-stand-in.ts';

function assertPlainJson(value: unknown, path = 'root'): void {
  if (
    value === null ||
    value === undefined ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return;
  }
  if (typeof value === 'function' || typeof value === 'symbol') {
    throw new Error(`Non-plain value (${typeof value}) at ${path}`);
  }
  if (value instanceof Map || value instanceof Set || value instanceof Date || value instanceof RegExp) {
    throw new Error(`Disallowed collection/class (${value.constructor.name}) at ${path}`);
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertPlainJson(item, `${path}[${index}]`));
    return;
  }
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new Error(`Class instance (${proto?.constructor?.name ?? 'unknown'}) at ${path}`);
    }
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      assertPlainJson(nested, `${path}.${key}`);
    }
  }
}

function createStandaloneSystem(options: { clock?: ReturnType<typeof manualClock> } = {}) {
  const downEvents: Array<{ to: string; event: Record<string, unknown> }> = [];
  const sys = system({
    side: 'backend',
    ...(options.clock ? { clock: options.clock } : {}),
  });
  sys.attach({
    tell: (to, event) => {
      downEvents.push({ to, event: event as Record<string, unknown> });
    },
    ask: (_to, _name, _args, _progress, done) => {
      done({ ok: false, failure: { kind: 'unavailable', message: 'unused' } });
      return () => {};
    },
    follow: (_f, _v, _a, _u, failed) => {
      failed({ kind: 'unavailable', message: 'unused' });
      return { stop: () => {} };
    },
  });
  return { sys, downEvents };
}

afterEach(() => {
  vi.restoreAllMocks();
  endAllClaudeTurns();
  forgetAllCodexTurns();
  resetTestData();
});

describe('PR 10 singleton isolation: terminal', () => {
  it('isolates state, bellCount, and rewinds across restart without killing live broker sessions', async () => {
    mockService('filesystem', { writeFile: async () => {}, remove: async () => {} });
    const broker = recordingBroker({ pidBase: 6100 });

    // App #1 creates a terminal, rings bell, and opens a rewind
    const app1 = await startApp({ systems: ['code'] });
    await app1.connect();
    const term1 = answered<TerminalInfo>(
      await app1.ask('code', { type: 'terminal.CREATE_TERMINAL', title: 'first' }, { client: 'c-1' }),
    );
    broker.happens(term1.session!, { kind: 'bell' });
    await app1.settle();
    const bells1 = app1
      .emitted('code')
      .filter((e) => e.type === 'terminal.BELL')
      .map((e) => (e as unknown as { data: { bellId: string } }).data.bellId);
    expect(bells1).toEqual([`${term1.id}#1`]);

    answered(await app1.ask('code', { type: 'terminal.REWIND', terminalId: term1.id, cols: 80, rows: 24 }, { client: 'c-1' }));
    expect(broker.rewound[0]!.closed).toBe(false);

    // Stopping App #1 closes view-only rewinds, but NEVER terminates live PTY broker sessions
    await app1.stop();
    expect(broker.rewound[0]!.closed).toBe(true);
    expect(broker.terminated).toEqual([]);

    // App #2 with restoreTerminals: false starts completely clean (zero leaked terminals, bellCount reset)
    featureSettings.forFeature('code').set({ path: ['restoreTerminals'], value: false });
    const app2 = await startApp({ systems: ['code'] });
    await app2.connect();
    const listed2 = answered<TerminalInfo[]>(await app2.ask('code', { type: 'terminal.REFRESH_LIST' }, { client: 'c-2' }));
    expect(listed2).toEqual([]);

    const term2 = answered<TerminalInfo>(
      await app2.ask('code', { type: 'terminal.CREATE_TERMINAL', title: 'second' }, { client: 'c-2' }),
    );
    broker.happens(term2.session!, { kind: 'bell' });
    await app2.settle();
    const bells2 = app2
      .emitted('code')
      .filter((e) => e.type === 'terminal.BELL')
      .map((e) => (e as unknown as { data: { bellId: string } }).data.bellId);
    expect(bells2).toEqual([`${term2.id}#1`]);
    await app2.stop();
  });

  it('isolates two concurrent terminalSystem instances and preserves plain-JSON snapshots', async () => {
    mockService('filesystem', { writeFile: async () => {}, remove: async () => {} });
    const broker = recordingBroker({ pidBase: 6200 });
    featureSettings.forFeature('code').set({ path: ['restoreTerminals'], value: false });

    const a = createStandaloneSystem();
    const b = createStandaloneSystem();
    const handleA = a.sys.start('default-setup/terminal', terminalSystem, { baseDirectory: '/tmp' });
    const handleB = b.sys.start('default-setup/terminal', terminalSystem, { baseDirectory: '/tmp' });
    try {
      const createdA = await a.sys.ask(handleA, 'terminal.CREATE_TERMINAL', { title: 'A' });
      const createdB = await b.sys.ask(handleB, 'terminal.CREATE_TERMINAL', { title: 'B' });
      expect(createdA.ok && createdB.ok).toBe(true);
      if (!createdA.ok || !createdB.ok) throw new Error('expected ok');

      // Populate fits, statuses, bells, and a rewind on instance A
      await a.sys.ask(handleA, 'terminal.RESIZE_TERMINAL', { terminalId: createdA.value.id, cols: 110, rows: 35 });
      await a.sys.ask(handleA, 'terminal.RENAME_TERMINAL', { terminalId: createdA.value.id, customTitle: 'A-custom' });
      broker.happens(createdA.value.session!, { kind: 'bell' });
      broker.happens(createdA.value.session!, {
        kind: 'programStatus',
        statuses: [
          {
            id: 's1',
            kind: null,
            app: 'codex',
            state: 'working',
            title: 'work',
            message: 'go',
            progress: null,
            sinceMs: 1,
            changed: 1,
            confirmed: 'matched',
          },
        ],
      });

      const listA = await a.sys.ask(handleA, 'terminal.REFRESH_LIST', {});
      const listB = await b.sys.ask(handleB, 'terminal.REFRESH_LIST', {});
      expect(listA.ok && listA.value.map((t) => t.id)).toEqual([createdA.value.id]);
      expect(listB.ok && listB.value.map((t) => t.id)).toEqual([createdB.value.id]);

      // Snapshot of populated instance A is 100% plain JSON
      const snapA = a.sys.read(handleA)!;
      assertPlainJson(snapA.data, 'terminalA.data');
      expect(() => JSON.stringify(snapA.data)).not.toThrow();
      expect(snapA.data.bellCount).toBe(1);
      expect(b.sys.read(handleB)!.data.bellCount).toBe(0);

      // Stopping instance A leaves instance B's terminal untouched
      a.sys.stop();
      const listBAfter = await b.sys.ask(handleB, 'terminal.REFRESH_LIST', {});
      expect(listBAfter.ok && listBAfter.value.map((t) => t.id)).toEqual([createdB.value.id]);
    } finally {
      a.sys.stop();
      b.sys.stop();
    }
  });
});

describe('PR 10 singleton isolation: GitHub runtime & bounded parent LRU', () => {
  it('isolates cached sign-in and fork-parent lookups across restarts and concurrent codeSystem instances without leaking token into snapshot data', async () => {
    let parentOwner = 'upstream-one';
    let parentQueries = 0;
    const standIn = await startGitHubApiStandIn({
      graphql: [
        [
          'parent',
          () => {
            parentQueries++;
            return {
              body: {
                data: {
                  repository: {
                    isFork: true,
                    parent: { name: 'repo', owner: { login: parentOwner } },
                  },
                },
              },
            };
          },
        ],
      ],
    });
    try {
      const secretToken = 'gho_super_secret_token_never_in_snapshot';
      mockService('github', createGitHubSignIn({ endpoints: standIn.endpoints, clientId: 'client-1' }));
      services.secrets.own.set(
        'github',
        JSON.stringify({ token: secretToken, scopes: ['repo'], account: { login: 'octocat' } }),
      );

      const fakeForkRepo = {
        readRemote: async () => ({ name: 'origin', url: `${standIn.endpoints.web}/someone/repo.git` }),
        readRemotes: async () => [
          { name: 'origin', url: `${standIn.endpoints.web}/someone/repo.git` },
          { name: 'upstream', url: `${standIn.endpoints.web}/upstream-one/repo.git` },
        ],
      } as unknown as AppGitRepository;

      // Two concurrent codeSystem instances get distinct githubRuntime ids
      const sysA = createStandaloneSystem();
      const sysB = createStandaloneSystem();
      const handleA = sysA.sys.start('default-setup/code', codeSystem);
      const handleB = sysB.sys.start('default-setup/code', codeSystem);
      try {
        const snapA = sysA.sys.read(handleA)!;
        const snapB = sysB.sys.read(handleB)!;
        expect(snapA.at).toBe('ready');
        expect(snapB.at).toBe('ready');
        if (snapA.at !== 'ready' || snapB.at !== 'ready') throw new Error('expected ready');
        const runtimeA = snapA.data.githubRuntime;
        const runtimeB = snapB.data.githubRuntime;
        expect(runtimeA).toBeTruthy();
        expect(runtimeB).toBeTruthy();
        expect(runtimeA).not.toBe(runtimeB);

        // Neither codeSystem nor githubSystem snapshot contains the OAuth token
        const githubSnapA = sysA.sys.read(sysA.sys.child(handleA, 'github'))!;
        assertPlainJson(githubSnapA.data, 'githubA.data');
        expect(JSON.stringify(githubSnapA.data)).not.toContain(secretToken);
        expect(JSON.stringify(snapA.data)).not.toContain(secretToken);

        // Resolve fork in A (caches 'upstream-one') and in B (independent cache)
        const firstA = await gitHubOf(fakeForkRepo, runtimeA);
        expect(firstA.github.repo.owner).toBe('upstream-one');
        expect(parentQueries).toBe(1);
        // Second lookup in A hits A's cache
        expect((await gitHubOf(fakeForkRepo, runtimeA)).github.repo.owner).toBe('upstream-one');
        expect(parentQueries).toBe(1);

        // Lookup in B misses A's cache and queries independently
        const firstB = await gitHubOf(fakeForkRepo, runtimeB);
        expect(firstB.github.repo.owner).toBe('upstream-one');
        expect(parentQueries).toBe(2);

        // Change upstream answer; sign out in A clears A's cache without clearing B's cached sign-in/parents
        parentOwner = 'upstream-two';
        sysA.sys.send(handleA, { type: 'github.SIGN_OUT' });
        // Instance B STILL resolves from its own cached sign-in & parent cache
        expect((await gitHubOf(fakeForkRepo, runtimeB)).github.repo.owner).toBe('upstream-one');
        expect(parentQueries).toBe(2);

        // Stopping B and starting a fresh runtime re-queries and sees the updated parent ('upstream-two')
        sysB.sys.stop();
        services.secrets.own.set(
          'github',
          JSON.stringify({ token: secretToken, scopes: ['repo'], account: { login: 'octocat' } }),
        );
        const sysC = createStandaloneSystem();
        const handleC = sysC.sys.start('default-setup/code', codeSystem);
        try {
          const snapC = sysC.sys.read(handleC)!;
          if (snapC.at !== 'ready') throw new Error('expected ready');
          const runtimeC = snapC.data.githubRuntime;
          expect((await gitHubOf(fakeForkRepo, runtimeC)).github.repo.owner).toBe('upstream-two');
          expect(parentQueries).toBe(3);
        } finally {
          sysC.sys.stop();
        }
      } finally {
        sysA.sys.stop();
        sysB.sys.stop();
      }
    } finally {
      await standIn.close();
    }
  });

  it('evicts the least-recently-used fork parent entry once MAX_PARENT_CACHE_ENTRIES is exceeded', async () => {
    let queries = 0;
    const standIn = await startGitHubApiStandIn({
      graphql: [
        [
          'parent',
          () => {
            queries++;
            return { body: { data: { repository: { parent: null } } } };
          },
        ],
      ],
    });
    const runtimeId = createGitHubRuntime();
    try {
      mockService('github', createGitHubSignIn({ endpoints: standIn.endpoints, clientId: 'client-1' }));
      services.secrets.own.set(
        'github',
        JSON.stringify({ token: 'gho_lru', scopes: ['repo'], account: { login: 'octocat' } }),
      );

      const repoNamed = (name: string) =>
        ({
          readRemote: async () => ({ name: 'origin', url: `${standIn.endpoints.web}/octo/${name}.git` }),
          readRemotes: async () => [{ name: 'origin', url: `${standIn.endpoints.web}/octo/${name}.git` }],
        }) as unknown as AppGitRepository;

      // Fill cache to capacity (0 .. MAX-1)
      for (let i = 0; i < MAX_PARENT_CACHE_ENTRIES; i++) {
        await gitHubOf(repoNamed(`repo-${i}`), runtimeId);
      }
      expect(queries).toBe(MAX_PARENT_CACHE_ENTRIES);

      // Refresh repo-0 so repo-1 becomes the oldest entry
      await gitHubOf(repoNamed('repo-0'), runtimeId);
      expect(queries).toBe(MAX_PARENT_CACHE_ENTRIES);

      // Insert one more entry -> evicts repo-1, keeps repo-0
      await gitHubOf(repoNamed('repo-overflow'), runtimeId);
      expect(queries).toBe(MAX_PARENT_CACHE_ENTRIES + 1);

      // repo-0 is still cached
      await gitHubOf(repoNamed('repo-0'), runtimeId);
      expect(queries).toBe(MAX_PARENT_CACHE_ENTRIES + 1);

      // repo-1 was evicted -> must re-query
      await gitHubOf(repoNamed('repo-1'), runtimeId);
      expect(queries).toBe(MAX_PARENT_CACHE_ENTRIES + 2);
    } finally {
      destroyGitHubRuntime(runtimeId);
      await standIn.close();
    }
  });
});

describe('PR 10 singleton isolation: threads explicit handle teardown', () => {
  it('synchronously kills active Claude and aborts active Codex handles before DB mutations on DELETE/REVERT/SUMMARIZE without duplicate invocations across restarts', async () => {
    const order: string[] = [];
    const origDelete = repository.threadCommands.delete.bind(repository.threadCommands);
    const origSoftDelete = repository.chatCommands.softDeleteMessagesAfter.bind(repository.chatCommands);

    vi.spyOn(repository.threadCommands, 'delete').mockImplementation((id) => {
      order.push(`db:delete:${id}`);
      return origDelete(id);
    });
    vi.spyOn(repository.chatCommands, 'softDeleteMessagesAfter').mockImplementation((args) => {
      order.push(`db:softDelete:${args.threadId}`);
      return origSoftDelete(args);
    });

    // Cycle threadsSystem start/stop twice to prove no duplicate teardown callbacks accumulate
    const warm1 = createStandaloneSystem();
    warm1.sys.start('default-setup/threads', threadsSystem);
    warm1.sys.stop();

    const warm2 = createStandaloneSystem();
    warm2.sys.start('default-setup/threads', threadsSystem);
    warm2.sys.stop();

    const live = createStandaloneSystem();
    const handle = live.sys.start('default-setup/threads', threadsSystem);
    try {
      // 1. DELETE_THREAD
      const { id: tDelete } = repository.threadCommands.create({ topic: 'delete-me', instructions: '', tags: [], linkedThreads: [] });
      const killDelete = vi.fn(() => { order.push(`claude:kill:${tDelete}`); });
      const abortDelete = vi.fn(async () => { order.push(`codex:abort:${tDelete}`); });
      storeClaudeHandle(tDelete, { kill: killDelete } as never);
      storeCodexHandle(tDelete, { codexThreadId: 'cx-1', turnId: 'turn-1', abort: abortDelete } as never);

      const delOutcome = await live.sys.ask(handle, 'DELETE_THREAD', { threadId: tDelete });
      expect(delOutcome.ok).toBe(true);
      expect(killDelete).toHaveBeenCalledTimes(1);
      expect(abortDelete).toHaveBeenCalledTimes(1);
      expect(getClaudeHandle(tDelete)).toBeUndefined();
      expect(getCodexHandle(tDelete)).toBeUndefined();
      expect(order).toEqual([`claude:kill:${tDelete}`, `codex:abort:${tDelete}`, `db:delete:${tDelete}`]);

      // 2. REVERT_THREAD
      order.length = 0;
      const { id: tRevert } = repository.threadCommands.create({ topic: 'revert-me', instructions: '', tags: [], linkedThreads: [] });
      const { id: msgRevert } = repository.chatCommands.addMessage({
        threadId: tRevert,
        sender: 'user',
        text: 'hello',
      });
      const killRevert = vi.fn(() => { order.push(`claude:kill:${tRevert}`); });
      const abortRevert = vi.fn(async () => { order.push(`codex:abort:${tRevert}`); });
      storeClaudeHandle(tRevert, { kill: killRevert } as never);
      storeCodexHandle(tRevert, { codexThreadId: 'cx-2', turnId: 'turn-2', abort: abortRevert } as never);

      live.sys.send(handle, { type: 'REVERT_THREAD', threadId: tRevert, messageId: msgRevert });
      expect(killRevert).toHaveBeenCalledTimes(1);
      expect(abortRevert).toHaveBeenCalledTimes(1);
      expect(order).toEqual([`claude:kill:${tRevert}`, `codex:abort:${tRevert}`, `db:softDelete:${tRevert}`]);

      // 3. SUMMARIZE_THREAD
      order.length = 0;
      const { id: tSummarize } = repository.threadCommands.create({ topic: 'summarize-me', instructions: '', tags: [], linkedThreads: [] });
      const { id: msgSummarize } = repository.chatCommands.addMessage({
        threadId: tSummarize,
        sender: 'user',
        text: 'world',
      });
      const killSummarize = vi.fn(() => { order.push(`claude:kill:${tSummarize}`); });
      const abortSummarize = vi.fn(async () => { order.push(`codex:abort:${tSummarize}`); });
      storeClaudeHandle(tSummarize, { kill: killSummarize } as never);
      storeCodexHandle(tSummarize, { codexThreadId: 'cx-3', turnId: 'turn-3', abort: abortSummarize } as never);

      live.sys.send(handle, { type: 'SUMMARIZE_THREAD', threadId: tSummarize, messageId: msgSummarize });
      expect(killSummarize).toHaveBeenCalledTimes(1);
      expect(abortSummarize).toHaveBeenCalledTimes(1);
      expect(order).toEqual([`claude:kill:${tSummarize}`, `codex:abort:${tSummarize}`, `db:softDelete:${tSummarize}`]);
    } finally {
      live.sys.stop();
    }
  });
});

describe('PR 10 singleton isolation: brain schedule arms', () => {
  const noopStep = transform('return true', { label: 'tick' });

  it('isolates two concurrent brainSystem instances, prevents same-ms double-fire, and keeps flowState snapshot plain JSON', async () => {
    importFlows({
      'Every Second': { root: true, tracks: [schedule('* * * * * *', [[noopStep]])] },
    });

    const t0 = new Date(2026, 0, 5, 9, 0, 0, 0).getTime();
    const clockA = manualClock(t0);
    const clockB = manualClock(t0);
    const a = createStandaloneSystem({ clock: clockA });
    const b = createStandaloneSystem({ clock: clockB });

    const handleA = a.sys.start('default-setup/brain', brainSystem);
    const handleB = b.sys.start('default-setup/brain', brainSystem);
    try {
      const brainSnapA = a.sys.read(handleA)!;
      const brainSnapB = b.sys.read(handleB)!;
      if (!within(brainSnapA, 'running') || !within(brainSnapB, 'running')) throw new Error('expected running');
      const flowIdA = Object.keys(brainSnapA.data.flows)[0]!;
      const flowIdB = Object.keys(brainSnapB.data.flows)[0]!;
      const flowHandleA = a.sys.child(handleA, 'flow', flowIdA);
      const flowHandleB = b.sys.child(handleB, 'flow', flowIdB);

      // Schedule trigger runtime loads lazily; wait until both flow states have armed their schedule
      await vi.waitFor(() => {
        const snapA = a.sys.read(flowHandleA);
        const snapB = b.sys.read(flowHandleB);
        expect(snapA?.at === 'active' ? Object.keys(snapA.data.schedules) : []).toHaveLength(1);
        expect(snapB?.at === 'active' ? Object.keys(snapB.data.schedules) : []).toHaveLength(1);
      });

      // Inspect armed flowState snapshot for plain-JSON purity
      const flowSnapA = a.sys.read(flowHandleA)!;
      if (flowSnapA.at !== 'active') throw new Error('expected active');
      assertPlainJson(flowSnapA.data, 'flowA.data');
      expect(() => JSON.stringify(flowSnapA.data)).not.toThrow();

      const ticksOf = (list: typeof a.downEvents) =>
        list.filter(
          (item) =>
            item.event.type === 'RUN_NODE_SPAWNED' &&
            (item.event.runNode as { label?: string } | undefined)?.label === 'tick',
        );

      // Advance 1s on both: each fires exactly ONCE (no same-ms double-fire)
      clockA.advance(1_000);
      clockB.advance(1_000);
      expect(ticksOf(a.downEvents)).toHaveLength(1);
      expect(ticksOf(b.downEvents)).toHaveLength(1);

      // Advance another 1s: each fires exactly ONCE more
      clockA.advance(1_000);
      clockB.advance(1_000);
      expect(ticksOf(a.downEvents)).toHaveLength(2);
      expect(ticksOf(b.downEvents)).toHaveLength(2);

      // Stop instance A: A's schedules disarm completely, while B keeps ticking independently
      a.sys.stop();
      clockA.advance(5_000);
      expect(ticksOf(a.downEvents)).toHaveLength(2);

      clockB.advance(2_000);
      expect(ticksOf(b.downEvents)).toHaveLength(4);
    } finally {
      a.sys.stop();
      b.sys.stop();
    }
  });

  it('chunks waits exceeding MAX_ARM_DELAY_MS (>24.8 days) without firing early', async () => {
    // Yearly cron on March 1 at 00:00:00; start at January 1 00:00:00 (59 days ahead > 24.8-day 32-bit cap)
    importFlows({
      Yearly: { root: true, tracks: [schedule('0 0 1 3 *', [[noopStep]])] },
    });

    const start = new Date(2026, 0, 1, 0, 0, 0, 0).getTime();
    const target = new Date(2026, 2, 1, 0, 0, 0, 0).getTime();
    const totalWait = target - start;
    expect(totalWait).toBeGreaterThan(MAX_ARM_DELAY_MS * 2);

    const clock = manualClock(start);
    const runner = createStandaloneSystem({ clock });
    const handle = runner.sys.start('default-setup/brain', brainSystem);
    try {
      const brainSnap = runner.sys.read(handle)!;
      if (!within(brainSnap, 'running')) throw new Error('expected running');
      const flowId = Object.keys(brainSnap.data.flows)[0]!;
      const flowHandle = runner.sys.child(handle, 'flow', flowId);
      await vi.waitFor(() => {
        const snap = runner.sys.read(flowHandle);
        expect(snap?.at === 'active' ? Object.keys(snap.data.schedules) : []).toHaveLength(1);
      });

      const ticks = () =>
        runner.downEvents.filter(
          (item) =>
            item.event.type === 'RUN_NODE_SPAWNED' &&
            (item.event.runNode as { label?: string } | undefined)?.label === 'tick',
        );

      // First chunk (MAX_ARM_DELAY_MS): must re-arm, NOT fire early
      clock.advance(MAX_ARM_DELAY_MS);
      expect(ticks()).toEqual([]);

      // Second chunk (another MAX_ARM_DELAY_MS): still before March 1, must NOT fire early
      clock.advance(MAX_ARM_DELAY_MS);
      expect(ticks()).toEqual([]);

      // Remaining milliseconds to exact March 1 00:00:00: fires exactly once
      const remaining = target - clock.now();
      expect(remaining).toBeGreaterThan(0);
      clock.advance(remaining - 1);
      expect(ticks()).toEqual([]);

      clock.advance(1);
      expect(ticks()).toHaveLength(1);
    } finally {
      runner.sys.stop();
    }
  });

  it('invokes async TriggerFacet.register disposers on normal exit and immediately when resolving after exit', async () => {
    importFlows({
      AsyncTrigger: { root: true, tracks: [schedule('0 * * * *', [[noopStep]])] },
    });

    const realScheduleTrigger = stepRegistry.getTrigger('schedule')!;
    expect(realScheduleTrigger).toBeDefined();

    // Case 1: async register resolves while active -> disposer runs on flow exit
    const normalDisposer = vi.fn();
    let resolveNormal!: (fn: () => void) => void;
    const spy1 = vi.spyOn(stepRegistry, 'getTrigger').mockImplementation((type) => {
      if (type !== 'schedule') return realScheduleTrigger;
      return {
        ...realScheduleTrigger,
        register: () =>
          new Promise<() => void>((resolve) => {
            resolveNormal = resolve;
          }),
      };
    });
    const r1 = createStandaloneSystem();
    try {
      r1.sys.start('default-setup/brain', brainSystem);
      resolveNormal(normalDisposer);
      await Promise.resolve();
      await Promise.resolve();
      expect(normalDisposer).not.toHaveBeenCalled();
      r1.sys.stop();
      expect(normalDisposer).toHaveBeenCalledTimes(1);
    } finally {
      spy1.mockRestore();
      r1.sys.stop();
    }

    // Case 2: flow exits BEFORE async register resolves -> disposer runs immediately on resolution
    const lateDisposer = vi.fn();
    let resolveLate!: (fn: () => void) => void;
    const spy2 = vi.spyOn(stepRegistry, 'getTrigger').mockImplementation((type) => {
      if (type !== 'schedule') return realScheduleTrigger;
      return {
        ...realScheduleTrigger,
        register: () =>
          new Promise<() => void>((resolve) => {
            resolveLate = resolve;
          }),
      };
    });
    const r2 = createStandaloneSystem();
    try {
      r2.sys.start('default-setup/brain', brainSystem);
      r2.sys.stop();
      expect(lateDisposer).not.toHaveBeenCalled();
      resolveLate(lateDisposer);
      await vi.waitFor(() => {
        expect(lateDisposer).toHaveBeenCalledTimes(1);
      });
    } finally {
      spy2.mockRestore();
      r2.sys.stop();
    }
  });
});
