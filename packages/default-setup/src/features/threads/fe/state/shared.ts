import type { Read } from '@apackdev/state';
import { surfaceStorage, type HotkeysMap } from '@apackdev/sdk/fe';
import { ref as featureRef } from '#generated/ref.ts';
import type {
  AgentMode as AgentModeConfig,
  AgentSettings,
  AgentThreadData,
  MessageEntity,
  Tab,
  ThreadCreateData,
  ThreadEntity,
  ThreadViewData,
  ThreadsSettings,
} from '#generated/types.ts';
import type { RecentThreadsSortOrder } from '#features/threads/be/repository/index.ts';
import { blockRunCaughtUp, messageStreamBlocks, messageStreamText, runCaughtUp } from '../message-text.ts';

/** This surface's window storage: the prefix is its ref, so these names are scoped to it. */
export const storage = surfaceStorage(featureRef('threads'));

/** How many messages a page of the chat holds, and how many more each `LOAD_MORE_MESSAGES` asks for */
export const MESSAGE_PAGE_SIZE = 50;

/** Duration (ms) a freshly created thread stays marked `isNew` for its list entrance animation. */
export const NEW_THREAD_ANIMATION_MS = 1000;

export type RecentViewArgs = { limit: number; sortOrder: RecentThreadsSortOrder };

export type MessageStreamRun = { readonly at: number; readonly text: string };
export type MessageBlockStreamRun = { readonly blockId: string; readonly at: number; readonly text: string };

export const defaultThread: ThreadCreateData = {
  topic: '',
  instructions: '',
  tags: [],
  linkedThreads: [],
};

export const defaultViewThread: ThreadViewData = {
  id: '' as ThreadEntity['id'],
  shortCode: '',
  status: '',
  timestamp: 0,
  ...defaultThread,
};

export const defaultChatThread: AgentThreadData = {
  id: undefined,
  topic: '',
  instructions: '',
  status: 'backlog',
  timestamp: 0,
  messages: [],
  artifacts: [],
};

export function getInitialView(): 'list' | 'kanban' | 'dashboard' {
  try {
    const stored = storage.get('view-preference');
    if (stored === 'kanban') return 'kanban';
    if (stored === 'dashboard') return 'dashboard';
  } catch {}
  return 'list';
}

export function persistListView() { try { storage.set('view-preference', 'list'); } catch {} }
export function persistKanbanView() { try { storage.set('view-preference', 'kanban'); } catch {} }
export function persistDashboardView() { try { storage.set('view-preference', 'dashboard'); } catch {} }

export interface StoredTabData {
  tabs: { id: string; label: string; groupId?: string }[];
  activeTabId: string;
}

export function saveTabsToStorage(tabs: readonly Tab[], activeTabId: string) {
  try {
    storage.set('open-tabs', JSON.stringify({
      tabs: tabs.filter(t => !t.pinned).map(t => ({ id: t.id, label: t.label, ...(t.groupId && { groupId: t.groupId }) })),
      activeTabId,
    } satisfies StoredTabData));
  } catch {}
}

export function loadTabsFromStorage(): StoredTabData | null {
  try {
    const raw = storage.get('open-tabs');
    if (!raw) return null;
    return JSON.parse(raw);
  } catch { return null; }
}

export function extractChatSettings(chatSettings: AgentSettings) {
  const hotkeys: HotkeysMap = {};
  if (chatSettings.hotkeys) {
    Object.entries(chatSettings.hotkeys).forEach(([key, value]) => {
      if (value) hotkeys[key] = value;
    });
  }
  return { chatSettings, hotkeys, modes: chatSettings.modes || [] };
}

export function resolveDefaultModePhase(
  settings: Read<AgentSettings> | undefined,
  modes: readonly Read<AgentModeConfig>[],
  fallbackMode: string,
  fallbackPhase: string | undefined,
): { mode: string; phase: string | undefined } {
  const preferredMode = settings?.defaultMode
    ? modes.find(m => m.name === settings.defaultMode)
    : undefined;
  const fallbackModeConfig = modes.find(m => m.name === fallbackMode);
  const modeConfig = preferredMode && !preferredMode.hidden && !preferredMode.disabled
    ? preferredMode
    : fallbackModeConfig;
  const mode = modeConfig?.name ?? fallbackMode;

  const hasPhases = !!modeConfig?.phases?.length;
  const preferredPhase = settings?.defaultPhase
    ? modeConfig?.phases?.find(p => p.name === settings.defaultPhase)
    : undefined;
  const fallbackPhaseConfig = fallbackPhase
    ? modeConfig?.phases?.find(p => p.name === fallbackPhase)
    : undefined;
  const phase = hasPhases
    ? (preferredPhase?.name ?? fallbackPhaseConfig?.name ?? modeConfig!.phases![0].name)
    : fallbackPhase;

  return { mode, phase };
}

