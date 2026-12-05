// Verifies PR 9 plain-data purity across refactored backend and frontend `@apackdev/state` machines,
// plus `pullRequestSystem` post-write fetch cancellation when the system stops mid-fetch.
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { state, system, type System } from '@apackdev/state';
import { manualClock } from '@apackdev/state/testing';
import { execFileWhileWorking } from '@apackdev/sdk/progress';
import { mockService, resetTestData, startApp } from '@apackdev/testing/harness';
import { services } from '#generated/services.ts';
import browserState from '#features/browser/fe/state.ts';
import flowsState from '#features/flows/fe/state.ts';
import { explorerState } from '#features/code/fe/features/explorer/state.ts';
import databaseState from '#features/database/fe/state.ts';
import codeState from '#features/code/fe/state.ts';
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
let app: Awaited<ReturnType<typeof startApp>> | undefined;

afterEach(async () => {
  for (const sys of systems.splice(0)) sys.stop();
  await app?.stop();
  app = undefined;
  resetTestData();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('state snapshot plain-data purity', () => {
  it('keeps codeSystem and all child snapshots free of Set, Map, functions, and class instances', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-purity-'));
    dirs.push(dir);
    await execFileWhileWorking('git', ['init', '--quiet', dir]);

    app = await startApp({ systems: ['code', 'host/settings'] });
    await app.connect();
    await app.send('code', { type: 'SET_BASE_DIRECTORY', path: dir });
    await app.settle();

    const codeSnap = app.system('code').read();
    assertPlainData(codeSnap.data, 'code.data');
    expect(() => JSON.stringify(codeSnap.data)).not.toThrow();

    // Check every child system snapshot under `code`
    const children = (codeSnap as unknown as { children?: Record<string, { data: unknown }> }).children ?? {};
    for (const [name, childSnap] of Object.entries(children)) {
      assertPlainData(childSnap.data, `code.children.${name}.data`);
      expect(() => JSON.stringify(childSnap.data)).not.toThrow();
    }
  });

  it('keeps refactored FE state machine snapshots free of Set, Map, functions, and class instances', () => {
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

    const handles = [
      ['flows', sys.start('default-setup/flows', flowsState)],
      ['browser', sys.start('default-setup/browser', browserState)],
      ['explorer', sys.start('default-setup/code/explorer', explorerState)],
      ['database', sys.start('default-setup/database', databaseState)],
      ['code', sys.start('default-setup/code', codeState)],
    ] as const;

    // Exercise state transitions that populate previously-mutable Set/Map/class fields
    sys.send(handles[2][1], { type: 'TOGGLE_DIRECTORY', path: '/tmp/dir' });
    sys.send(handles[3][1], { type: 'RUNS.EXPAND_NODE', nodeId: 'node-1' });
    sys.send(handles[4][1], {
      type: 'SET_EDITOR_TAB_METADATA',
      tabId: 'tab-1',
      metadata: { viewMode: 'diff' },
    });

    for (const [name, handle] of handles) {
      const snap = sys.read(handle);
      expect(snap, `${name} snapshot`).toBeDefined();
      assertPlainData(snap!.data, `${name}.data`);
      expect(() => JSON.stringify(snap!.data)).not.toThrow();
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
      await Promise.resolve();
      await Promise.resolve();
      expect(reports).toEqual([]);
    } finally {
      unregisterRepository(repoHandle);
      await api.close();
    }
  });
});
