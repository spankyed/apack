import * as path from 'path';
import * as fs from 'fs/promises';
import * as chokidar from 'chokidar';
import { state as standaloneState, type Read } from '@apackdev/state';
import { createLogger } from '@apackdev/sdk/logger';

const logger = createLogger('open-file-watcher');

export interface FileChangeInfo {
  path: string;
  modifiedAt: Date;
  changeType: 'add' | 'change' | 'unlink';
}

/** How long one file must go quiet before it is looked at, so a save written in pieces is one change */
const QUIET_MS = 100;

/** What a file looked like when last read: which file it is, when it was modified and how long it is; null when it is not there */
interface FileSignature {
  readonly inode: number;
  readonly mtimeMs: number;
  readonly size: number;
}

type Signature = FileSignature | null;

interface OpenFile {
  /** The path the file was opened by, which is the one its changes are reported under */
  readonly openedAs: string;
  /** Undefined until the file has been looked at once */
  readonly signature?: Signature;
}

async function signatureOf(filePath: string): Promise<Signature> {
  try {
    const stat = await fs.stat(filePath);
    return { inode: stat.ino, mtimeMs: stat.mtime.getTime(), size: stat.size };
  } catch {
    return null;
  }
}

interface WatcherRuntime {
  watcher?: chokidar.FSWatcher;
  closed: boolean;
  onFsEvent: (resolved: string) => void;
}

let nextWatcherInstanceId = 0;
const watcherRuntimes = new Map<string, WatcherRuntime>();

function ensureChokidarWatcher(instanceId: string): chokidar.FSWatcher | undefined {
  const runtime = watcherRuntimes.get(instanceId);
  if (!runtime || runtime.closed) return undefined;
  runtime.watcher ??= chokidar
    .watch([], {
      persistent: true,
      ignoreInitial: true,
      followSymlinks: false,
      // One descriptor per file rather than the platform's directory events, which is what a handful of
      // exact paths wants; and a save that replaces the file is followed to the file that replaced it
      useFsEvents: false,
      usePolling: false,
      atomic: true,
    })
    .on('all', (_event, changedPath) => runtime.onFsEvent(path.resolve(changedPath)))
    .on('error', (error) => {
      logger.error('Open file watcher error', { error });
    });
  return runtime.watcher;
}

function withoutKey<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  const next: Record<string, T> = {};
  for (const [k, v] of Object.entries(record)) {
    if (k !== key) next[k] = v;
  }
  return next;
}

export type OpenFileWatcherEvent =
  | { type: 'OPEN'; path: string }
  | { type: 'CLOSE'; path: string }
  | { type: 'CHECK_ALL' };

export type OpenFileWatcherReport = { type: 'FILE_CHANGED'; change: FileChangeInfo };

type OpenFileWatcherAsks = {
  CHECK: { args: Record<string, never>; answer: void };
};

type OpenFileWatcherInternal =
  | { type: 'ATTACH_RUNTIME'; instanceId: string }
  | { type: 'FS_EVENT'; resolved: string }
  | { type: 'APPLY_SIGNATURE'; resolved: string; signature: Signature };

type OpenFileWatcherShape = {
  data: {
    instanceId: string;
    files: Record<string, OpenFile>;
  };
  internal: OpenFileWatcherInternal;
  reports: OpenFileWatcherReport;
  arms: { quiet: 'each' };
  calls: {
    initialStat: { readonly each: string };
    compare: { readonly each: string };
  };
};

interface AppliedFileSignature {
  readonly files: Record<string, OpenFile>;
  readonly rearm: boolean;
  readonly change?: FileChangeInfo;
}

function applyFileSignature(
  data: Read<{ instanceId: string; files: Record<string, OpenFile> }>,
  resolved: string,
  current: Signature,
  now: number,
): AppliedFileSignature | undefined {
  const file = data.files[resolved];
  if (!file) return undefined;
  const before = file.signature;
  const files: Record<string, OpenFile> = {
    ...data.files,
    [resolved]: { openedAs: file.openedAs, signature: current },
  };
  // Not looked at before: this is what the file is, not a change to it
  if (before === undefined) {
    return { files, rearm: false };
  }
  if (before?.inode === current?.inode && before?.mtimeMs === current?.mtimeMs && before?.size === current?.size) {
    return { files, rearm: false };
  }
  // A save that replaced the file left the watch on the file it replaced, which nothing writes to again:
  // watch the path anew, so the next change is to the file that is there now
  let rearm = false;
  if (current !== null && before?.inode !== current.inode) {
    const watcher = watcherRuntimes.get(data.instanceId)?.watcher;
    watcher?.unwatch(resolved);
    watcher?.add(resolved);
    // A change made before the new watch is armed has no event: look once more
    rearm = true;
  }
  return {
    files,
    rearm,
    change: {
      path: file.openedAs,
      modifiedAt: current ? new Date(current.mtimeMs) : new Date(now),
      changeType: current === null ? 'unlink' : before === null ? 'add' : 'change',
    },
  };
}