export function recentArgs(settings: Read<ThreadsSettings> | null): RecentViewArgs {
  const limit = settings?.recentThreadsLimit;
  const sortOrder = settings?.recentThreadsSortOrder;
  return {
    limit: typeof limit === 'number' && limit > 0 ? limit : 7,
    sortOrder: sortOrder === 'visited' || sortOrder === 'message' ? sortOrder : 'created',
  };
}

/** The messages `ids` name: the row each view last gave, with a streamed reply's run spliced in (G1) */
export function messagesOf(
  messageContents: Readonly<Record<string, Partial<MessageEntity>>>,
  messageStreams: Readonly<Record<string, MessageStreamRun>>,
  messageBlockStreams: Readonly<Record<string, MessageBlockStreamRun>>,
  ids: readonly string[],
): Partial<MessageEntity>[] {
  return ids.flatMap((messageId) => {
    const row = messageContents[messageId];
    if (!row) return [];
    const shown = messageStreamText(row.text, messageStreams[messageId]);
    const blocks = messageStreamBlocks(row.blocks, messageBlockStreams[messageId]);
    if (shown === row.text && blocks === row.blocks) return [row];
    return [{ ...row, ...(shown === row.text ? {} : { text: shown }), ...(blocks === row.blocks ? {} : { blocks }) }];
  });
}

export function pruneMessageStore(
  messageContents: Readonly<Record<string, Partial<MessageEntity>>>,
  messageStreams: Readonly<Record<string, MessageStreamRun>>,
  messageBlockStreams: Readonly<Record<string, MessageBlockStreamRun>>,
  ids: readonly string[],
) {
  const listed = [...new Set(ids)];
  const nextContents = Object.fromEntries(
    listed.flatMap(messageId => (messageContents[messageId] ? [[messageId, messageContents[messageId]]] : [])),
  );
  const nextStreams = Object.fromEntries(
    listed.flatMap(messageId => (messageStreams[messageId] ? [[messageId, messageStreams[messageId]]] : [])),
  );
  const nextBlockStreams = Object.fromEntries(
    listed.flatMap(messageId => (messageBlockStreams[messageId] ? [[messageId, messageBlockStreams[messageId]]] : [])),
  );
  return {
    messageViews: listed,
    messageContents: nextContents,
    messageStreams: nextStreams,
    messageBlockStreams: nextBlockStreams,
  };
}

export function threadsFromStore<T>(threadMap: Readonly<Record<string, T>>, threadIds: readonly string[]): T[] {
  return threadIds.map(id => threadMap[id]).filter((thread): thread is T => Boolean(thread));
}

export function applyMessageUpdate(
  messageId: string,
  message: MessageEntity | null,
  messageContents: Readonly<Record<string, Partial<MessageEntity>>>,
  messageStreams: Readonly<Record<string, MessageStreamRun>>,
  messageBlockStreams: Readonly<Record<string, MessageBlockStreamRun>>,
) {
  const { [messageId]: _gone, ...rest } = messageContents;
  const run = messageStreams[messageId];
  const caughtUp = runCaughtUp(message?.text, run);
  const { [messageId]: _spliced, ...streams } = messageStreams;
  const blockRun = messageBlockStreams[messageId];
  const blockCaughtUp = blockRunCaughtUp(message?.blocks, blockRun);
  const { [messageId]: _splicedBlock, ...blockStreams } = messageBlockStreams;
  return {
    messageContents: message ? { ...rest, [messageId]: message } : rest,
    messageStreams: caughtUp || !message ? streams : messageStreams,
    messageBlockStreams: blockCaughtUp || !message ? blockStreams : messageBlockStreams,
  };
}
