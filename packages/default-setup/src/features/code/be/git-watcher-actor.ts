import { given, state } from '@apackdev/state';
import { createLogger } from '@apackdev/sdk/logger';
import { releaseWatcher, repositoryOf, watcherOf } from './services/app-git-repository.ts';
import type { RepositoryHandle, WatcherHandle } from './types.ts';

export interface GitWatcherSelection {
  watcher: WatcherHandle | null;
  repository: RepositoryHandle | null;
}

interface ActiveWatcherSelection {
  watcher: WatcherHandle;
  repository: RepositoryHandle;
}

export type GitWatcherEvent = { type: 'WATCH'; selection: GitWatcherSelection };
export type GitWatcherReport = { type: 'GIT_WATCHER_CHANGED' };

const logger = createLogger('git-watcher');

/** Deduplicates teardown per watcher handle so `starting` abort + `stopping` wait never call `stopWatching` twice. */
const stoppingWatchers = new Map<WatcherHandle, Promise<void>>();
/** Lifetime abort controllers per watcher handle: stays live across `starting → watching` and aborts on teardown. */
const watcherAbortControllers = new Map<WatcherHandle, AbortController>();

function stopWatcherOnce(handle: WatcherHandle): Promise<void> {
  const existing = stoppingWatchers.get(handle);
  if (existing) return existing;
  const controller = watcherAbortControllers.get(handle);
  watcherAbortControllers.delete(handle);
  controller?.abort();
  const watcher = watcherOf(handle);
  if (!watcher) {
    releaseWatcher(handle);
    return Promise.resolve();
  }
  watcher.setChangeCallback(() => {});
  const closing = Promise.resolve(watcher.stopWatching())
    .catch((error: unknown) => {
      logger.error('Git watcher lifecycle failed', { error });
    })
    .finally(() => {
      stoppingWatchers.delete(handle);
      releaseWatcher(handle);
    });
  stoppingWatchers.set(handle, closing);
  return closing;
}

function activeOf(selection: GitWatcherSelection): ActiveWatcherSelection | null {
  return selection.watcher && selection.repository
    ? { watcher: selection.watcher, repository: selection.repository }
    : null;
}

type GitWatcherShape = {
  data: {
    selection: GitWatcherSelection;
  };
  reports: GitWatcherReport;
  states: {
    idle: {};
    starting: {
      data: { active: ActiveWatcherSelection };
    };
    watching: {
      data: { active: ActiveWatcherSelection };
    };
    stopping: {
      data: {
        closing: WatcherHandle;
        next: GitWatcherSelection | null;
      };
    };
  };
};

/** Owns watcher handoff and cleanup via explicit states, including startup still pending when Code stops. */
export const gitWatcherState = state<GitWatcherShape, GitWatcherEvent>()({
  initial: 'idle',
  data: {
    selection: given,
  },
  run: ({ data }) => {
    const active = activeOf(data.selection);
    if (active) {
      return { at: 'starting', data: { active } };
    }
  },
  states: {
    idle: {
      on: {
        WATCH: ({ selection }) => {
          const active = activeOf(selection);
          if (active) {
            return { at: 'starting', data: { selection, active } };
          }
          if (selection.watcher) {
            releaseWatcher(selection.watcher);
          }
          return { data: { selection: { watcher: null, repository: selection.repository } } };
        },
      },
    },
    starting: {
      data: { active: given },
      run: async ({ data, outside, defer, report, signal }) => {
        const { watcher: watcherHandle, repository: repositoryHandle } = data.active;
        const watcher = watcherOf(watcherHandle);
        const repository = repositoryOf(repositoryHandle);
        if (!watcher || !repository) {
          releaseWatcher(watcherHandle);
          return { at: 'idle' };
        }

        const controller = new AbortController();
        watcherAbortControllers.set(watcherHandle, controller);

        let started = false;
        defer(() => {
          if (!started) {
            void stopWatcherOnce(watcherHandle);
          }
        });

        watcher.setGitRepository(repository);
        watcher.setChangeCallback((paths) => {
          if (signal.aborted) return;
          // Noted before anyone is told, so whoever asks next reads what changed
          repository.noteChanged(paths);
          report({ type: 'GIT_WATCHER_CHANGED' });
        });

        try {
          await outside(() => watcher.startWatching(controller.signal));
          if (signal.aborted) return;
          started = true;
          return { at: 'watching', data: { active: data.active } };
        } catch (error) {
          if (signal.aborted) return;
          logger.error('Git watcher lifecycle failed', { error });
          await stopWatcherOnce(watcherHandle);
          return { at: 'idle' };
        }
      },
      failed: (error) => {
        logger.error('Git watcher lifecycle failed', { error });
        return { at: 'idle' };
      },
      on: {
        WATCH: ({ selection }, { data }) => {
          if (selection.watcher === data.active.watcher && selection.repository === data.active.repository) {
            return;
          }
          return {
            at: 'stopping',
            data: {
              selection,
              closing: data.active.watcher,
              next: selection,
            },
          };
        },
      },
    },
    watching: {
      data: { active: given },
      setup: ({ data, report }) => {
        const { watcher: watcherHandle, repository: repositoryHandle } = data.active;
        const watcher = watcherOf(watcherHandle);
        const repository = repositoryOf(repositoryHandle);
        let live = true;
        if (watcher && repository) {
          watcher.setChangeCallback((paths) => {
            if (!live) return;
            repository.noteChanged(paths);
            report({ type: 'GIT_WATCHER_CHANGED' });
          });
        }
        return () => {
          live = false;
          void stopWatcherOnce(watcherHandle);
        };
      },
      on: {
        WATCH: ({ selection }, { data }) => {
          if (selection.watcher === data.active.watcher && selection.repository === data.active.repository) {
            return;
          }
          return {
            at: 'stopping',
            data: {
              selection,
              closing: data.active.watcher,
              next: selection,
            },
          };
        },
      },
    },
    stopping: {
      data: {
        closing: given,
        next: given,
      },
      run: async (scope) => {
        const closing = scope.data.closing;
        let handedOff = false;
        scope.defer(() => {
          if (!handedOff && scope.data.next?.watcher && scope.data.next.watcher !== closing) {
            releaseWatcher(scope.data.next.watcher);
          }
        });
        await scope.outside(() => stopWatcherOnce(closing));
        if (scope.signal.aborted) return;
        const nextSelection = scope.data.next;
        const nextActive = nextSelection ? activeOf(nextSelection) : null;
        if (nextActive) {
          handedOff = true;
          return { at: 'starting', data: { active: nextActive } };
        }
        if (nextSelection?.watcher && nextSelection.watcher !== closing) {
          releaseWatcher(nextSelection.watcher);
        }
        return { at: 'idle' };
      },
      failed: (error) => {
        logger.error('Git watcher teardown failed', { error });
        return { at: 'idle' };
      },
      on: {
        WATCH: ({ selection }, { data }) => {
          if (data.next?.watcher && data.next.watcher !== selection.watcher && data.next.watcher !== data.closing) {
            releaseWatcher(data.next.watcher);
          }
          return {
            data: {
              selection,
              next: selection,
            },
          };
        },
      },
    },
  },
});
