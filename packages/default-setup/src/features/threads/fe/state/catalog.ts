import type { Read } from '@apackdev/state';
import { freshKey } from '@apackdev/sdk/fe';
import { state, type PackNet } from '#generated/state.ts';
import type {
  MessageSearchResult,
  ThreadEditFields,
  ThreadEntity,
  ThreadExtended,
  ThreadTagOption,
  ThreadsSettings,
} from '#generated/types.ts';
import type { ChatState, ThreadListItem } from '../contract.ts';
import { NEW_THREAD_ANIMATION_MS, recentArgs, type RecentViewArgs } from './shared.ts';

type ThreadsAsks = PackNet['systems']['threads']['asks'];

type ThreadLike = Partial<ThreadEntity> & { id: string };

interface ListsSnapshot {
  list: ThreadExtended[];
  recent: Partial<ThreadEntity>[];
  archived: Partial<ThreadEntity>[];
}

export interface ThreadsCatalogData {
  started: boolean;
  recentViewArgs: RecentViewArgs | null;
  settings: ThreadsSettings | null;
  availableTags: ThreadTagOption[];
  showArchived: boolean;
  lists: ListsSnapshot;
  /** Latest server snapshots cached while writes are in flight (replaces `viewRefresh`). */
  serverLists: ListsSnapshot;
  heldLists: boolean;
  writeRefused: boolean;
  writes: Record<string, true>;
  threadMap: Record<string, ThreadListItem>;
  threadIds: string[];
  recentThreadIds: string[];
  sidebarArchivedThreads: ThreadListItem[];
  selectedThreadIds: string[];
  freshThreadIds: string[];
  chatStates: Record<string, ChatState>;
  chatStateOverrides: Record<string, { id: string; expiresAt: number }>;
  filters: {
    statuses: string[];
    tags: string[];
    chatStates: string[];
    search: string;
    showRootOnly: boolean;
  };
  threadsImport: { status: 'idle' | 'importing' | 'success' | 'error'; errors: string[]; importedCount: number };
  threadsExport: { status: 'idle' | 'exporting' | 'success' | 'error'; errors: string[]; filePath: string; threadCount: number };
  searchQuery: string;
  messageSearch: { query: string; results: MessageSearchResult[]; searching: boolean };
}

export type ThreadsCatalogReport =
  | { type: 'CATALOG_WRITES_LOCKED'; locked: boolean; refused?: boolean }
  | { type: 'THREAD_DROP_TAB'; threadId: string; quiet?: boolean }
  | { type: 'CATALOG_THREAD_FIELD_OPTIMISTIC'; threadId: string; key: string; value: unknown }
  | { type: 'CATALOG_SHOW_LIST' }
  | { type: 'CATALOG_LINK_SETTLED'; key: string; ok: boolean; error?: string };

export type ThreadsCatalogEvent =
  | { type: 'START' }
  | { type: 'SETTINGS_UPDATED'; settings: ThreadsSettings }
  | { type: 'CREATE_THREAD_SUBMIT'; args: ThreadsAsks['CREATE_THREAD']['args'] }
  | { type: 'VIEW_FIELD_WRITE'; writeKey: string; threadId: string; key: keyof ThreadEditFields; value: ThreadEditFields[keyof ThreadEditFields]; patch?: Partial<ThreadListItem> }
  | { type: 'FLASH_CHAT_STATE'; threadId: string; stateId: string; durationMs?: number }
  | { type: 'CHAT_STATE_OBSERVED'; threadId: string; chatState: ChatState }
  | { type: 'UPDATE_THREAD_STATUS'; id: string; status: ThreadEntity['status'] }
  | { type: 'RENAME_THREAD'; threadId: string; topic: string }
  | { type: 'DELETE_THREAD'; threadId: string }
  | { type: 'TOGGLE_VIEW_ARCHIVE' }
  | { type: 'ARCHIVE_THREAD'; threadId: string }
  | { type: 'UNARCHIVE_THREAD'; threadId: string }
  | { type: 'UNPIN_THREAD'; threadId: string }
  | { type: 'PIN_THREAD'; threadId: string }
  | { type: 'SET_THREAD_PARENT'; childIds: string[]; parentId: string }
  | { type: 'THREADS.IMPORT'; directory: string }
  | { type: 'THREADS.RESET_IMPORT_STATUS' }
  | { type: 'THREADS.EXPORT'; directory: string }
  | { type: 'THREADS.RESET_EXPORT_STATUS' }
  | { type: 'TOGGLE_FILTER_STATUS'; status: string }
  | { type: 'TOGGLE_FILTER_TAG'; tag: string }
  | { type: 'TOGGLE_FILTER_CHAT_STATE'; chatState: string }
  | { type: 'SET_SEARCH'; keyword: string }
  | { type: 'CLEAR_FILTERS' }
  | { type: 'TOGGLE_ROOT_ONLY_FILTER' }
  | { type: 'SELECT_THREAD_ITEMS'; itemIds: string[] }
  | { type: 'SEARCH_MESSAGES'; query: string };