/**
 * Reports when a file open in an editor changes on disk.
 *
 * **An event says to look; the file says what happened.** Each open file is remembered as it was last seen,
 * and a change is reported only when it differs from that — so an event that arrives for nothing is nothing,
 * and `CHECK` finds a change no event was delivered for by looking at every open file again.
 *
 * Each file is watched on its own, by its own descriptor, whatever directory it is in: a file under a
 * directory git ignores is watched like any other, and no tree is ever walked to watch one file.
 */
export const openFileWatcherState = standaloneState<
  OpenFileWatcherShape,
  OpenFileWatcherEvent,
  OpenFileWatcherAsks
>()({
  data: {
    instanceId: '',
    files: {},
  },
  setup: ({ raise }) => {
    const instanceId = `open-file-watcher:${++nextWatcherInstanceId}`;
    const runtime: WatcherRuntime = {
      closed: false,
      onFsEvent: (resolved) => {
        if (!runtime.closed) raise({ type: 'FS_EVENT', resolved });
      },
    };
    watcherRuntimes.set(instanceId, runtime);
    raise({ type: 'ATTACH_RUNTIME', instanceId });
    return () => {
      runtime.closed = true;
      const watcher = runtime.watcher;
      runtime.watcher = undefined;
      watcherRuntimes.delete(instanceId);
      void watcher?.close();
    };
  },
  arms: ({ each }) => ({
    quiet: each({
      after: QUIET_MS,
      expired: ({ key: resolved, data, call }) => {
        if (!(resolved in data.files)) return;
        call('compare', resolved, resolved);
      },
    }),
  }),
  calls: ({ each }) => ({
    initialStat: each({
      whenPending: 'ignore',
      args: (_key, resolved) => resolved,
      work: (resolved) => signatureOf(resolved),
      done: (outcome, { input: resolved, data }) => {
        if (!outcome.ok) return;
        const file = data.files[resolved];
        if (!file || file.signature !== undefined) return;
        return {
          data: {
            files: {
              ...data.files,
              [resolved]: { openedAs: file.openedAs, signature: outcome.value },
            },
          },
        };
      },
    }),
    compare: each({
      whenPending: 'restart',
      args: (_key, resolved) => resolved,
      work: (resolved) => signatureOf(resolved),
      done: (outcome, { input: resolved, data, now, arm, report }) => {
        if (!outcome.ok) return;
        const applied = applyFileSignature(data, resolved, outcome.value, now);
        if (!applied) return;
        if (applied.rearm) arm('quiet', resolved);
        if (applied.change) report({ type: 'FILE_CHANGED', change: applied.change });
        return { data: { files: applied.files } };
      },
    }),
  }),
  internal: {
    ATTACH_RUNTIME: ({ instanceId }) => ({
      data: { instanceId },
    }),
    FS_EVENT: ({ resolved }, { data, arm }) => {
      if (!(resolved in data.files)) return;
      arm('quiet', resolved);
    },
    APPLY_SIGNATURE: ({ resolved, signature }, { data, now, arm, report }) => {
      const applied = applyFileSignature(data, resolved, signature, now);
      if (!applied) return;
      if (applied.rearm) arm('quiet', resolved);
      if (applied.change) report({ type: 'FILE_CHANGED', change: applied.change });
      return { data: { files: applied.files } };
    },
  },
  on: {
    OPEN: ({ path: filePath }, { data, call }) => {
      const resolved = path.resolve(filePath);
      const known = data.files[resolved];
      if (known) {
        if (known.openedAs === filePath) return;
        return {
          data: {
            files: {
              ...data.files,
              [resolved]: { openedAs: filePath, ...(known.signature !== undefined && { signature: known.signature }) },
            },
          },
        };
      }
      const watcher = ensureChokidarWatcher(data.instanceId);
      watcher?.add(resolved);
      call('initialStat', resolved, resolved);
      return {
        data: {
          files: {
            ...data.files,
            [resolved]: { openedAs: filePath },
          },
        },
      };
    },
    CLOSE: ({ path: filePath }, { data, disarm, cancel }) => {
      const resolved = path.resolve(filePath);
      if (!(resolved in data.files)) return;
      disarm('quiet', resolved);
      cancel('initialStat', resolved);
      cancel('compare', resolved);
      watcherRuntimes.get(data.instanceId)?.watcher?.unwatch(resolved);
      return {
        data: {
          files: withoutKey(data.files, resolved),
        },
      };
    },
    CHECK_ALL: (_event, { data, call }) => {
      for (const resolved of Object.keys(data.files)) {
        call('compare', resolved, resolved);
      }
    },
  },
  answers: {
    CHECK: async (_args, { data, raise, signal }) => {
      const paths = Object.keys(data.files);
      const results = await Promise.all(
        paths.map(async (resolved) => ({ resolved, signature: await signatureOf(resolved) })),
      );
      if (signal.aborted) return;
      for (const { resolved, signature } of results) {
        raise({ type: 'APPLY_SIGNATURE', resolved, signature });
      }
    },
  },
});
