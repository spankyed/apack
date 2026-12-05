import { within, type Read, type Value } from '@apackdev/state';
import type { OpenEntity } from '@apackdev/sdk/events';
import {
  canGoBack,
  canGoForward,
  createNavHistory,
  entityIs,
  goBack,
  goForward,
  processHotkeys,
  pushNavHistory,
  type HotkeyEvent,
  type HotkeysMap,
  type NavHistory,
  type SurfaceChrome,
  type SurfaceLifecycleEvent,
  type TrailClickEvent,
} from '@apackdev/sdk/fe';
import type { EARS } from '@apackdev/sdk';
import { Archive, Copy, Pin, Trash2 } from 'lucide-vue-next';
import { state } from '#generated/state.ts';
import type {
  AgentSettings,
  ChatStart,
  Tab,
  ThreadCreateData,
  ThreadEditFields,
  ThreadsSettings,
} from '#generated/types.ts';
import type { OutgoingThreadsEvents } from '#features/threads/be/types.ts';
import { loadThreadTabGroups } from '#features/threads/fe/canvas/agent/tabs/tab-groups.ts';
import type { Contract, ThreadListItem, ThreadsContext, ThreadsInboxEvent } from './contract.ts';
import {
  defaultThread,
  extractChatSettings,
  getInitialView,
  loadTabsFromStorage,
  persistDashboardView,
  persistKanbanView,
  persistListView,
} from './state/shared.ts';
import { threadsCatalogState, type ThreadsCatalogReport } from './state/catalog.ts';
import { threadsActiveChatState, type ActiveChatReport } from './state/active-chat.ts';
import { threadsTabBarState, type ThreadsTabBarReport } from './state/tab-bar.ts';
import { threadsDetailState, type DetailHeader, type DetailReport } from './state/detail.ts';

export { threadsFromStore } from './state/shared.ts';
export type { ThreadListItem };

// Pointer position — kept by this surface's setup and cleared when the surface stops.
let mouseX = 0;
let mouseY = 0;

// ---- State Shape ----

interface ThreadsRootData extends ThreadsContext {
  navHistory: NavHistory<string>;
  hotkeys: HotkeysMap;
}

interface ThreadsCreateStateData {
  create: ThreadCreateData & { parentThreadId?: string };
}

interface ThreadsViewStateData {
  viewHeader: DetailHeader;
}

type ThreadsRouteEvent =
  | { type: 'SELECT_THREAD'; id: string }
  | { type: 'VIEW_THREAD'; threadId: string }
  | { type: 'SHOW_CREATE_FORM' }
  | { type: 'SHOW_CREATE_FORM_AS_CHILD'; parentThreadId: string }
  | { type: 'CREATE_CHILD_THREAD'; parentThreadId: string }
  | { type: 'VIEW_LIST' }
  | { type: 'VIEW_KANBAN' }
  | { type: 'VIEW_DASHBOARD' }
  | { type: 'NAVIGATE_BACK' }
  | { type: 'NAVIGATE_FORWARD' }
  | { type: 'CREATE_THREAD' }
  | { type: 'CANCEL_CREATE' }
  | { type: 'UPDATE_THREAD_FIELD'; key: keyof ThreadEditFields; value: ThreadEditFields[keyof ThreadEditFields]; state: 'create' | 'view' }
  | { type: 'OPEN_THREAD_CHAT'; threadId: string; restore?: boolean }
  | { type: 'THREAD_ACTION'; action: 'pin' | 'unpin' | 'archive' | 'unarchive' | 'delete'; threadId: string };

type ThreadsEvents =
  | OutgoingThreadsEvents
  | ThreadsInboxEvent
  | ThreadsRouteEvent
  | ThreadsCatalogReport
  | ActiveChatReport
  | ThreadsTabBarReport
  | DetailReport
  | OpenEntity
  | { type: 'FEATURE_SETTINGS_UPDATED'; settings: ThreadsSettings }
  | Extract<SurfaceLifecycleEvent, { type: 'SURFACE_STARTED' }>
  | HotkeyEvent
  | TrailClickEvent;

