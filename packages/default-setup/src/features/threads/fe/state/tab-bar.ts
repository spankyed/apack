import type { Read } from '@apackdev/state';
import { state } from '#generated/state.ts';
import type { Tab, ThreadTabView } from '#generated/types.ts';
import { getNextAvailableColor, type TabGroupColor, type ThreadTabGroup } from '#features/threads/fe/canvas/agent/tabs/types.ts';
import { saveThreadTabGroups } from '#features/threads/fe/canvas/agent/tabs/tab-groups.ts';
import { saveTabsToStorage } from './shared.ts';

export interface ThreadsTabBarData {
  tabs: Tab[];
  /** Open thread IDs driving `follows.tabs`. */
  tabIds: string[];
  activeTabId: string;
  tabGroups: ThreadTabGroup[];
  tabsRead: string[];
  writesLocked: boolean;
  /** Latest server tab view snapshots cached while writes are in flight (pruned to `tabIds`). */
  serverTabs: Record<string, ThreadTabView | null>;
  heldTabIds: string[];
}

export type ThreadsTabBarReport =
  | { type: 'TAB_OPEN_CHAT'; threadId: string }
  | { type: 'TAB_DROPPED'; threadId: string; wasActive: boolean; nextActiveTabId: string };

export type ThreadsTabBarEvent =
  | { type: 'RESTORE_TABS'; tabs: Tab[]; activeTabId: string; tabGroups: ThreadTabGroup[] }
  | { type: 'ENSURE_TAB'; threadId: string }
  | { type: 'DROP_TAB'; threadId: string; quiet?: boolean }
  | { type: 'SET_WRITES_LOCKED'; locked: boolean; refused?: boolean }
  | { type: 'OPTIMISTIC_FIELD'; threadId: string; key: string; value: unknown }
  | { type: 'SELECT_TAB'; tabId: string }
  | { type: 'CLOSE_TAB'; tabId: string }
  | { type: 'CLOSE_ACTIVE_TAB' }
  | { type: 'SELECT_ARTIFACT'; artifactId: string }
  | { type: 'REORDER_TABS'; fromIndex: number; toIndex: number }
  | { type: 'PIN_TAB_AT'; tabId: string; targetTabId: string; side: 'left' | 'right' }
  | { type: 'UNPIN_TAB_AT'; tabId: string; targetTabId: string; side: 'left' | 'right' }
  | { type: 'CREATE_TAB_GROUP'; tabIds?: string[] }
  | { type: 'RENAME_TAB_GROUP'; groupId: string; name: string }
  | { type: 'CHANGE_TAB_GROUP_COLOR'; groupId: string; color: TabGroupColor }
  | { type: 'TOGGLE_TAB_GROUP_COLLAPSE'; groupId: string }
  | { type: 'ADD_TAB_TO_GROUP'; tabId: string; groupId: string }
  | { type: 'ADD_TAB_TO_GROUP_AT'; tabId: string; groupId: string; targetTabId: string; side: 'left' | 'right' }
  | { type: 'REMOVE_TAB_FROM_GROUP'; tabId: string }
  | { type: 'UNGROUP_ALL_IN_GROUP'; groupId: string }
  | { type: 'CLOSE_ALL_IN_GROUP'; groupId: string }
  | { type: 'PIN_TAB_GROUP'; groupId: string }
  | { type: 'UNPIN_TAB_GROUP'; groupId: string };

type ThreadsTabBarShape = {
  data: ThreadsTabBarData;
  reports: ThreadsTabBarReport;
};

function cleanupAndPersistGroups(tabs: readonly Read<Tab>[], tabGroups: readonly Read<ThreadTabGroup>[]): ThreadTabGroup[] {
  const tabGroupIds = new Set(tabs.map(t => t.groupId).filter(Boolean));
  const nextGroups = tabGroups.filter(g => tabGroupIds.has(g.id)) as ThreadTabGroup[];
  saveThreadTabGroups(nextGroups);
  return nextGroups;
}

function pruneServerTabs(
  serverTabs: Readonly<Record<string, Read<ThreadTabView> | null>>,
  openIds: readonly string[],
): Record<string, ThreadTabView | null> {
  const openSet = new Set(openIds);
  const next: Record<string, ThreadTabView | null> = {};
  for (const [id, value] of Object.entries(serverTabs)) {
    if (openSet.has(id)) next[id] = value as ThreadTabView | null;
  }
  return next;
}

