// Verifies PR 9 plain-data purity across refactored backend and frontend `@apackdev/state` machines
// (including every child and grandchild of `codeSystem`), plus `pullRequestSystem` post-write fetch
// cancellation when stopped or when the active repository switches mid-ask/mid-fetch.
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { state, system, type System } from '@apackdev/state';
import { manualClock } from '@apackdev/state/testing';
import { execFileWhileWorking } from '@apackdev/sdk/progress';
import { mockService, resetTestData } from '@apackdev/testing/harness';
import { services } from '#generated/services.ts';
import browserState from '#features/browser/fe/state.ts';
import flowsState from '#features/flows/fe/state.ts';
import { explorerState } from '#features/code/fe/features/explorer/state.ts';
import databaseState from '#features/database/fe/state.ts';
import codeState from '#features/code/fe/state.ts';
import codeSystem from '#features/code/be/system.ts';
import { pullRequestSystem, type PullRequestReport } from '#features/code/be/features/pull-request.ts';
import { forgetHeldSignIn } from '#features/code/be/features/github.ts';
import { createGitHubSignIn } from '#features/code/be/services/github.ts';
import { registerRepository, unregisterRepository, type AppGitRepository } from '#features/code/be/services/app-git-repository.ts';
import { startGitHubApiStandIn } from './_support/github-api-stand-in.ts';

function assertPlainData(value: unknown, trail = 'root'): void {
  if (value === null || value === undefined) return;
  const t = typeof value;
  if (t === 'string' || t === 'number' || t === 'boolean') return;
  if (t === 'function' || t === 'symbol') {
    throw new Error(`Non-plain ${t} found at ${trail}`);
  }
  if (value instanceof Set || value instanceof Map || value instanceof WeakSet || value instanceof WeakMap) {
    throw new Error(`Non-plain collection ${value.constructor.name} found at ${trail}`);
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertPlainData(item, `${trail}[${index}]`));
    return;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new Error(`Non-plain class instance (${proto?.constructor?.name ?? 'unknown'}) found at ${trail}`);
  }
  for (const [k, v] of Object.entries(value)) {
    assertPlainData(v, `${trail}.${k}`);
  }
}

const dirs: string[] = [];
const systems: System[] = [];