type ThreadsShape = {
  data: ThreadsRootData;
  calls: {
    chatStart: { readonly single: void };
  };
  starts: {
    catalog: typeof threadsCatalogState;
    activeChat: typeof threadsActiveChatState;
    tabBar: typeof threadsTabBarState;
    detail: typeof threadsDetailState;
  };
  states: {
    dashboard: {};
    list: {};
    kanban: {};
    create: {
      data: ThreadsCreateStateData;
    };
    view: {
      data: ThreadsViewStateData;
    };
  };
};

// ---- Helpers ----

function createStart(parentThreadId?: string): ThreadsCreateStateData {
  return {
    create: {
      ...defaultThread,
      ...(parentThreadId ? { parentThreadId } : {}),
    },
  };
}

function viewHeaderStart(threadId: string): DetailHeader {
  return { id: threadId, topic: '', pinned: false, archived: false };
}

function navigateHistory(
  data: Read<ThreadsRootData>,
  direction: 'back' | 'forward',
  tell: (to: 'threads', event: { type: 'VIEW_THREAD'; threadId: string }) => void,
  openDetail: (threadId: string) => void,
) {
  const canMove = direction === 'back' ? canGoBack(data.navHistory) : canGoForward(data.navHistory);
  if (!canMove) return undefined;
  const result = direction === 'back' ? goBack(data.navHistory) : goForward(data.navHistory);
  if (!result) return undefined;

  if (result.entry.startsWith('view:')) {
    const threadId = result.entry.replace('view:', '');
    tell('threads', { type: 'VIEW_THREAD', threadId });
    openDetail(threadId);
    return {
      at: 'view' as const,
      data: {
        navHistory: result.history,
        viewHeader: viewHeaderStart(threadId),
      },
    };
  }
  const entry = result.entry;
  if (entry === 'list') return { at: 'list' as const, data: { navHistory: result.history } };
  if (entry === 'kanban') return { at: 'kanban' as const, data: { navHistory: result.history } };
  if (entry === 'dashboard') return { at: 'dashboard' as const, data: { navHistory: result.history } };
  if (entry === 'create') return { at: 'create' as const, data: { navHistory: result.history, ...createStart() } };
  return undefined;
}

// ---- Declarative Chrome ----

export const threadsChrome: SurfaceChrome<Value<ThreadsShape>> = {
  default: { label: 'Threads', target: 'list' },
  states: {
    list: {
      breadcrumb: { label: 'Threads', target: 'list' },
    },
    dashboard: {
      breadcrumb: { label: 'Dashboard', target: 'dashboard' },
    },
    kanban: {
      breadcrumb: { label: 'Board', target: 'kanban' },
    },
    create: {
      breadcrumb: { label: 'New Thread', target: 'create' },
    },
    view: {
      breadcrumb: (snap) => ({
        label: (within(snap, 'view') ? snap.data.viewHeader.topic : '') || 'Untitled Thread',
        target: 'view',
      }),
      menu: (snap) => {
        if (!within(snap, 'view') || !snap.data.viewHeader.id) return [];
        const { viewHeader } = snap.data;
        return [
          ...(viewHeader.pinned
            ? [{
                label: 'Unpin Thread',
                icon: Pin,
                event: { type: 'THREAD_ACTION' as const, action: 'unpin' as const, threadId: viewHeader.id },
              }]
            : [{
                label: 'Pin Thread',
                icon: Pin,
                event: { type: 'THREAD_ACTION' as const, action: 'pin' as const, threadId: viewHeader.id },
              }]),
          ...(viewHeader.archived
            ? [{
                label: 'Unarchive Thread',
                icon: Archive,
                event: { type: 'THREAD_ACTION' as const, action: 'unarchive' as const, threadId: viewHeader.id },
              }]
            : !viewHeader.pinned
              ? [{
                  label: 'Archive Thread',
                  icon: Archive,
                  event: { type: 'THREAD_ACTION' as const, action: 'archive' as const, threadId: viewHeader.id },
                  confirm: `Archive thread "${viewHeader.topic || 'Untitled'}"? It will be hidden from all lists.`,
                }]
              : []),
          ...(!viewHeader.pinned
            ? [{
                label: 'Delete Thread',
                icon: Trash2,
                event: { type: 'THREAD_ACTION' as const, action: 'delete' as const, threadId: viewHeader.id },
                iconColor: 'text-red-400',
                confirm: `Are you sure you want to delete thread "${viewHeader.topic || 'Untitled'}"? This will permanently delete all messages and other data associated.`,
              }]
            : []),
          {
            label: 'Copy Id',
            icon: Copy,
            event: { type: 'APP_COPY_TO_CLIPBOARD' as const, text: viewHeader.id },
            separator: true,
          },
        ];
      },
    },
  },
};