function syncTabs(
  tabs: readonly Read<Tab>[],
  activeTabId: string,
  tabsRead: readonly string[],
  serverTabs: Readonly<Record<string, Read<ThreadTabView> | null>>,
) {
  const nextTabs = [...tabs] as Tab[];
  saveTabsToStorage(nextTabs, activeTabId);
  const open = nextTabs.map(tab => tab.id);
  return {
    tabs: nextTabs,
    tabIds: open,
    activeTabId,
    tabsRead: tabsRead.filter(threadId => open.includes(threadId)),
    serverTabs: pruneServerTabs(serverTabs, open),
  };
}

function applyServerTab(
  tabs: readonly Read<Tab>[],
  tabsRead: readonly string[],
  threadId: string,
  tab: Read<ThreadTabView>,
) {
  const firstRead = !tabsRead.includes(threadId);
  const nextTabs = tabs.map((existing) => {
    if (existing.id !== threadId) return existing as Tab;
    const known = new Set(existing.artifacts.map(a => a.id));
    const added = firstRead ? undefined : tab.artifacts.find(a => !known.has(a.id));
    const kept = tab.artifacts.some(a => a.id === existing.selectedArtifactId) ? existing.selectedArtifactId : tab.artifacts[0]?.id;
    return {
      ...(existing as Tab),
      label: tab.topic || existing.label,
      artifacts: tab.artifacts as Tab['artifacts'],
      selectedArtifactId: added?.id ?? kept,
      pinned: tab.pinned ?? false,
    };
  });
  return {
    tabs: nextTabs,
    tabsRead: firstRead ? [...tabsRead, threadId] : [...tabsRead],
  };
}

function dropTab(
  data: Read<ThreadsTabBarData>,
  threadId: string,
  report: (event: ThreadsTabBarReport) => void,
) {
  const index = data.tabs.findIndex(t => t.id === threadId);
  if (index === -1) return undefined;
  const tabs = data.tabs.filter(t => t.id !== threadId);
  const wasActive = data.activeTabId === threadId;
  let activeTabId = data.activeTabId;
  if (wasActive) {
    const nextTab = data.tabs[index + 1] ?? data.tabs[index - 1];
    activeTabId = nextTab && nextTab.id !== threadId ? nextTab.id : '';
  }
  const tabGroups = cleanupAndPersistGroups(tabs, data.tabGroups);
  report({ type: 'TAB_DROPPED', threadId, wasActive, nextActiveTabId: activeTabId });
  return {
    ...syncTabs(tabs, activeTabId, data.tabsRead, data.serverTabs),
    tabGroups,
  };
}

