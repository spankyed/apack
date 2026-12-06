import { afterEach, describe, expect, it, vi } from 'vitest';
import { system } from '@apackdev/state';
import { resetTestData } from '@apackdev/testing/harness';
import { terminalSystem } from '#features/code/be/features/terminal.ts';
import { commitSystem } from '#features/code/be/features/commit.ts';
import { registerRepository, unregisterRepository, type AppGitRepository } from '#features/code/be/services/app-git-repository.ts';
import { repository } from '#generated/repository.ts';
import { featureSettings } from '#generated/settings.ts';
import { recordingBroker } from './_support/recording-broker.ts';

function startInstrumentedSystem<S>(ref: string, def: S, given?: Record<string, unknown>) {
  let txDepth = 0;
  const broadcasts: Array<{ to: string; event: Record<string, unknown> }> = [];
  const defects: unknown[] = [];
  const sys = system({
    side: 'backend',
    clock: {
      now: () => Date.now(),
      after: (ms, fn) => {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
      },
    },
    transact: (fn) => {
      txDepth += 1;
      try {
        return fn();
      } finally {
        txDepth -= 1;
      }
    },
    onDefect: (message) => { defects.push(message); },
  });
  sys.attach({
    tell: (to, event) => { broadcasts.push({ to, event: event as Record<string, unknown> }); },
    ask: (_to, _name, _args, _progress, done) => {
      done({ ok: false, failure: { kind: 'unavailable', message: 'unused' } });
      return () => {};
    },
    follow: (_feature, _view, _args, _updated, failed) => {
      failed({ kind: 'unavailable', message: 'unused' });
      return { stop: () => {} };
    },
  });
  const start = sys.start as (r: string, d: unknown, g?: Record<string, unknown>) => ReturnType<typeof sys.start>;
  const handle = given ? start(ref, def, given) : start(ref, def);
  return {
    sys,
    handle,
    broadcasts,
    defects,
    inTransaction: () => txDepth > 0,
    ask: <K extends string>(name: K, args: Record<string, unknown>) =>
      sys.ask(handle, name as never, args as never) as Promise<
        | { readonly ok: true; readonly value: unknown }
        | { readonly ok: false; readonly failure: { readonly kind: string; readonly message: string } }
      >,
    askCancellable: <K extends string>(name: K, args: Record<string, unknown>) => {
      let resolve!: (outcome: unknown) => void;
      const promise = new Promise<unknown>((r) => { resolve = r; });
      const cancel = sys.port.ask(ref, name, args, () => {}, (outcome) => resolve(outcome));
      return { promise, cancel };
    },
    stop: () => sys.stop(),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  resetTestData();
});