// ---- State Machine ----

const threadsState = state<ThreadsShape, ThreadsEvents>()({
  initial: 'list',
  data: {
    navHistory: createNavHistory('list'),
    hotkeys: {},
  },
  run: () => {
    const initial = getInitialView();
    if (initial !== 'list') {
      return { at: initial, data: { navHistory: createNavHistory(initial) } };
    }
  },
  // Follows the pointer for as long as this surface runs, and takes its listener back when it stops.
  setup: () => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const follow = (event: MouseEvent) => { mouseX = event.clientX; mouseY = event.clientY; };
    window.addEventListener('mousemove', follow, { passive: true });
    return () => window.removeEventListener('mousemove', follow);
  },
  starts: () => ({
    catalog: threadsCatalogState,
    activeChat: threadsActiveChatState,
    tabBar: threadsTabBarState,
    detail: threadsDetailState,
  }),
  calls: ({ single }) => ({
    chatStart: single('threads', 'GET_CHAT_START', {
      args: () => ({}),
      done: (outcome, { tell, child, raise }) => {
        if (!outcome.ok) return;
        const start: ChatStart = outcome.value;
        const extracted = extractChatSettings(start.settings?.chat || { modes: [], hotkeys: {} });

        const backendTabs: Tab[] = start.tabs.map(tab => ({
          id: tab.id,
          label: tab.label,
          artifacts: [],
          ...(tab.pinned && { pinned: true }),
        }));
        const stored = loadTabsFromStorage();
        const tabs: Tab[] = [...backendTabs];
        for (const storedTab of stored?.tabs ?? []) {
          const backend = tabs.find(t => t.id === storedTab.id);
          if (backend) {
            if (storedTab.groupId && !backend.groupId) backend.groupId = storedTab.groupId;
          } else {
            tabs.push({
              id: storedTab.id,
              label: storedTab.label || 'Thread',
              artifacts: [],
              ...(storedTab.groupId && { groupId: storedTab.groupId }),
            });
          }
        }
        const activeTabId = stored?.activeTabId && tabs.some(t => t.id === stored.activeTabId)
          ? stored.activeTabId
          : (start.currentThreadId ?? tabs[0]?.id ?? '');

        tell(child('catalog'), { type: 'SETTINGS_UPDATED', settings: start.settings });
        tell(child('activeChat'), { type: 'SETTINGS_UPDATED', settings: start.settings, initial: true });
        tell(child('tabBar'), { type: 'RESTORE_TABS', tabs, activeTabId, tabGroups: loadThreadTabGroups() });

        const threadToLoad = activeTabId || start.currentThreadId;
        if (threadToLoad) raise({ type: 'OPEN_THREAD_CHAT', threadId: threadToLoad, restore: true });

        return { data: { hotkeys: extracted.hotkeys } };
      },
    }),
  }),
  on: {
    SURFACE_STARTED: (_event, { call, tell, child }) => {
      call('chatStart');
      tell(child('catalog'), { type: 'START' });
    },
    FEATURE_SETTINGS_UPDATED: (event, { tell, child }) => {
      tell(child('catalog'), { type: 'SETTINGS_UPDATED', settings: event.settings });
      tell(child('activeChat'), { type: 'SETTINGS_UPDATED', settings: event.settings });
      const chat = (event.settings as unknown as { chat?: AgentSettings })?.chat;
      if (chat) {
        return { data: { hotkeys: extractChatSettings(chat).hotkeys } };
      }
    },
    OPEN_ENTITY: (event, { data, tell, child }) => {
      if (!entityIs<Contract['opens']>({ event }, { entity: 'Thread' })) return;
      tell('threads', { type: 'VIEW_THREAD', threadId: event.id });
      tell(child('detail'), { type: 'OPEN_DETAIL', threadId: event.id });
      return {
        at: 'view',
        data: {
          viewHeader: viewHeaderStart(event.id),
          navHistory: pushNavHistory(data.navHistory, `view:${event.id}`),
        },
      };
    },
    SELECT_THREAD: (event, { data, tell, child }) => {
      tell('threads', { type: 'VIEW_THREAD', threadId: event.id });
      tell(child('detail'), { type: 'OPEN_DETAIL', threadId: event.id });
      return {
        at: 'view',
        data: {
          viewHeader: viewHeaderStart(event.id),
          navHistory: pushNavHistory(data.navHistory, `view:${event.id}`),
        },
      };
    },
    VIEW_THREAD: (event, { raise }) => {
      raise({ type: 'SELECT_THREAD', id: event.threadId });
    },
    SHOW_THREAD: (event, { data, tell, child }) => {
      tell(child('tabBar'), { type: 'ENSURE_TAB', threadId: event.threadId });
      tell(child('activeChat'), { type: 'OPEN_CHAT', threadId: event.threadId, restore: event.restore, askBackend: false });
      return {
        at: 'dashboard',
        data: { navHistory: pushNavHistory(data.navHistory, 'dashboard') },
      };
    },
    OPEN_THREAD_CHAT: (event, { data, tell, child }) => {
      tell(child('tabBar'), { type: 'ENSURE_TAB', threadId: event.threadId });
      tell(child('activeChat'), {
        type: 'OPEN_CHAT',
        threadId: event.threadId,
        restore: 'restore' in event ? event.restore : undefined,
        askBackend: true,
      });
      return {
        at: 'dashboard',
        data: { navHistory: pushNavHistory(data.navHistory, 'dashboard') },
      };
    },
    SHOW_CREATE_FORM: (_event, { data }) => ({
      at: 'create',
      data: {
        ...createStart(),
        navHistory: pushNavHistory(data.navHistory, 'create'),
      },
    }),
    SHOW_CREATE_FORM_AS_CHILD: (event) => ({
      at: 'create',
      data: createStart(event.parentThreadId),
    }),
    CREATE_CHILD_THREAD: (event, { raise }) => {
      raise({ type: 'SHOW_CREATE_FORM_AS_CHILD', parentThreadId: event.parentThreadId });
    },
    VIEW_LIST: (_event, { data }) => ({
      at: 'list',
      data: { navHistory: pushNavHistory(data.navHistory, 'list') },
    }),
    VIEW_KANBAN: (_event, { data }) => ({
      at: 'kanban',
      data: { navHistory: pushNavHistory(data.navHistory, 'kanban') },
    }),
    VIEW_DASHBOARD: (_event, { data }) => ({
      at: 'dashboard',
      data: { navHistory: pushNavHistory(data.navHistory, 'dashboard') },
    }),
    NAVIGATE_BACK: (_event, { data, tell, child }) =>
      navigateHistory(data, 'back', tell, threadId => tell(child('detail'), { type: 'OPEN_DETAIL', threadId })),
    NAVIGATE_FORWARD: (_event, { data, tell, child }) =>
      navigateHistory(data, 'forward', tell, threadId => tell(child('detail'), { type: 'OPEN_DETAIL', threadId })),
    TRAIL_CLICK: (event, { data }) => {
      if (event.target === 'list') return { at: 'list', data: { navHistory: pushNavHistory(data.navHistory, 'list') } };
      if (event.target === 'kanban') return { at: 'kanban', data: { navHistory: pushNavHistory(data.navHistory, 'kanban') } };
      if (event.target === 'create') return { at: 'create', data: { ...createStart(), navHistory: pushNavHistory(data.navHistory, 'create') } };
      if (event.target === 'view') return;
      if (event.target === 'dashboard') return { at: 'dashboard', data: { navHistory: pushNavHistory(data.navHistory, 'dashboard') } };
    },
    HOTKEY_PRESSED: (event, { data, tell, child }) => {
      const actionType = processHotkeys(event, data.hotkeys, {
        quickPrompts: 'TOGGLE_QUICK_PROMPTS',
        closeTab: 'CLOSE_ACTIVE_TAB',
      });
      if (actionType === 'TOGGLE_QUICK_PROMPTS') {
        tell(child('activeChat'), { type: 'TOGGLE_QUICK_PROMPTS', cursor: { x: mouseX, y: mouseY } });
      } else if (actionType === 'CLOSE_ACTIVE_TAB') {
        tell(child('tabBar'), { type: 'CLOSE_ACTIVE_TAB' });
      }
    },
    // External broadcasts & inbox events fanned out to owning orthogonal children
    FLASH_CHAT_STATE: (event, { tell, child }) => {
      tell(child('catalog'), event);
    },
    SELECT_ARTIFACT: (event, { tell, child }) => {
      tell(child('tabBar'), event);
    },
    SET_MODE: (event, { tell, child }) => {
      tell(child('activeChat'), event);
    },
    SET_PHASE: (event, { tell, child }) => {
      tell(child('activeChat'), event);
    },
    MESSAGE_TEXT_APPENDED: (ev, { tell, child }) => {
      tell(child('activeChat'), ev);
      tell(child('detail'), ev);
    },
    MESSAGE_BLOCK_TEXT_APPENDED: (ev, { tell, child }) => {
      tell(child('activeChat'), ev);
      tell(child('detail'), ev);
    },
    // Child-to-root coordination reports
    CATALOG_WRITES_LOCKED: ({ locked, refused }, { tell, child }) => {
      tell(child('tabBar'), { type: 'SET_WRITES_LOCKED', locked, refused });
      tell(child('activeChat'), { type: 'SET_WRITES_LOCKED', locked, refused });
      tell(child('detail'), { type: 'SET_WRITES_LOCKED', locked, refused });
    },
    THREAD_DROP_TAB: ({ threadId, quiet }, { tell, child }) => {
      tell(child('tabBar'), { type: 'DROP_TAB', threadId, quiet });
    },
    CATALOG_THREAD_FIELD_OPTIMISTIC: ({ threadId, key, value }, { tell, child }) => {
      tell(child('tabBar'), { type: 'OPTIMISTIC_FIELD', threadId, key, value });
      tell(child('activeChat'), { type: 'OPTIMISTIC_FIELD', threadId, key, value });
      tell(child('detail'), { type: 'OPTIMISTIC_FIELD', threadId, key, value });
    },
    CATALOG_SHOW_LIST: () => ({ at: 'list' as const }),
    CATALOG_LINK_SETTLED: ({ key, ok, error }, { tell, child }) => {
      tell(child('detail'), { type: 'LINK_SETTLED', key, ok, error });
    },
    DETAIL_GONE: () => ({ at: 'list' as const }),
    CHAT_SHOW_THREAD: ({ threadId }, { raise }) => {
      raise({ type: 'SHOW_THREAD', threadId: threadId as EARS.EntityId });
    },
    CHAT_OPEN_THREAD: ({ threadId, restore }, { raise }) => {
      raise({ type: 'OPEN_THREAD_CHAT', threadId, restore });
    },
    CHAT_STATE_OBSERVED: ({ threadId, chatState }, { tell, child }) => {
      tell(child('catalog'), { type: 'CHAT_STATE_OBSERVED', threadId, chatState });
    },
    TAB_OPEN_CHAT: ({ threadId }, { raise }) => {
      raise({ type: 'OPEN_THREAD_CHAT', threadId });
    },
    TAB_DROPPED: ({ threadId, wasActive, nextActiveTabId }, { tell, child, raise }) => {
      if (wasActive && nextActiveTabId) {
        raise({ type: 'OPEN_THREAD_CHAT', threadId: nextActiveTabId });
      } else if (wasActive) {
        tell(child('activeChat'), { type: 'CLOSE_IF_MATCHING', threadId });
      }
    },
  },
  states: {
    dashboard: {
      run: ({ tell, child }) => {
        persistDashboardView();
        tell(child('detail'), { type: 'CLOSE_DETAIL' });
      },
    },
    list: {
      run: ({ tell, child }) => {
        persistListView();
        tell(child('detail'), { type: 'CLOSE_DETAIL' });
      },
    },
    kanban: {
      run: ({ tell, child }) => {
        persistKanbanView();
        tell(child('detail'), { type: 'CLOSE_DETAIL' });
      },
    },
    create: {
      data: createStart(),
      run: ({ tell, child }) => {
        tell(child('detail'), { type: 'CLOSE_DETAIL' });
      },
      on: {
        CREATE_THREAD: (_event, { data, tell, child }) => {
          tell(child('catalog'), {
            type: 'CREATE_THREAD_SUBMIT',
            args: {
              ...data.create,
              parentThreadId: data.create.parentThreadId,
            },
          });
          return { at: 'list' };
        },
        CANCEL_CREATE: () => ({ at: 'list' }),
        UPDATE_THREAD_FIELD: (event, { data }) => ({
          data: {
            create: {
              ...data.create,
              [event.key]: event.value,
            },
          },
        }),
      },
    },
    view: {
      data: {
        viewHeader: viewHeaderStart(''),
      },
      on: {
        DETAIL_HEADER_UPDATED: ({ header }) => ({ data: { viewHeader: header } }),
        DETAIL_FIELD_WRITE: ({ writeKey, threadId, key, value, patch }, { data, tell, child }) => {
          tell(child('catalog'), {
            type: 'VIEW_FIELD_WRITE',
            writeKey,
            threadId,
            key,
            value,
            patch: { ...patch } as Partial<ThreadListItem>,
          });
          if (key === 'topic' && typeof value === 'string') {
            return { data: { viewHeader: { ...data.viewHeader, topic: value } } };
          }
        },
        UPDATE_THREAD_FIELD: ({ key, value }, { tell, child }) => {
          tell(child('detail'), { type: 'UPDATE_THREAD_FIELD', key, value });
        },
        THREAD_ACTION: ({ action, threadId }, { tell, child }) => {
          switch (action) {
            case 'pin':
              tell(child('catalog'), { type: 'PIN_THREAD', threadId });
              break;
            case 'unpin':
              tell(child('catalog'), { type: 'UNPIN_THREAD', threadId });
              break;
            case 'archive':
              tell(child('catalog'), { type: 'ARCHIVE_THREAD', threadId });
              break;
            case 'unarchive':
              tell(child('catalog'), { type: 'UNARCHIVE_THREAD', threadId });
              break;
            case 'delete':
              tell(child('catalog'), { type: 'DELETE_THREAD', threadId });
              break;
          }
        },
      },
    },
  },
});

export default threadsState;