type ThreadsCatalogShape = {
  data: ThreadsCatalogData;
  reports: ThreadsCatalogReport;
  arms: {
    newThreadFlag: 'each';
    chatStateOverride: { readonly each: 'at arm' };
  };
  calls: {
    created: { readonly each: ThreadsAsks['CREATE_THREAD']['args'] };
    imported: { readonly many: ThreadsAsks['IMPORT_THREADS']['args'] };
    exported: { readonly many: ThreadsAsks['EXPORT_THREADS']['args'] };
    statusWrite: { readonly each: ThreadsAsks['UPDATE_THREAD_STATUS']['args'] };
    fieldWrite: { readonly each: ThreadsAsks['UPDATE_THREAD_FIELD']['args'] };
    deleteWrite: { readonly each: ThreadsAsks['DELETE_THREAD']['args'] };
    parentWrite: { readonly each: ThreadsAsks['SET_THREAD_PARENT']['args'] };
  };
};

function threadIdsFrom(threads: readonly ThreadLike[]): string[] {
  return threads.map(t => t.id);
}

function mergeThreadMap(
  threadMap: Readonly<Record<string, ThreadListItem>>,
  threads: readonly ThreadLike[],
): Record<string, ThreadListItem> {
  const next = { ...threadMap };
  for (const thread of threads) {
    next[thread.id] = { ...next[thread.id], ...thread } as ThreadListItem;
  }
  return next;
}

function patchThread(data: Read<ThreadsCatalogData>, threadId: string, patch: Partial<ThreadListItem>) {
  const existing = data.threadMap[threadId];
  if (!existing) return { threadMap: { ...data.threadMap } };
  return { threadMap: { ...data.threadMap, [threadId]: { ...existing, ...patch } } };
}

function removeThread(data: Read<ThreadsCatalogData>, threadId: string) {
  const { [threadId]: _, ...rest } = data.threadMap;
  return { threadMap: rest, threadIds: data.threadIds.filter(id => id !== threadId) };
}

function threadStore(
  freshThreadIds: readonly string[],
  showArchived: boolean,
  lists: ListsSnapshot,
): Partial<ThreadsCatalogData> {
  const threadMap = mergeThreadMap({}, [...lists.archived, ...lists.recent, ...lists.list] as ThreadLike[]);
  for (const fresh of freshThreadIds) {
    if (threadMap[fresh]) threadMap[fresh] = { ...threadMap[fresh], isNew: true };
  }
  const chatStates: Record<string, ChatState> = {};
  for (const thread of Object.values(threadMap)) {
    if (typeof thread.chatState === 'string') chatStates[thread.id] = thread.chatState as ChatState;
  }
  return {
    lists,
    threadMap,
    chatStates,
    threadIds: threadIdsFrom((showArchived ? lists.archived : lists.list) as ThreadLike[]),
    recentThreadIds: threadIdsFrom(lists.recent as ThreadLike[]),
    sidebarArchivedThreads: lists.archived as ThreadListItem[],
  };
}

const isWriting = (writes: Readonly<Record<string, true>>): boolean => Object.keys(writes).length > 0;