export const threadsTabBarState = state<ThreadsTabBarShape, ThreadsTabBarEvent>()({
  data: {
    tabs: [],
    tabIds: [],
    activeTabId: '',
    tabGroups: [],
    tabsRead: [],
    writesLocked: false,
    serverTabs: {},
    heldTabIds: [],
  },
  follows: (follow) => ({
    tabs: follow('threads', 'tab', {
      each: 'tabIds',
      args: (threadId) => ({ threadId }),
      updated: (update, { key: threadId, data, report }) => {
        if (!update.ok) return;
        const tab = update.value as ThreadTabView | null;
        if (data.writesLocked) {
          return {
            data: {
              serverTabs: { ...data.serverTabs, [threadId]: tab },
              heldTabIds: data.heldTabIds.includes(threadId) ? [...data.heldTabIds] : [...data.heldTabIds, threadId],
            },
          };
        }
        if (tab === null) {
          const dropped = dropTab(data, threadId, report);
          return dropped ? { data: dropped } : undefined;
        }
        if (!data.tabs.some(t => t.id === threadId)) return;
        const applied = applyServerTab(data.tabs, data.tabsRead, threadId, tab);
        saveTabsToStorage(applied.tabs, data.activeTabId);
        return {
          data: {
            ...applied,
            serverTabs: { ...data.serverTabs, [threadId]: tab },
          },
        };
      },
    }),
  }),
  on: {
    RESTORE_TABS: ({ tabs, activeTabId, tabGroups }, { data }) => ({
      data: {
        ...syncTabs(tabs, activeTabId, data.tabsRead, data.serverTabs),
        tabGroups,
      },
    }),
    ENSURE_TAB: ({ threadId }, { data }) => {
      const exists = data.tabs.some(t => t.id === threadId);
      const tabs = exists
        ? data.tabs
        : [...data.tabs, { id: threadId, label: 'Thread', artifacts: [] }];
      return {
        data: syncTabs(tabs, threadId, data.tabsRead, data.serverTabs),
      };
    },
    DROP_TAB: ({ threadId, quiet }, { data, report }) => {
      if (quiet) {
        const tabs = data.tabs.filter(t => t.id !== threadId);
        const activeTabId = data.activeTabId === threadId
          ? (tabs[tabs.length - 1]?.id ?? '')
          : data.activeTabId;
        const tabGroups = cleanupAndPersistGroups(tabs, data.tabGroups);
        return {
          data: {
            ...syncTabs(tabs, activeTabId, data.tabsRead, data.serverTabs),
            tabGroups,
          },
        };
      }
      const dropped = dropTab(data, threadId, report);
      return dropped ? { data: dropped } : undefined;
    },
    SET_WRITES_LOCKED: ({ locked, refused }, { data, report }) => {
      if (locked) return { data: { writesLocked: true } };
      const idsToApply = refused
        ? Object.keys(data.serverTabs)
        : data.heldTabIds;
      if (idsToApply.length === 0) {
        return { data: { writesLocked: false, heldTabIds: [] } };
      }
      const droppedIds = new Set<string>();
      for (const threadId of idsToApply) {
        if (threadId in data.serverTabs && data.serverTabs[threadId] === null && data.tabs.some(t => t.id === threadId)) {
          droppedIds.add(threadId);
        }
      }
      let tabs = droppedIds.size > 0
        ? (data.tabs.filter(t => !droppedIds.has(t.id)) as Tab[])
        : ([...data.tabs] as Tab[]);
      let tabsRead = [...data.tabsRead];
      let activeTabId = data.activeTabId;
      let tabGroups = [...data.tabGroups] as ThreadTabGroup[];
      let changed = droppedIds.size > 0;

      if (droppedIds.size > 0) {
        const activeDropped = droppedIds.has(data.activeTabId);
        if (activeDropped) {
          const origIdx = data.tabs.findIndex(t => t.id === data.activeTabId);
          let nextActive = '';
          for (let i = origIdx + 1; i < data.tabs.length; i++) {
            if (!droppedIds.has(data.tabs[i].id)) {
              nextActive = data.tabs[i].id;
              break;
            }
          }
          if (!nextActive) {
            for (let i = origIdx - 1; i >= 0; i--) {
              if (!droppedIds.has(data.tabs[i].id)) {
                nextActive = data.tabs[i].id;
                break;
              }
            }
          }
          activeTabId = nextActive;
        }
        tabGroups = cleanupAndPersistGroups(tabs, tabGroups);
        if (activeDropped) {
          report({ type: 'TAB_DROPPED', threadId: data.activeTabId, wasActive: true, nextActiveTabId: activeTabId });
        }
      }

      for (const threadId of idsToApply) {
        if (droppedIds.has(threadId) || !(threadId in data.serverTabs)) continue;
        const snapshot = data.serverTabs[threadId];
        if (snapshot && tabs.some(t => t.id === threadId)) {
          const applied = applyServerTab(tabs, tabsRead, threadId, snapshot);
          tabs = applied.tabs;
          tabsRead = applied.tabsRead;
          changed = true;
        }
      }
      return {
        data: {
          writesLocked: false,
          heldTabIds: [],
          ...(changed ? { ...syncTabs(tabs, activeTabId, tabsRead, data.serverTabs), tabGroups } : {}),
        },
      };
    },
    OPTIMISTIC_FIELD: ({ threadId, key, value }, { data }) => {
      if (key !== 'topic' && key !== 'pinned') return;
      if (!data.tabs.some(t => t.id === threadId)) return;
      const patch = key === 'topic' ? { label: value as string } : { pinned: Boolean(value) };
      const tabs = data.tabs.map(t => (t.id === threadId ? { ...(t as Tab), ...patch } : (t as Tab)));
      return { data: { tabs } };
    },
    SELECT_TAB: (event, { data }) => {
      saveTabsToStorage(data.tabs as Tab[], event.tabId);
      return { data: { activeTabId: event.tabId } };
    },
    CLOSE_TAB: (event, { data, report }) => {
      const tab = data.tabs.find(t => t.id === event.tabId);
      if (!tab || tab.pinned) return;
      const idx = data.tabs.findIndex(t => t.id === event.tabId);
      const newTabs = data.tabs.filter(t => t.id !== event.tabId);
      let newActiveTabId = data.activeTabId;
      if (data.activeTabId === event.tabId) {
        const nextTab = data.tabs[idx + 1] ?? data.tabs[idx - 1];
        newActiveTabId = nextTab?.id ?? '';
      }
      if (data.activeTabId === event.tabId && newActiveTabId) {
        report({ type: 'TAB_OPEN_CHAT', threadId: newActiveTabId });
      }
      const tabGroups = cleanupAndPersistGroups(newTabs, data.tabGroups);
      return {
        data: {
          ...syncTabs(newTabs, newActiveTabId, data.tabsRead, data.serverTabs),
          tabGroups,
        },
      };
    },
    CLOSE_ACTIVE_TAB: (_event, { data, report }) => {
      const tabId = data.activeTabId;
      if (!tabId) return;
      const tab = data.tabs.find(t => t.id === tabId);
      if (!tab || tab.pinned) return;
      const idx = data.tabs.findIndex(t => t.id === tabId);
      const newTabs = data.tabs.filter(t => t.id !== tabId);
      const nextTab = data.tabs[idx + 1] ?? data.tabs[idx - 1];
      const newActiveTabId = nextTab?.id ?? '';
      if (newActiveTabId) {
        report({ type: 'TAB_OPEN_CHAT', threadId: newActiveTabId });
      }
      const tabGroups = cleanupAndPersistGroups(newTabs, data.tabGroups);
      return {
        data: {
          ...syncTabs(newTabs, newActiveTabId, data.tabsRead, data.serverTabs),
          tabGroups,
        },
      };
    },
    SELECT_ARTIFACT: (event, { data }) => ({
      data: {
        tabs: data.tabs.map(tab =>
          tab.id === data.activeTabId ? { ...(tab as Tab), selectedArtifactId: event.artifactId } : (tab as Tab),
        ),
      },
    }),
    REORDER_TABS: (event, { data }) => {
      const tabs = [...data.tabs] as Tab[];
      const [moved] = tabs.splice(event.fromIndex, 1);
      tabs.splice(event.toIndex, 0, moved);
      saveTabsToStorage(tabs, data.activeTabId);
      return { data: { tabs } };
    },
    PIN_TAB_AT: (event, { data }) => {
      const tabs = data.tabs.map(t => t.id === event.tabId ? { ...(t as Tab), pinned: true, groupId: undefined } : (t as Tab));
      const sourceIdx = tabs.findIndex(t => t.id === event.tabId);
      const [moved] = tabs.splice(sourceIdx, 1);
      const targetIdx = tabs.findIndex(t => t.id === event.targetTabId);
      const insertIdx = event.side === 'left' ? targetIdx : targetIdx + 1;
      tabs.splice(insertIdx, 0, moved);
      saveTabsToStorage(tabs, data.activeTabId);
      return { data: { tabs } };
    },
    UNPIN_TAB_AT: (event, { data }) => {
      const tabs = data.tabs.map(t => t.id === event.tabId ? { ...(t as Tab), pinned: false, groupId: undefined } : (t as Tab));
      const sourceIdx = tabs.findIndex(t => t.id === event.tabId);
      const [moved] = tabs.splice(sourceIdx, 1);
      const targetIdx = tabs.findIndex(t => t.id === event.targetTabId);
      const insertIdx = event.side === 'left' ? targetIdx : targetIdx + 1;
      tabs.splice(insertIdx, 0, moved);
      saveTabsToStorage(tabs, data.activeTabId);
      return { data: { tabs } };
    },
    CREATE_TAB_GROUP: (event, { data }) => {
      const firstTab = event.tabIds?.[0] ? data.tabs.find(t => t.id === event.tabIds![0]) : undefined;
      const isPinned = firstTab?.pinned || false;
      const color = getNextAvailableColor(data.tabGroups, isPinned);
      const newGroup: ThreadTabGroup = {
        id: crypto.randomUUID(),
        name: 'New Group',
        color,
        isCollapsed: false,
        order: data.tabGroups.length,
        isPinned: isPinned || undefined,
      };
      const tabs = event.tabIds
        ? data.tabs.map(t => event.tabIds!.includes(t.id) ? { ...(t as Tab), groupId: newGroup.id } : (t as Tab))
        : ([...data.tabs] as Tab[]);
      const tabGroups = [...data.tabGroups, newGroup] as ThreadTabGroup[];
      saveTabsToStorage(tabs, data.activeTabId);
      saveThreadTabGroups(tabGroups);
      return { data: { tabGroups, tabs } };
    },
    RENAME_TAB_GROUP: (event, { data }) => {
      const tabGroups = data.tabGroups.map(g => g.id === event.groupId ? { ...g, name: event.name } : g) as ThreadTabGroup[];
      saveThreadTabGroups(tabGroups);
      return { data: { tabGroups } };
    },
    CHANGE_TAB_GROUP_COLOR: (event, { data }) => {
      const tabGroups = data.tabGroups.map(g => g.id === event.groupId ? { ...g, color: event.color } : g) as ThreadTabGroup[];
      saveThreadTabGroups(tabGroups);
      return { data: { tabGroups } };
    },
    TOGGLE_TAB_GROUP_COLLAPSE: (event, { data }) => {
      const tabGroups = data.tabGroups.map(g => g.id === event.groupId ? { ...g, isCollapsed: !g.isCollapsed } : g) as ThreadTabGroup[];
      saveThreadTabGroups(tabGroups);
      return { data: { tabGroups } };
    },
    ADD_TAB_TO_GROUP: (event, { data }) => {
      const group = data.tabGroups.find(g => g.id === event.groupId);
      if (!group) return;
      const tabs = data.tabs.map(t => t.id === event.tabId ? { ...(t as Tab), groupId: event.groupId, pinned: group.isPinned || false } : (t as Tab));
      saveTabsToStorage(tabs, data.activeTabId);
      saveThreadTabGroups([...data.tabGroups] as ThreadTabGroup[]);
      return { data: { tabs } };
    },
    ADD_TAB_TO_GROUP_AT: (event, { data }) => {
      const group = data.tabGroups.find(g => g.id === event.groupId);
      if (!group) return;
      const tabs = data.tabs.map(t => t.id === event.tabId ? { ...(t as Tab), groupId: event.groupId, pinned: group.isPinned || false } : (t as Tab));
      const sourceIdx = tabs.findIndex(t => t.id === event.tabId);
      const [moved] = tabs.splice(sourceIdx, 1);
      const targetIdx = tabs.findIndex(t => t.id === event.targetTabId);
      const insertIdx = event.side === 'left' ? targetIdx : targetIdx + 1;
      tabs.splice(insertIdx, 0, moved);
      saveTabsToStorage(tabs, data.activeTabId);
      saveThreadTabGroups([...data.tabGroups] as ThreadTabGroup[]);
      return { data: { tabs } };
    },
    REMOVE_TAB_FROM_GROUP: (event, { data }) => {
      const tabs = data.tabs.map(t => t.id === event.tabId ? { ...(t as Tab), groupId: undefined } : (t as Tab));
      saveTabsToStorage(tabs, data.activeTabId);
      return { data: { tabs } };
    },
    UNGROUP_ALL_IN_GROUP: (event, { data }) => {
      const tabGroups = data.tabGroups.filter(g => g.id !== event.groupId) as ThreadTabGroup[];
      const tabs = data.tabs.map(t => t.groupId === event.groupId ? { ...(t as Tab), groupId: undefined } : (t as Tab));
      saveTabsToStorage(tabs, data.activeTabId);
      saveThreadTabGroups(tabGroups);
      return { data: { tabGroups, tabs } };
    },
    CLOSE_ALL_IN_GROUP: (event, { data, report }) => {
      const tabsInGroup = data.tabs.filter(t => t.groupId === event.groupId);
      const remainingTabs = data.tabs.filter(t => t.groupId !== event.groupId);
      const needNewActive = tabsInGroup.some(t => t.id === data.activeTabId);
      const newActiveTabId = needNewActive
        ? (remainingTabs[remainingTabs.length - 1]?.id ?? '')
        : data.activeTabId;
      const tabGroups = data.tabGroups.filter(g => g.id !== event.groupId) as ThreadTabGroup[];
      if (needNewActive && newActiveTabId) {
        report({ type: 'TAB_OPEN_CHAT', threadId: newActiveTabId });
      }
      saveThreadTabGroups(tabGroups);
      return {
        data: {
          ...syncTabs(remainingTabs, newActiveTabId, data.tabsRead, data.serverTabs),
          tabGroups,
        },
      };
    },
    PIN_TAB_GROUP: (event, { data }) => {
      const tabGroups = data.tabGroups.map(g => g.id === event.groupId ? { ...g, isPinned: true } : g) as ThreadTabGroup[];
      const tabs = data.tabs.map(t => t.groupId === event.groupId ? { ...(t as Tab), pinned: true } : (t as Tab));
      saveTabsToStorage(tabs, data.activeTabId);
      saveThreadTabGroups(tabGroups);
      return { data: { tabGroups, tabs } };
    },
    UNPIN_TAB_GROUP: (event, { data }) => {
      const tabGroups = data.tabGroups.map(g => g.id === event.groupId ? { ...g, isPinned: undefined } : g) as ThreadTabGroup[];
      const tabs = data.tabs.map(t => t.groupId === event.groupId ? { ...(t as Tab), pinned: false } : (t as Tab));
      saveTabsToStorage(tabs, data.activeTabId);
      saveThreadTabGroups(tabGroups);
      return { data: { tabGroups, tabs } };
    },
  },
});