afterEach(() => {
  for (const sys of systems.splice(0)) sys.stop();
  resetTestData();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('state snapshot plain-data purity', () => {
  it('keeps codeSystem and every child/grandchild snapshot free of Set, Map, functions, and class instances', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-purity-'));
    dirs.push(dir);
    await execFileWhileWorking('git', ['init', '--quiet', dir]);

    const sys = system({ side: 'backend', clock: manualClock() });
    systems.push(sys);
    sys.attach({
      tell: () => {},
      ask: (_to, _name, _args, _progress, done) => {
        done({ ok: false, failure: { kind: 'unavailable', message: 'unused' } });
        return () => {};
      },
      follow: () => ({ stop: () => {} }),
    });

    const codeHandle = sys.start('default-setup/code', codeSystem);
    sys.send(codeHandle, { type: 'SET_BASE_DIRECTORY', path: dir });

    const codeSnap = sys.read(codeHandle);
    expect(codeSnap).toBeDefined();
    expect(codeSnap!.data.baseDirectory).toBe(dir);
    expect(typeof codeSnap!.data.gitRepository).toBe('string');
    expect(typeof codeSnap!.data.gitWatcher).toBe('string');
    assertPlainData(codeSnap!.data, 'code.data');
    expect(() => JSON.stringify(codeSnap!.data)).not.toThrow();

    const childSlots = [
      'repositoryOwner',
      'gitWatcher',
      'explorer',
      'search',
      'commit',
      'pr',
      'terminal',
      'github',
      'codeActions',
      'codePrompts',
    ] as const;

    let inspected = 0;
    for (const slot of childSlots) {
      const childHandle = sys.child(codeHandle, slot);
      const childSnap = sys.read(childHandle);
      expect(childSnap, `code.${slot} snapshot`).toBeDefined();
      assertPlainData(childSnap!.data, `code.${slot}.data`);
      expect(() => JSON.stringify(childSnap!.data)).not.toThrow();
      inspected++;
    }

    // Also inspect all grandchildren (`explorer.fileWatcher`, `commit.statusRefresh`, `commit.autoFetch`)
    const explorerHandle = sys.child(codeHandle, 'explorer');
    const fileWatcherSnap = sys.read(sys.child(explorerHandle, 'fileWatcher'));
    expect(fileWatcherSnap, 'code.explorer.fileWatcher snapshot').toBeDefined();
    assertPlainData(fileWatcherSnap!.data, 'code.explorer.fileWatcher.data');
    expect(() => JSON.stringify(fileWatcherSnap!.data)).not.toThrow();
    inspected++;

    const commitHandle = sys.child(codeHandle, 'commit');
    const statusRefreshSnap = sys.read(sys.child(commitHandle, 'statusRefresh'));
    expect(statusRefreshSnap, 'code.commit.statusRefresh snapshot').toBeDefined();
    assertPlainData(statusRefreshSnap!.data, 'code.commit.statusRefresh.data');
    expect(() => JSON.stringify(statusRefreshSnap!.data)).not.toThrow();
    inspected++;

    const autoFetchSnap = sys.read(sys.child(commitHandle, 'autoFetch'));
    expect(autoFetchSnap, 'code.commit.autoFetch snapshot').toBeDefined();
    assertPlainData(autoFetchSnap!.data, 'code.commit.autoFetch.data');
    expect(() => JSON.stringify(autoFetchSnap!.data)).not.toThrow();
    inspected++;

    expect(inspected).toBe(13);
  });

  it('keeps refactored FE state machine snapshots free of Set, Map, functions, and class instances after populating data', () => {
    localStorage.clear();
    try {
      localStorage.setItem(
        'default-setup/code:open-tabs',
        JSON.stringify({
          tabs: [{ path: '/src/a.ts', type: 'file', order: 0, isPinned: true, groupId: 'g-1' }],
          activeFilePath: '/src/a.ts',
        }),
      );

      const sys = system({ side: 'window', clock: manualClock() });
      systems.push(sys);
      sys.attach({
        tell: () => {},
        ask: (_to, _name, _args, _progress, done) => {
          done({ ok: false, failure: { kind: 'unavailable', message: 'unused' } });
          return () => {};
        },
        follow: () => ({ stop: () => {} }),
      });

      const flowsHandle = sys.start('default-setup/flows', flowsState);
      const browserHandle = sys.start('default-setup/browser', browserState);
      const explorerHandle = sys.start('default-setup/code/explorer', explorerState);
      const databaseHandle = sys.start('default-setup/database', databaseState);
      const codeHandle = sys.start('default-setup/code', codeState);

      // Populate previously-mutable Set/Map/class fields via real transitions
      sys.send(explorerHandle, { type: 'explorer.EXPAND_DIRECTORY', path: '/tmp/dir' });
      sys.send(databaseHandle, { type: 'VIEW_MODE.TOGGLE' });
      sys.send(databaseHandle, { type: 'RUNS.EXPAND_NODE', nodeId: 'node-1' });
      sys.send(browserHandle, {
        type: 'IPC.TAB_CREATED',
        tab: { id: 1, url: 'https://example.com', title: 'Example', favicon: '', isLoading: false, canGoBack: false, canGoForward: false, isMuted: false },
      });
      sys.send(browserHandle, {
        type: 'IPC.TAB_UPDATED',
        tabId: 1,
        changes: { url: 'https://example.com/docs', title: 'Docs' },
      });

      const explorerSnap = sys.read(explorerHandle)!;
      expect(explorerSnap.data.expandedDirs['/tmp/dir']).toBe(true);
      expect(explorerSnap.data.loadingDirs['/tmp/dir']).toBe(true);

      const databaseSnap = sys.read(databaseHandle)!;
      expect(databaseSnap.data.viewMode).toBe('runs');
      expect(databaseSnap.data.expandedNodes['node-1']).toBe(true);

      const browserSnap = sys.read(browserHandle)!;
      expect(browserSnap.data.history?.length).toBeGreaterThan(0);

      const codeSnap = sys.read(codeHandle)!;
      expect(codeSnap.data.pendingPersistedMetadata?.['/src/a.ts']).toMatchObject({ isPinned: true, groupId: 'g-1' });

      const allSnapshots = [
        ['flows', sys.read(flowsHandle)],
        ['browser', browserSnap],
        ['explorer', explorerSnap],
        ['database', databaseSnap],
        ['code', codeSnap],
      ] as const;

      for (const [name, snap] of allSnapshots) {
        expect(snap, `${name} snapshot`).toBeDefined();
        assertPlainData(snap!.data, `${name}.data`);
        expect(() => JSON.stringify(snap!.data)).not.toThrow();
      }
    } finally {
      localStorage.clear();
    }
  });

  it('cancels pullRequestSystem postWriteFetch cleanly when stopped mid-fetch', async () => {
    let resolveFetch!: () => void;
    const fetch = vi.fn(() => new Promise<void>((resolve) => { resolveFetch = resolve; }));
    const api = await startGitHubApiStandIn({
      rest: {
        'PUT /repos/octo/repo/pulls/42/merge': async () => ({ body: { merged: true } }),
      },
    });
    const fakeRepo = {
      fetch,
      readRemotes: async () => [{ name: 'origin', url: 'https://github.com/octo/repo.git' }],
      readRemote: async () => ({ name: 'origin', url: 'https://github.com/octo/repo.git' }),
      readCurrentBranch: async () => 'feature/test',
      refsModel: async () => ({ branches: [], tags: [] }),
    } as unknown as AppGitRepository;

    mockService('github', createGitHubSignIn({ endpoints: { web: 'https://github.com', api: api.endpoints.api }, clientId: 'client-1' }));
    forgetHeldSignIn();
    services.secrets.own.set('github', JSON.stringify({ token: 'gho_test', scopes: ['repo'], account: { login: 'octocat' } }));

    const repoHandle = registerRepository(fakeRepo);
    const reports: PullRequestReport[] = [];
    const parent = state<
      { starts: { pr: typeof pullRequestSystem } },
      PullRequestReport & { from?: string }
    >()({
      starts: (s) => ({ pr: s(pullRequestSystem, { given: () => ({ gitRepository: repoHandle }) }) }),
      on: {
        COMMIT_GIT_STATUS_CHANGED: () => {
          reports.push({ type: 'COMMIT_GIT_STATUS_CHANGED' });
        },
      },
    });
    const sys = system({ side: 'backend', clock: manualClock() });
    systems.push(sys);
    sys.attach({
      tell: () => {},
      ask: (_to, _name, _args, _progress, done) => {
        done({ ok: false, failure: { kind: 'unavailable', message: 'unused' } });
        return () => {};
      },
      follow: () => ({ stop: () => {} }),
    });

    try {
      const root = sys.start('default-setup/code', parent);
      const prHandle = sys.child(root, 'pr');
      assertPlainData(sys.read(prHandle)!.data, 'pr.data');

      const merged = await sys.ask(prHandle, 'pr.MERGE_PR', { number: 42 });
      expect(merged).toEqual({ ok: true, value: { number: 42 } });
      await expect.poll(() => fetch.mock.calls.length).toBe(1);

      // Stop while postWriteFetch is still pending; settling the deferred fetch must not report COMMIT_GIT_STATUS_CHANGED
      sys.stop();
      resolveFetch();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(reports).toEqual([]);
    } finally {
      unregisterRepository(repoHandle);
      await api.close();
    }
  });

  it('cancels in-flight and mid-ask postWriteFetch when pr.UPDATE_BASE_DIRECTORY switches repositories', async () => {
    let markMergeEntered!: () => void;
    const mergeEntered = new Promise<void>((resolve) => { markMergeEntered = resolve; });
    let releaseMerge!: () => void;
    const mergeGate = new Promise<void>((resolve) => { releaseMerge = resolve; });
    let resolveInFlightFetch!: () => void;
    const fetchA = vi.fn(() => new Promise<void>((resolve) => { resolveInFlightFetch = resolve; }));
    const fetchB = vi.fn(async () => {});
    const fetchC = vi.fn(async () => {});
    const api = await startGitHubApiStandIn({
      rest: {
        'PUT /repos/octo/repo/pulls/98/merge': async () => ({ body: { merged: true } }),
        'PUT /repos/octo/repo/pulls/99/merge': async () => {
          markMergeEntered();
          await mergeGate;
          return { body: { merged: true } };
        },
      },
    });
    const repoA = {
      fetch: fetchA,
      readRemotes: async () => [{ name: 'origin', url: 'https://github.com/octo/repo.git' }],
      readRemote: async () => ({ name: 'origin', url: 'https://github.com/octo/repo.git' }),
      readCurrentBranch: async () => 'feature/test',
      refsModel: async () => ({ branches: [], tags: [] }),
    } as unknown as AppGitRepository;
    const repoB = {
      fetch: fetchB,
      readRemotes: async () => [{ name: 'origin', url: 'https://github.com/octo/repo.git' }],
      readRemote: async () => ({ name: 'origin', url: 'https://github.com/octo/repo.git' }),
      readCurrentBranch: async () => 'feature/test',
      refsModel: async () => ({ branches: [], tags: [] }),
    } as unknown as AppGitRepository;
    const repoC = {
      fetch: fetchC,
      readRemotes: async () => [{ name: 'origin', url: 'https://github.com/octo/other.git' }],
      readRemote: async () => ({ name: 'origin', url: 'https://github.com/octo/other.git' }),
      readCurrentBranch: async () => 'main',
      refsModel: async () => ({ branches: [], tags: [] }),
    } as unknown as AppGitRepository;

    mockService('github', createGitHubSignIn({ endpoints: { web: 'https://github.com', api: api.endpoints.api }, clientId: 'client-1' }));
    forgetHeldSignIn();
    services.secrets.own.set('github', JSON.stringify({ token: 'gho_test', scopes: ['repo'], account: { login: 'octocat' } }));

    const handleA = registerRepository(repoA);
    const handleB = registerRepository(repoB);
    const handleC = registerRepository(repoC);
    const reports: PullRequestReport[] = [];
    const parent = state<
      { starts: { pr: typeof pullRequestSystem } },
      PullRequestReport & { from?: string }
    >()({
      starts: (s) => ({ pr: s(pullRequestSystem, { given: () => ({ gitRepository: handleA }) }) }),
      on: {
        COMMIT_GIT_STATUS_CHANGED: () => {
          reports.push({ type: 'COMMIT_GIT_STATUS_CHANGED' });
        },
      },
    });
    const sys = system({ side: 'backend', clock: manualClock() });
    systems.push(sys);
    sys.attach({
      tell: () => {},
      ask: (_to, _name, _args, _progress, done) => {
        done({ ok: false, failure: { kind: 'unavailable', message: 'unused' } });
        return () => {};
      },
      follow: () => ({ stop: () => {} }),
    });

    try {
      const root = sys.start('default-setup/code', parent);
      const prHandle = sys.child(root, 'pr');

      // 1. In-flight postWriteFetch on repo A is cancelled when switching to repo B
      expect(await sys.ask(prHandle, 'pr.MERGE_PR', { number: 98 })).toEqual({ ok: true, value: { number: 98 } });
      await expect.poll(() => fetchA.mock.calls.length).toBe(1);
      sys.send(prHandle, { type: 'pr.UPDATE_BASE_DIRECTORY', path: '/repo-b', gitRepository: handleB });
      unregisterRepository(handleA);
      resolveInFlightFetch();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(reports).toEqual([]);

      // 2. Mid-ask MERGE_PR on repo B does not launch postWriteFetch after switching to repo C
      const mergePromise = sys.ask(prHandle, 'pr.MERGE_PR', { number: 99 });
      await mergeEntered;
      sys.send(prHandle, { type: 'pr.UPDATE_BASE_DIRECTORY', path: '/repo-c', gitRepository: handleC });
      unregisterRepository(handleB);

      releaseMerge();
      expect(await mergePromise).toEqual({ ok: true, value: { number: 99 } });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(fetchB).not.toHaveBeenCalled();
      expect(fetchC).not.toHaveBeenCalled();
      expect(reports).toEqual([]);
    } finally {
      unregisterRepository(handleA);
      unregisterRepository(handleB);
      unregisterRepository(handleC);
      await api.close();
    }
  });
});