function beginWrite(
  data: Read<ThreadsCatalogData>,
  key: string,
  report: (event: ThreadsCatalogReport) => void,
): Record<string, true> {
  if (!isWriting(data.writes)) {
    report({ type: 'CATALOG_WRITES_LOCKED', locked: true });
  }
  return { ...data.writes, [key]: true };
}

function settleCatalogWrite(
  data: Read<ThreadsCatalogData>,
  key: string,
  outcome: { readonly ok: true } | { readonly ok: false; readonly failure: { readonly message: string } },
  report: (event: ThreadsCatalogReport) => void,
  extraFreshIds?: readonly string[],
): Partial<ThreadsCatalogData> {
  if (!(key in data.writes)) return {};
  const { [key]: _done, ...remaining } = data.writes;
  const refused = data.writeRefused || !outcome.ok;
  if (isWriting(remaining)) {
    return { writes: remaining, writeRefused: refused };
  }
  report({ type: 'CATALOG_WRITES_LOCKED', locked: false, refused });
  const freshIds = extraFreshIds ?? data.freshThreadIds;
  if (data.heldLists || refused) {
    return {
      writes: remaining,
      heldLists: false,
      writeRefused: false,
      ...threadStore(freshIds, data.showArchived, {
        list: [...data.serverLists.list] as ThreadExtended[],
        recent: [...data.serverLists.recent] as Partial<ThreadEntity>[],
        archived: [...data.serverLists.archived] as Partial<ThreadEntity>[],
      }),
    };
  }
  return {
    writes: remaining,
    heldLists: false,
    writeRefused: false,
    ...(extraFreshIds
      ? threadStore(freshIds, data.showArchived, {
          list: [...data.lists.list] as ThreadExtended[],
          recent: [...data.lists.recent] as Partial<ThreadEntity>[],
          archived: [...data.lists.archived] as Partial<ThreadEntity>[],
        })
      : {}),
  };
}

function applyOrHoldLists(
  data: Read<ThreadsCatalogData>,
  nextServerLists: ListsSnapshot,
): Partial<ThreadsCatalogData> {
  if (isWriting(data.writes)) {
    return { serverLists: nextServerLists, heldLists: true };
  }
  return {
    serverLists: nextServerLists,
    heldLists: false,
    ...threadStore(data.freshThreadIds, data.showArchived, nextServerLists),
  };
}

const emptyLists = (): ListsSnapshot => ({ list: [], recent: [], archived: [] });

