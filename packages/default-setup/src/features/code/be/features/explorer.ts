import { given } from '@apackdev/state';
import type { NormalizeAsks } from '@apackdev/sdk/events';
import { state } from '#generated/state.ts';
import type { ExplorerAsks } from '../contract.ts';
import { FileSystemRepository } from '../services/filesystem.ts';
import { openFileWatcherState, type OpenFileWatcherReport } from '../services/open-file-watcher.ts';
import type { CodeSystemError } from '../types.ts';

export interface CodeExplorerSystemContext {
  baseDirectory: string | null;
}

export type Event =
  | { type: 'explorer.UPDATE_BASE_DIRECTORY'; path: string }
  | { type: 'explorer.CHECK_OPEN_FILES' }
  | { type: 'explorer.CLOSE_FILE'; path: string }
  | OpenFileWatcherReport;

type ExplorerShape = {
  data: CodeExplorerSystemContext;
  starts: {
    fileWatcher: typeof openFileWatcherState;
  };
};

/** The codes a file failure is told with, by the code the filesystem service or the disk gave; `IO_ERROR` for any other */
const FILE_FAILURE_CODES: Readonly<Record<string, CodeSystemError['code']>> = {
  NOT_FOUND: 'NOT_FOUND',
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  INVALID_PATH: 'INVALID_PATH',
  IO_ERROR: 'IO_ERROR',
  FILE_TOO_LARGE: 'FILE_TOO_LARGE',
  ENOENT: 'NOT_FOUND',
  EACCES: 'PERMISSION_DENIED',
  EPERM: 'PERMISSION_DENIED',
};

type FileRefusal = (kind: 'file', message: string, data: Omit<CodeSystemError, 'message'>) => Error;

/** A file operation that failed, as its ask is refused: what failed, and the path it failed at, else the one asked about */
function fileFailure(refuse: FileRefusal, error: unknown, path: string | undefined): Error {
  const { code, path: at, message } = error as { code?: unknown; path?: string; message?: string };
  const failed = (typeof code === 'string' ? FILE_FAILURE_CODES[code] : undefined) ?? 'IO_ERROR';
  const where = at ?? path;
  return refuse('file', message ?? String(error), { code: failed, ...(where !== undefined && { path: where }) });
}

/**
 * Runs a file operation over the explorer's folder: refused when there is none, and its failure told as a file
 * failure of the path it was at (`fileFailure`)
 */
async function overFiles<T>(
  baseDirectory: string | null,
  path: string | undefined,
  refuse: FileRefusal,
  run: (repository: FileSystemRepository) => Promise<T>,
): Promise<T> {
  if (!baseDirectory) {
    throw refuse('file', 'No directory selected.', { code: 'INVALID_PATH', ...(path !== undefined && { path }) });
  }
  const repository = new FileSystemRepository(baseDirectory);
  try {
    return await run(repository);
  } catch (error) {
    throw fileFailure(refuse, error, path);
  }
}

export const explorerSystem = state<ExplorerShape, Event, NormalizeAsks<ExplorerAsks>>()({
  data: {
    baseDirectory: given,
  },
  starts: () => ({
    fileWatcher: openFileWatcherState,
  }),
  on: {
    'explorer.UPDATE_BASE_DIRECTORY': ({ path }) => ({
      data: {
        baseDirectory: path,
      },
    }),
    /** Something may have changed on disk without an event for it: look at every open file again */
    'explorer.CHECK_OPEN_FILES': (_event, { tell, child }) => {
      tell(child('fileWatcher'), { type: 'CHECK_ALL' });
    },
    'explorer.CLOSE_FILE': ({ path }, { tell, child }) => {
      tell(child('fileWatcher'), { type: 'CLOSE', path });
    },
    FILE_CHANGED: ({ change }, { broadcast }) => {
      broadcast('code', {
        type: 'explorer.FILE_CHANGED_EXTERNALLY',
        data: change,
      });
    },
  },
  answers: {
    'explorer.LIST_FILES': (args, { data, refuse }) =>
      overFiles(data.baseDirectory, args.path, refuse, (repository) =>
        repository.listDirectory(args.path || data.baseDirectory || ''),
      ),
    'explorer.READ_FILE': ({ path }, { data, tell, child, refuse }) =>
      overFiles(data.baseDirectory, path, refuse, async (repository) => {
        // Watched from before it is read, so a change made while it is being read is one to what the editor holds
        tell(child('fileWatcher'), { type: 'OPEN', path });
        try {
          return await repository.readFile(path);
        } catch (error) {
          tell(child('fileWatcher'), { type: 'CLOSE', path });
          throw error;
        }
      }),
    'explorer.WRITE_FILE': ({ path, content }, { data, refuse }) =>
      overFiles(data.baseDirectory, path, refuse, async (repository) => {
        await repository.writeFile(path, content);
        return { path };
      }),
    'explorer.DELETE_FILE': ({ path }, { data, refuse }) =>
      overFiles(data.baseDirectory, path, refuse, async (repository) => {
        await repository.deleteFile(path);
        return { path };
      }),
    'explorer.RENAME_FILE': ({ oldPath, newPath }, { data, refuse }) =>
      overFiles(data.baseDirectory, oldPath, refuse, async (repository) => {
        await repository.renameFile(oldPath, newPath);
        return { oldPath, newPath };
      }),
    'explorer.CREATE_DIRECTORY': ({ path }, { data, refuse }) =>
      overFiles(data.baseDirectory, path, refuse, async (repository) => {
        await repository.createDirectory(path);
        return { path };
      }),
    'explorer.QUICK_OPEN_SEARCH': ({ baseDirectory }, { data, refuse }) =>
      overFiles(data.baseDirectory, baseDirectory, refuse, (repository) => repository.getAllFiles(baseDirectory)),
    'explorer.MOVE_FILES': ({ sourcePaths, targetDir }, { data, tell, child, refuse }) =>
      overFiles(data.baseDirectory, targetDir, refuse, async (repository) => {
        const movedPaths: string[] = [];
        for (const sourcePath of sourcePaths) {
          movedPaths.push(await repository.moveFile(sourcePath, targetDir));
          // The old path is no file any more, so a change at it is not one to an open file
          tell(child('fileWatcher'), { type: 'CLOSE', path: sourcePath });
        }
        return { sourcePaths, targetDir, movedPaths };
      }),
    'explorer.COPY_FILES': ({ sourcePaths, targetDir }, { data, refuse }) =>
      overFiles(data.baseDirectory, targetDir, refuse, async (repository) => {
        const copiedPaths: string[] = [];
        for (const sourcePath of sourcePaths) copiedPaths.push(await repository.copyFileInto(sourcePath, targetDir));
        return { targetDir, copiedPaths };
      }),
  },
});
