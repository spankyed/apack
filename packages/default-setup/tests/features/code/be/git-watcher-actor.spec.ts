import { afterEach, expect, it, vi } from 'vitest';
import { state, system, type System } from '@apackdev/state';
import * as os from 'node:os';
import { gitWatcherState, type GitWatcherEvent, type GitWatcherSelection } from '../../../../src/features/code/be/git-watcher-actor.ts';
import {
  registerRepository,
  registerWatcher,
  releaseWatcher,
  unregisterRepository,
  watcherOf,
  type AppGitRepository,
  type GitWatcherLike,
} from '../../../../src/features/code/be/services/app-git-repository.ts';
import type { RepositoryHandle, WatcherHandle } from '../../../../src/features/code/be/types.ts';
import { GitRepository } from '@apackdev/git';

const systems: System[] = [];
const cleanups: Array<() => void> = [];
afterEach(() => {
  systems.splice(0).forEach((sys) => sys.stop());
  cleanups.splice(0).forEach((cleanup) => cleanup());
  vi.restoreAllMocks();
});
const rawRepository = new GitRepository(os.tmpdir()) as unknown as AppGitRepository;

function makeRepoHandle(): RepositoryHandle {
  const handle = registerRepository(rawRepository);
  cleanups.push(() => unregisterRepository(handle));
  return handle;
}

function makeWatcherHandle(instance: GitWatcherLike): WatcherHandle {
  const handle = registerWatcher(instance);
  cleanups.push(() => releaseWatcher(handle));
  return handle;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function watcher() {
  let change: (paths: string[] | null) => void = () => {};
  return {
    setGitRepository: vi.fn(),
    setChangeCallback: (callback: (paths: string[] | null) => void) => {
      change = callback;
    },
    startWatching: vi.fn(async (_signal?: AbortSignal) => {}),
    stopWatching: vi.fn(async () => {}),
    change: () => change(null),
  };
}

function start(selected: ReturnType<typeof watcher>) {
  const onChange = vi.fn();
  const repoHandle = makeRepoHandle();
  const initialSelection: GitWatcherSelection = {
    watcher: makeWatcherHandle(selected),
    repository: repoHandle,
  };
  const owner = state<
    { starts: { gitWatcher: typeof gitWatcherState } },
    GitWatcherEvent | { type: 'GIT_WATCHER_CHANGED'; from?: string }
  >()({
    starts: (s) => ({
      gitWatcher: s(gitWatcherState, { given: () => ({ selection: initialSelection }) }),
    }),
    on: {
      WATCH: (event, { tell, child }) => {
        tell(child('gitWatcher'), event);
      },
      GIT_WATCHER_CHANGED: () => {
        onChange();
      },
    },
  });
  const sys = system({ side: 'backend' });
  const handle = sys.start('code', owner);
  systems.push(sys);
  return {
    send: (event: GitWatcherEvent) => sys.send(handle, event),
    stop: () => sys.stop(),
    onChange,
    repoHandle,
  };
}

it('cancels pending startup and closes its resource after the owner stops', async () => {
  const ready = deferred();
  const selected = watcher();
  selected.startWatching.mockImplementation(() => ready.promise);
  const { stop, onChange } = start(selected);
  await expect.poll(() => selected.startWatching.mock.calls.length).toBe(1);
  stop();
  expect(selected.startWatching.mock.calls[0][0]?.aborted).toBe(true);
  expect(selected.stopWatching).toHaveBeenCalledTimes(1);
  selected.change();
  expect(onChange).not.toHaveBeenCalled();
  ready.resolve();
  await expect.poll(() => selected.stopWatching.mock.calls.length).toBe(1);
  selected.change();
  expect(onChange).not.toHaveBeenCalled();
});

it('finishes closing the previous resource before starting the latest selection', async () => {
  const closed = deferred();
  const first = watcher(),
    superseded = watcher(),
    latest = watcher();
  first.stopWatching.mockImplementation(() => closed.promise);
  const { send, stop, onChange, repoHandle } = start(first);
  await expect.poll(() => first.startWatching.mock.calls.length).toBe(1);
  send({ type: 'WATCH', selection: { watcher: makeWatcherHandle(superseded), repository: repoHandle } });
  send({ type: 'WATCH', selection: { watcher: makeWatcherHandle(latest), repository: repoHandle } });
  await expect.poll(() => first.stopWatching.mock.calls.length).toBe(1);
  first.change();
  expect(onChange).not.toHaveBeenCalled();
  expect(latest.startWatching).not.toHaveBeenCalled();
  closed.resolve();
  await expect.poll(() => latest.startWatching.mock.calls.length).toBe(1);
  expect(superseded.startWatching).not.toHaveBeenCalled();
  latest.change();
  expect(onChange).toHaveBeenCalledTimes(1);
  stop();
  await expect.poll(() => latest.stopWatching.mock.calls.length).toBe(1);
});

it('closes failed startup and accepts a later selection without reviving failed callbacks', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const failed = watcher(),
    next = watcher();
  failed.startWatching.mockRejectedValue(new Error('Cannot start watching'));
  const { send, onChange, repoHandle } = start(failed);
  await expect.poll(() => failed.stopWatching.mock.calls.length).toBe(1);
  failed.change();
  expect(onChange).not.toHaveBeenCalled();
  send({ type: 'WATCH', selection: { watcher: makeWatcherHandle(next), repository: repoHandle } });
  await expect.poll(() => next.startWatching.mock.calls.length).toBe(1);
  next.change();
  expect(onChange).toHaveBeenCalledTimes(1);
});

it('keeps the queued watcher handle alive when WATCH repeats the same handle while stopping, and releases it on stop', async () => {
  const closed = deferred();
  const first = watcher();
  const queued = watcher();
  first.stopWatching.mockImplementation(() => closed.promise);
  const { send, stop, onChange, repoHandle } = start(first);
  await expect.poll(() => first.startWatching.mock.calls.length).toBe(1);

  const queuedHandle = makeWatcherHandle(queued);
  send({ type: 'WATCH', selection: { watcher: queuedHandle, repository: repoHandle } });
  // Repeating the same queued handle while stopping must not prematurely release it
  send({ type: 'WATCH', selection: { watcher: queuedHandle, repository: repoHandle } });
  expect(watcherOf(queuedHandle)).not.toBeNull();

  closed.resolve();
  await expect.poll(() => queued.startWatching.mock.calls.length).toBe(1);
  queued.change();
  expect(onChange).toHaveBeenCalledTimes(1);

  // Repeating the active handle while watching is a no-op (no stop/restart)
  send({ type: 'WATCH', selection: { watcher: queuedHandle, repository: repoHandle } });
  expect(queued.stopWatching).not.toHaveBeenCalled();

  stop();
  await expect.poll(() => queued.stopWatching.mock.calls.length).toBe(1);
  await expect.poll(() => watcherOf(queuedHandle)).toBeNull();
});

it('releases a queued watcher handle if the owner stops while closing the previous watcher', async () => {
  const closed = deferred();
  const first = watcher();
  const queued = watcher();
  first.stopWatching.mockImplementation(() => closed.promise);
  const { send, stop, repoHandle } = start(first);
  await expect.poll(() => first.startWatching.mock.calls.length).toBe(1);

  const queuedHandle = makeWatcherHandle(queued);
  send({ type: 'WATCH', selection: { watcher: queuedHandle, repository: repoHandle } });
  expect(watcherOf(queuedHandle)).not.toBeNull();

  stop();
  expect(watcherOf(queuedHandle)).toBeNull();
  expect(queued.startWatching).not.toHaveBeenCalled();
  closed.resolve();
});