describe('code/be Category A step transactions & disconnect-safe commits', () => {
  it('runs terminal CREATE, concurrent RESTART (once), broker cwdChanged, and CLOSE strictly inside transact even when asker disconnects', async () => {
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((resolve) => { releaseCreate = resolve; });
    let enteredCreate!: () => void;
    const createEntered = new Promise<void>((resolve) => { enteredCreate = resolve; });
    let gateNextOpen = false;
    const broker = recordingBroker({
      pidBase: 5100,
      beforeOpen: async () => {
        if (!gateNextOpen) return;
        gateNextOpen = false;
        enteredCreate();
        await createGate;
      },
    });
    featureSettings.forFeature('code').set({ path: ['restoreTerminals'], value: false });

    const term = startInstrumentedSystem('default-setup/code/terminal', terminalSystem, { baseDirectory: process.cwd() });
    try {
      const dbWritesInTx: Array<{ op: string; inTx: boolean }> = [];
      const origCreate = repository.terminalCommands.create.bind(repository.terminalCommands);
      const origRecordSession = repository.terminalCommands.recordSession.bind(repository.terminalCommands);
      const origUpdateCwd = repository.terminalCommands.updateCwd.bind(repository.terminalCommands);
      const origMarkClosed = repository.terminalCommands.markClosed.bind(repository.terminalCommands);

      vi.spyOn(repository.terminalCommands, 'create').mockImplementation((...args) => {
        dbWritesInTx.push({ op: 'create', inTx: term.inTransaction() });
        return origCreate(...args);
      });
      vi.spyOn(repository.terminalCommands, 'recordSession').mockImplementation((...args) => {
        dbWritesInTx.push({ op: 'recordSession', inTx: term.inTransaction() });
        return origRecordSession(...args);
      });
      vi.spyOn(repository.terminalCommands, 'updateCwd').mockImplementation((...args) => {
        dbWritesInTx.push({ op: 'updateCwd', inTx: term.inTransaction() });
        return origUpdateCwd(...args);
      });
      vi.spyOn(repository.terminalCommands, 'markClosed').mockImplementation((...args) => {
        dbWritesInTx.push({ op: 'markClosed', inTx: term.inTransaction() });
        return origMarkClosed(...args);
      });

      // Wait for initial restore to open before issuing CREATE_TERMINAL
      expect((await term.ask('terminal.REFRESH_LIST', {})).ok).toBe(true);

      // 1. CREATE_TERMINAL still commits & broadcasts even if caller disconnects mid-spawn
      gateNextOpen = true;
      const { cancel } = term.askCancellable('terminal.CREATE_TERMINAL', { title: 'one' });
      await createEntered;
      // Caller disconnects after PTY creation has already started
      cancel();
      releaseCreate();
      await vi.waitFor(() => {
        expect(Object.keys((term.sys.read(term.handle)!.data as { terminals: Record<string, unknown> }).terminals)).toHaveLength(1);
      });
      const terminalId = Object.keys((term.sys.read(term.handle)!.data as { terminals: Record<string, unknown> }).terminals)[0]!;
      expect(repository.terminalQueries.byId(terminalId as never)).toBeDefined();
      expect(term.broadcasts.filter((b) => b.event.type === 'terminal.CREATED')).toHaveLength(1);

      // 2. Concurrent RESTART_TERMINAL writes recordSession ONCE and broadcasts terminal.RESTARTED ONCE
      term.broadcasts.length = 0;
      const [r1, r2] = await Promise.all([
        term.ask('terminal.RESTART_TERMINAL', { terminalId }),
        term.ask('terminal.RESTART_TERMINAL', { terminalId }),
      ]);
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(dbWritesInTx.filter((w) => w.op === 'recordSession')).toHaveLength(1);
      expect(term.broadcasts.filter((b) => b.event.type === 'terminal.RESTARTED')).toHaveLength(1);

      // 3. Broker push cwdChanged writes updateCwd inside transact
      const latestSession = broker.opened.at(-1)!;
      broker.happens(latestSession.id, { kind: 'cwdChanged', cwd: '/tmp' });
      await vi.waitFor(() => expect(dbWritesInTx.some((w) => w.op === 'updateCwd')).toBe(true));

      // 4. Broker clean exit writes markClosed inside transact
      broker.endShell(latestSession.id, 0);
      await vi.waitFor(() => expect(dbWritesInTx.some((w) => w.op === 'markClosed')).toBe(true));
      expect(repository.terminalQueries.byId(terminalId as never)).toBeUndefined();

      // Every single DB write happened inside a step transaction
      expect(dbWritesInTx.length).toBeGreaterThanOrEqual(4);
      expect(dbWritesInTx.every((w) => w.inTx)).toBe(true);
      expect(term.defects).toEqual([]);

      // 5. DB write failure inside PERSIST_TERMINAL propagates to CREATE_TERMINAL and suppresses terminal.CREATED
      term.broadcasts.length = 0;
      vi.spyOn(repository.terminalCommands, 'create').mockImplementationOnce(() => {
        throw new Error('simulated terminal DB failure');
      });
      const failedCreate = await term.ask('terminal.CREATE_TERMINAL', { title: 'broken' });
      expect(failedCreate).toMatchObject({ ok: false, failure: { message: expect.stringContaining('simulated terminal DB failure') } });
      expect(term.broadcasts.filter((b) => b.event.type === 'terminal.CREATED')).toEqual([]);
    } finally {
      term.stop();
    }
  });

  it('commits commit.TRUST_REPOSITORY inside transact even if the asking client disconnects after readTrust', async () => {
    const repoPath = '/tmp/pr5-trusted-repo';
    let releaseReadTrust!: () => void;
    const readTrustGate = new Promise<void>((resolve) => { releaseReadTrust = resolve; });
    const fakeRepo = {
      readTrust: async () => {
        await readTrustGate;
        return { repository: repoPath, trusted: false, asks: [] };
      },
      fetchIfDue: async () => false,
      whenFetchDue: () => null,
      checkStatus: async () => ({ changed: { workingTree: false, history: false, refs: false } }),
    };

    const repoHandle = registerRepository(fakeRepo as unknown as AppGitRepository);
    const commit = startInstrumentedSystem('default-setup/code/commit', commitSystem, {
      baseDirectory: repoPath,
      gitRepository: repoHandle,
      githubRuntime: null,
    });
    try {
      const trustWritesInTx: boolean[] = [];
      const origSet = featureSettings.forFeature('code').set.bind(featureSettings.forFeature('code'));
      vi.spyOn(featureSettings, 'forFeature').mockReturnValue({
        ...featureSettings.forFeature('code'),
        set: (input: Parameters<typeof origSet>[0]) => {
          trustWritesInTx.push(commit.inTransaction());
          return origSet(input);
        },
      } as never);

      const { cancel } = commit.askCancellable('commit.TRUST_REPOSITORY', { repository: repoPath });
      cancel();
      releaseReadTrust();

      await vi.waitFor(() => expect(trustWritesInTx).toEqual([true]));
      expect(featureSettings.forFeature('code').get().trustedRepositories).toContain(repoPath);
      expect(commit.defects).toEqual([]);
    } finally {
      commit.stop();
      unregisterRepository(repoHandle);
    }
  });

  it('refuses terminal limit/invalid target/keep with typed refusals and rolls back COMMIT_CREATED without defects', async () => {
    const broker = recordingBroker({ pidBase: 5400 });
    featureSettings.forFeature('code').set({ path: ['restoreTerminals'], value: false });
    featureSettings.forFeature('code').set({ path: ['maxTerminals'], value: 1 });
    const term = startInstrumentedSystem('default-setup/code/terminal', terminalSystem, { baseDirectory: '/tmp' });
    try {
      const badTarget = await term.ask('terminal.CREATE_TERMINAL', { target: 'missing-target' });
      expect(badTarget).toMatchObject({ ok: false, failure: { kind: 'invalid' } });

      // DB failure inside COMMIT_CREATED must roll back without tripping a kernel defect or broadcasting CREATED
      const createSpy = vi.spyOn(repository.terminalCommands, 'create').mockImplementationOnce(() => {
        throw new Error('terminal DB write failed');
      });
      const failedCreate = await term.ask('terminal.CREATE_TERMINAL', { cwd: '/tmp' });
      expect(failedCreate).toMatchObject({ ok: false, failure: { kind: 'failed', message: 'terminal DB write failed' } });
      expect(term.broadcasts.some((b) => b.event.type === 'terminal.CREATED')).toBe(false);
      expect(term.defects).toEqual([]);
      createSpy.mockRestore();

      const first = await term.ask('terminal.CREATE_TERMINAL', { cwd: '/tmp' });
      expect(first.ok).toBe(true);
      const terminalId = (first as { ok: true; value: { id: string } }).value.id;

      const overLimit = await term.ask('terminal.CREATE_TERMINAL', { cwd: '/tmp' });
      expect(overLimit).toMatchObject({ ok: false, failure: { kind: 'limit-reached' } });

      const keepDenied = await term.ask('terminal.KEEP_TERMINAL', { terminalId, kept: true });
      expect(keepDenied).toMatchObject({ ok: false, failure: { kind: 'invalid' } });

      expect(term.defects).toEqual([]);
      expect(broker.opened.length).toBeGreaterThanOrEqual(2);
    } finally {
      term.stop();
    }
  });
});