export const threadsCatalogState = state<ThreadsCatalogShape, ThreadsCatalogEvent>()({
  data: {
    started: false,
    recentViewArgs: null,
    settings: null,
    availableTags: [],
    showArchived: false,
    lists: emptyLists(),
    serverLists: emptyLists(),
    heldLists: false,
    writeRefused: false,
    writes: {},
    threadMap: {},
    threadIds: [],
    recentThreadIds: [],
    sidebarArchivedThreads: [],
    selectedThreadIds: [],
    freshThreadIds: [],
    chatStates: {},
    chatStateOverrides: {},
    filters: { statuses: [], tags: [], chatStates: [], search: '', showRootOnly: true },
    threadsImport: { status: 'idle', errors: [], importedCount: 0 },
    threadsExport: { status: 'idle', errors: [], filePath: '', threadCount: 0 },
    searchQuery: '',
    messageSearch: { query: '', results: [], searching: false },
  },
  arms: ({ each }) => ({
    newThreadFlag: each({
      after: NEW_THREAD_ANIMATION_MS,
      expired: ({ key: id, data }) => ({
        data: {
          ...patchThread(data, id, { isNew: false }),
          freshThreadIds: data.freshThreadIds.filter(fresh => fresh !== id),
        },
      }),
    }),
    chatStateOverride: each({
      expired: ({ key: threadId, data }) => {
        if (!(threadId in data.chatStateOverrides)) return;
        const { [threadId]: _, ...rest } = data.chatStateOverrides;
        return { data: { chatStateOverrides: rest } };
      },
    }),
  }),
  follows: (follow) => ({
    list: follow('threads', 'list', {
      from: ['started'],
      args: ({ started }) => (started ? {} : false),
      updated: (update, { data }) => {
        if (!update.ok) return;
        return {
          data: applyOrHoldLists(data, {
            list: update.value as ThreadExtended[],
            recent: [...data.serverLists.recent] as Partial<ThreadEntity>[],
            archived: [...data.serverLists.archived] as Partial<ThreadEntity>[],
          }),
        };
      },
    }),
    archived: follow('threads', 'archived', {
      from: ['recentViewArgs'],
      args: ({ recentViewArgs }) => (recentViewArgs ? { sortOrder: recentViewArgs.sortOrder } : false),
      updated: (update, { data }) => {
        if (!update.ok) return;
        return {
          data: applyOrHoldLists(data, {
            list: [...data.serverLists.list] as ThreadExtended[],
            recent: [...data.serverLists.recent] as Partial<ThreadEntity>[],
            archived: update.value as Partial<ThreadEntity>[],
          }),
        };
      },
    }),
    recent: follow('threads', 'recent', {
      from: ['recentViewArgs'],
      args: ({ recentViewArgs }) =>
        recentViewArgs ? { limit: recentViewArgs.limit, sortOrder: recentViewArgs.sortOrder } : false,
      updated: (update, { data }) => {
        if (!update.ok) return;
        return {
          data: applyOrHoldLists(data, {
            list: [...data.serverLists.list] as ThreadExtended[],
            recent: update.value as Partial<ThreadEntity>[],
            archived: [...data.serverLists.archived] as Partial<ThreadEntity>[],
          }),
        };
      },
    }),
    messageSearch: follow('threads', 'messageSearch', {
      from: ['searchQuery'],
      args: ({ searchQuery }) => (searchQuery ? { query: searchQuery } : false),
      updated: (update, { data }) => {
        if (!update.ok) {
          return { data: { messageSearch: { ...data.messageSearch, searching: false } } };
        }
        return {
          data: {
            messageSearch: {
              query: data.searchQuery,
              results: update.value as MessageSearchResult[],
              searching: false,
            },
          },
        };
      },
    }),
  }),
  calls: ({ each, many }) => ({
    created: each('threads', 'CREATE_THREAD', {
      args: (_key, input) => input,
      done: (outcome, { key, data, arm, report }) => {
        if (!outcome.ok) {
          return { data: settleCatalogWrite(data, key, outcome, report) };
        }
        const freshThreadIds = data.freshThreadIds.includes(outcome.value.id)
          ? [...data.freshThreadIds]
          : [...data.freshThreadIds, outcome.value.id];
        arm('newThreadFlag', outcome.value.id);
        return {
          data: {
            freshThreadIds,
            ...settleCatalogWrite(data, key, outcome, report, freshThreadIds),
          },
        };
      },
    }),
    imported: many('threads', 'IMPORT_THREADS', {
      done: (outcome) => ({
        data: {
          threadsImport: outcome.ok
            ? { status: 'success' as const, errors: outcome.value.errors || [], importedCount: outcome.value.count }
            : { status: 'error' as const, errors: outcome.failure.message.split('\n'), importedCount: 0 },
        },
      }),
    }),
    exported: many('threads', 'EXPORT_THREADS', {
      done: (outcome) => ({
        data: {
          threadsExport: outcome.ok
            ? { status: 'success' as const, errors: [], filePath: outcome.value.filePath, threadCount: outcome.value.threadCount }
            : { status: 'error' as const, errors: [outcome.failure.message], filePath: '', threadCount: 0 },
        },
      }),
    }),
    statusWrite: each('threads', 'UPDATE_THREAD_STATUS', {
      args: (_key, input) => input,
      done: (outcome, { key, data, report }) => ({ data: settleCatalogWrite(data, key, outcome, report) }),
    }),
    fieldWrite: each('threads', 'UPDATE_THREAD_FIELD', {
      args: (_key, input) => input,
      done: (outcome, { key, data, report }) => {
        report({
          type: 'CATALOG_LINK_SETTLED',
          key,
          ok: outcome.ok,
          ...(!outcome.ok ? { error: outcome.failure.message } : {}),
        });
        return { data: settleCatalogWrite(data, key, outcome, report) };
      },
    }),
    deleteWrite: each('threads', 'DELETE_THREAD', {
      args: (_key, input) => input,
      done: (outcome, { key, data, report }) => ({ data: settleCatalogWrite(data, key, outcome, report) }),
    }),
    parentWrite: each('threads', 'SET_THREAD_PARENT', {
      args: (_key, input) => input,
      done: (outcome, { key, data, report }) => ({ data: settleCatalogWrite(data, key, outcome, report) }),
    }),
  }),
  on: {
    START: () => ({ data: { started: true } }),
    SETTINGS_UPDATED: ({ settings }) => ({
      data: {
        settings,
        availableTags: settings?.tags || [],
        recentViewArgs: settings ? recentArgs(settings) : null,
      },
    }),
    CREATE_THREAD_SUBMIT: ({ args }, { data, call, report }) => {
      const write = freshKey();
      call('created', write, args);
      return { data: { writes: beginWrite(data, write, report) } };
    },
    VIEW_FIELD_WRITE: ({ writeKey, threadId, key, value, patch }, { data, call, report }) => {
      call('fieldWrite', writeKey, { threadId, key, value });
      report({ type: 'CATALOG_THREAD_FIELD_OPTIMISTIC', threadId, key, value });
      return {
        data: {
          writes: beginWrite(data, writeKey, report),
          ...(patch
            ? {
                threadMap: {
                  ...data.threadMap,
                  [threadId]: { ...data.threadMap[threadId], ...patch } as ThreadListItem,
                },
              }
            : patchThread(data, threadId, { [key]: value } as Partial<ThreadListItem>)),
        },
      };
    },
    FLASH_CHAT_STATE: (event, { data, now, arm }) => {
      const durationMs = event.durationMs ?? 3000;
      const expiresAt = now + durationMs;
      arm('chatStateOverride', event.threadId, durationMs);
      return {
        data: {
          chatStateOverrides: { ...data.chatStateOverrides, [event.threadId]: { id: event.stateId, expiresAt } },
        },
      };
    },
    CHAT_STATE_OBSERVED: ({ threadId, chatState }, { data }) => ({
      data: { chatStates: { ...data.chatStates, [threadId]: chatState } },
    }),
    UPDATE_THREAD_STATUS: (event, { data, call, report }) => {
      const write = freshKey();
      call('statusWrite', write, { threadId: event.id, status: event.status });
      return { data: { writes: beginWrite(data, write, report) } };
    },
    RENAME_THREAD: (event, { data, call, report }) => {
      const write = freshKey();
      call('fieldWrite', write, { threadId: event.threadId, key: 'topic', value: event.topic });
      report({ type: 'CATALOG_THREAD_FIELD_OPTIMISTIC', threadId: event.threadId, key: 'topic', value: event.topic });
      return {
        data: {
          writes: beginWrite(data, write, report),
          ...patchThread(data, event.threadId, { topic: event.topic }),
        },
      };
    },
    DELETE_THREAD: (event, { data, call, report }) => {
      const write = freshKey();
      call('deleteWrite', write, { threadId: event.threadId });
      return { data: { writes: beginWrite(data, write, report) } };
    },
    TOGGLE_VIEW_ARCHIVE: (_event, { data, report }) => {
      const showArchived = !data.showArchived;
      report({ type: 'CATALOG_SHOW_LIST' });
      return {
        data: {
          showArchived,
          ...threadStore(data.freshThreadIds, showArchived, {
            list: [...data.lists.list] as ThreadExtended[],
            recent: [...data.lists.recent] as Partial<ThreadEntity>[],
            archived: [...data.lists.archived] as Partial<ThreadEntity>[],
          }),
        },
      };
    },
    ARCHIVE_THREAD: (event, { data, call, report }) => {
      const write = freshKey();
      call('fieldWrite', write, { threadId: event.threadId, key: 'archived', value: true });
      report({ type: 'THREAD_DROP_TAB', threadId: event.threadId, quiet: true });
      return {
        data: {
          writes: beginWrite(data, write, report),
          ...removeThread(data, event.threadId),
        },
      };
    },
    UNARCHIVE_THREAD: (event, { data, call, report }) => {
      const write = freshKey();
      call('fieldWrite', write, { threadId: event.threadId, key: 'archived', value: false });
      return {
        data: {
          writes: beginWrite(data, write, report),
          ...removeThread(data, event.threadId),
        },
      };
    },
    UNPIN_THREAD: (event, { data, call, report }) => {
      const write = freshKey();
      call('fieldWrite', write, { threadId: event.threadId, key: 'pinned', value: false });
      report({ type: 'CATALOG_THREAD_FIELD_OPTIMISTIC', threadId: event.threadId, key: 'pinned', value: false });
      return {
        data: {
          writes: beginWrite(data, write, report),
          ...patchThread(data, event.threadId, { pinned: false }),
        },
      };
    },
    PIN_THREAD: (event, { data, call, report }) => {
      const write = freshKey();
      call('fieldWrite', write, { threadId: event.threadId, key: 'pinned', value: true });
      report({ type: 'CATALOG_THREAD_FIELD_OPTIMISTIC', threadId: event.threadId, key: 'pinned', value: true });
      return {
        data: {
          writes: beginWrite(data, write, report),
          ...patchThread(data, event.threadId, { pinned: true }),
        },
      };
    },
    SET_THREAD_PARENT: (event, { data, call, report }) => {
      const write = freshKey();
      call('parentWrite', write, { childIds: event.childIds, parentId: event.parentId });
      return { data: { writes: beginWrite(data, write, report) } };
    },
    'THREADS.IMPORT': (event, { data, call }) => {
      call('imported', { directory: event.directory });
      return { data: { threadsImport: { ...data.threadsImport, status: 'importing' } } };
    },
    'THREADS.RESET_IMPORT_STATUS': () => ({
      data: { threadsImport: { status: 'idle', errors: [], importedCount: 0 } },
    }),
    'THREADS.EXPORT': (event, { data, call }) => {
      call('exported', { directory: event.directory });
      return { data: { threadsExport: { ...data.threadsExport, status: 'exporting' } } };
    },
    'THREADS.RESET_EXPORT_STATUS': () => ({
      data: { threadsExport: { status: 'idle', errors: [], filePath: '', threadCount: 0 } },
    }),
    TOGGLE_FILTER_STATUS: (event, { data }) => {
      const current = data.filters.statuses;
      return {
        data: {
          filters: {
            ...data.filters,
            statuses: current.includes(event.status) ? current.filter(s => s !== event.status) : [...current, event.status],
          },
        },
      };
    },
    TOGGLE_FILTER_TAG: (event, { data }) => {
      const current = data.filters.tags;
      return {
        data: {
          filters: {
            ...data.filters,
            tags: current.includes(event.tag) ? current.filter(t => t !== event.tag) : [...current, event.tag],
          },
        },
      };
    },
    TOGGLE_FILTER_CHAT_STATE: (event, { data }) => {
      const current = data.filters.chatStates;
      return {
        data: {
          filters: {
            ...data.filters,
            chatStates: current.includes(event.chatState) ? current.filter(s => s !== event.chatState) : [...current, event.chatState],
          },
        },
      };
    },
    SET_SEARCH: (event, { data }) => ({
      data: { filters: { ...data.filters, search: event.keyword } },
    }),
    CLEAR_FILTERS: (_event, { data }) => ({
      data: { filters: { statuses: [], tags: [], chatStates: [], search: '', showRootOnly: data.filters.showRootOnly } },
    }),
    TOGGLE_ROOT_ONLY_FILTER: (_event, { data }) => ({
      data: { filters: { ...data.filters, showRootOnly: !data.filters.showRootOnly } },
    }),
    SELECT_THREAD_ITEMS: (event) => ({
      data: { selectedThreadIds: event.itemIds },
    }),
    SEARCH_MESSAGES: (event) => {
      const query = event.query.trim();
      return {
        data: {
          searchQuery: query,
          messageSearch: { query, results: [], searching: query !== '' },
        },
      };
    },
  },
});
