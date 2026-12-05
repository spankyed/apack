import { within, type Read } from '@apackdev/state';
import type { EARS } from '@apackdev/sdk';
import { state, type PackNet } from '#generated/state.ts';
import type {
  AgentMode as AgentModeConfig,
  AgentSettings,
  AgentThreadData,
  BlockResponse,
  ChatPage,
  MessageEntity,
  MessageReferences,
  ThreadsSettings,
} from '#generated/types.ts';
import { finishedRun } from '../message-text.ts';
import type { ChatState } from '../contract.ts';
import {
  MESSAGE_PAGE_SIZE,
  applyMessageUpdate,
  defaultChatThread,
  extractChatSettings,
  messagesOf,
  pruneMessageStore,
  resolveDefaultModePhase,
  type MessageBlockStreamRun,
  type MessageStreamRun,
} from './shared.ts';

type ThreadsAsks = PackNet['systems']['threads']['asks'];

export interface ActiveChatRootData {
  currentThread: AgentThreadData;
  mode: string;
  phase: string;
  phaseByModeName: Record<string, string | undefined>;
  modes: AgentModeConfig[];
  chatSettings: AgentSettings;
  quickPromptCursor: { x: number; y: number } | null;
  pendingThreadCwd: string | undefined;
  pendingForceDirectoryPicker: boolean | undefined;
  messagePagination: { hasMore: boolean; isLoading: boolean };
  focusMessage: { threadId: string; messageId: string } | null;
  sendFailures: readonly { readonly message: string }[];
  writesLocked: boolean;
}

export interface ActiveChatOpenData {
  threadId: string;
  openedThreadId: string | null;
  chatMessageIds: string[];
  messageContents: Record<string, Partial<MessageEntity>>;
  messageStreams: Record<string, MessageStreamRun>;
  messageBlockStreams: Record<string, MessageBlockStreamRun>;
  messageViews: string[];
  serverChat: ChatPage | null | undefined;
  heldChat: boolean;
}

export interface ActiveChatPageData {
  chatLimit: number;
}

export type ActiveChatReport =
  | { type: 'CHAT_SHOW_THREAD'; threadId: string }
  | { type: 'THREAD_DROP_TAB'; threadId: string; quiet?: boolean }
  | { type: 'CHAT_STATE_OBSERVED'; threadId: string; chatState: ChatState }
  | { type: 'CHAT_OPEN_THREAD'; threadId: string; restore?: boolean };

export type ActiveChatEvent =
  | { type: 'SETTINGS_UPDATED'; settings: ThreadsSettings; initial?: boolean }
  | { type: 'OPEN_CHAT'; threadId: string; restore?: boolean; askBackend: boolean; initialHeader?: Partial<AgentThreadData> }
  | { type: 'CLOSE_IF_MATCHING'; threadId: string }
  | { type: 'SET_WRITES_LOCKED'; locked: boolean; refused?: boolean }
  | { type: 'OPTIMISTIC_FIELD'; threadId: string; key: string; value: unknown }
  | { type: 'MESSAGE_TEXT_APPENDED'; messageId: EARS.EntityId; at: number; text: string; done?: true }
  | { type: 'MESSAGE_BLOCK_TEXT_APPENDED'; messageId: EARS.EntityId; blockId: EARS.EntityId; at: number; text: string; done?: true }
  | { type: 'TOGGLE_QUICK_PROMPTS'; cursor: { x: number; y: number } }
  | { type: 'CLOSE_QUICK_PROMPTS' }
  | { type: 'SET_MODE'; mode: string }
  | { type: 'SET_PHASE'; phase: string }
  | { type: 'SEND_MESSAGE'; text: string; references?: MessageReferences }
  | { type: 'SEND_COMMAND'; command: string; text: string; references?: MessageReferences }
  | { type: 'CLEAR_THREAD' }
  | { type: 'NEW_THREAD_IN_PROJECT'; directory: string }
  | { type: 'NEW_THREAD_NO_PROJECT' }
  | { type: 'FORK_THREAD'; messageId: string; threadId?: string; threadTopic?: string }
  | { type: 'REVERT_THREAD'; messageId: string; threadId: string; restoreFiles?: boolean; userCliUuid?: string }
  | { type: 'SUMMARIZE_THREAD'; messageId: string; threadId: string }
  | { type: 'PAUSE_TURN'; threadId: string }
  | { type: 'UNQUEUE_MESSAGE'; threadId: string; messageId: string }
  | { type: 'DISMISS_MESSAGE'; messageId: string }
  | { type: 'RESPOND_TO_BLOCK_INTERACTION'; messageId: string; response: BlockResponse }
  | { type: 'LOAD_MORE_MESSAGES' }
  | { type: 'OPEN_MESSAGE'; threadId: string; messageId: string }
  | { type: 'FOCUSED_MESSAGE_SHOWN' }
  | { type: 'CHAT.FAILURES_TOLD'; told: readonly { readonly message: string }[] };

type ActiveChatShape = {
  data: ActiveChatRootData;
  reports: ActiveChatReport;
  calls: {
    opened: { readonly many: ThreadsAsks['OPEN_THREAD_CHAT']['args'] };
    sent: { readonly many: ThreadsAsks['USER_MSG']['args'] };
    sentCommand: { readonly many: ThreadsAsks['USER_COMMAND']['args'] };
    forked: { readonly many: ThreadsAsks['FORK_THREAD']['args'] };
  };
  states: {
    empty: {};
    open: {
      data: ActiveChatOpenData;
      states: {
        page: {
          data: ActiveChatPageData;
        };
      };
    };
  };
};

const openStart = (threadId: string): ActiveChatOpenData => ({
  threadId,
  openedThreadId: threadId,
  chatMessageIds: [],
  messageContents: {},
  messageStreams: {},
  messageBlockStreams: {},
  messageViews: [],
  serverChat: undefined,
  heldChat: false,
});

type ApplyChatPageResult =
  | { readonly at: 'empty'; readonly data: Partial<ActiveChatRootData> }
  | { readonly at: 'open.page'; readonly data: ActiveChatPageData & Partial<ActiveChatRootData & ActiveChatOpenData> }
  | { readonly at?: never; readonly data: Partial<ActiveChatRootData & ActiveChatOpenData> };

function applyChatPage(
  data: Read<ActiveChatRootData & ActiveChatOpenData & ActiveChatPageData>,
  chat: ChatPage | null,
  report: (event: ActiveChatReport) => void,
): ApplyChatPageResult {
  const threadId = data.threadId;
  if (chat === null) {
    report({ type: 'THREAD_DROP_TAB', threadId });
    return {
      at: 'empty' as const,
      data: {
        currentThread: { ...defaultChatThread, messages: [] },
        messagePagination: { hasMore: false, isLoading: false },
        focusMessage: null,
      },
    };
  }
  const { messageIds, hasMore, ...header } = chat;
  const nextChatIds = messageIds as string[];
  const pruned = pruneMessageStore(data.messageContents, data.messageStreams, data.messageBlockStreams, nextChatIds);
  const nextCurrentThread: AgentThreadData = {
    ...(data.currentThread as AgentThreadData),
    ...header,
    messages: messagesOf(pruned.messageContents, pruned.messageStreams, pruned.messageBlockStreams, nextChatIds),
  };

  report({
    type: 'CHAT_STATE_OBSERVED',
    threadId,
    chatState: (header.chatState as ChatState | undefined) ?? 'idle',
  });

  // The thread this window just opened takes its forced mode once, as it opens
  let modePatch: Partial<ActiveChatRootData & ActiveChatOpenData> = {};
  if (data.openedThreadId === threadId) {
    const forcedMode = header.forcedMode;
    if (!forcedMode) {
      modePatch = { openedThreadId: null };
    } else {
      const modeConfig = data.modes.find(m => m.name === forcedMode);
      const phase = modeConfig?.phases?.length
        ? (forcedMode in data.phaseByModeName ? data.phaseByModeName[forcedMode] : modeConfig.phases[0].name)
        : undefined;
      modePatch = { openedThreadId: null, mode: forcedMode, phase: phase ?? '' };
    }
  }

  const baseData = {
    serverChat: chat,
    heldChat: false,
    currentThread: nextCurrentThread,
    chatMessageIds: [...nextChatIds],
    ...pruned,
    ...modePatch,
  };

  // Seek focused message: re-entering `open.page` replaces `follows.chat` at the next page size without
  // disturbing `open`'s `follows.messages` or needing a microtask child actor.
  const wanted = data.focusMessage;
  if (wanted && wanted.threadId === threadId && !nextChatIds.includes(wanted.messageId)) {
    if (hasMore) {
      return {
        at: 'open.page' as const,
        data: {
          ...baseData,
          chatLimit: data.chatLimit + MESSAGE_PAGE_SIZE,
          messagePagination: { hasMore: true, isLoading: true },
        },
      };
    }
    return {
      data: {
        ...baseData,
        focusMessage: null,
        messagePagination: { hasMore: false, isLoading: false },
      },
    };
  }

  return {
    data: {
      ...baseData,
      messagePagination: { hasMore, isLoading: false },
    },
  };
}

export const threadsActiveChatState = state<ActiveChatShape, ActiveChatEvent>()({
  initial: 'empty',
  data: {
    currentThread: defaultChatThread,
    mode: '',
    phase: '',
    phaseByModeName: {},
    modes: [],
    chatSettings: { modes: [], hotkeys: {} },
    quickPromptCursor: null,
    pendingThreadCwd: undefined,
    pendingForceDirectoryPicker: undefined,
    messagePagination: { hasMore: false, isLoading: false },
    focusMessage: null,
    sendFailures: [],
    writesLocked: false,
  },
  calls: ({ many }) => ({
    opened: many('threads', 'OPEN_THREAD_CHAT', {
      done: (outcome, { snapshot, report }) => {
        if (!outcome.ok && outcome.failure.kind === 'not-found') {
          const goneId = outcome.failure.threadId;
          report({ type: 'THREAD_DROP_TAB', threadId: goneId });
          if (within(snapshot, 'open') && snapshot.data.threadId === goneId) {
            return {
              at: 'empty',
              data: {
                currentThread: { ...defaultChatThread, messages: [] },
                messagePagination: { hasMore: false, isLoading: false },
                focusMessage: null,
              },
            };
          }
        }
      },
    }),
    sent: many('threads', 'USER_MSG', {
      done: (outcome, { data, report }) => {
        if (!outcome.ok) {
          return { data: { sendFailures: [...data.sendFailures, { message: outcome.failure.message }] } };
        }
        if (outcome.value.started) {
          report({ type: 'CHAT_SHOW_THREAD', threadId: outcome.value.threadId });
        }
      },
    }),
    sentCommand: many('threads', 'USER_COMMAND', {
      done: (outcome, { data, report }) => {
        if (!outcome.ok) {
          return { data: { sendFailures: [...data.sendFailures, { message: outcome.failure.message }] } };
        }
        if (outcome.value.started) {
          report({ type: 'CHAT_SHOW_THREAD', threadId: outcome.value.threadId });
        }
      },
    }),
    forked: many('threads', 'FORK_THREAD', {
      done: (outcome, { data, report }) => {
        if (!outcome.ok) {
          return { data: { sendFailures: [...data.sendFailures, { message: outcome.failure.message }] } };
        }
        report({ type: 'CHAT_SHOW_THREAD', threadId: outcome.value.threadId });
      },
    }),
  }),
  states: {
    empty: {},
    open: {
      data: openStart(''),
      initial: 'page',
      follows: (follow) => ({
        messages: follow('threads', 'message', {
          each: 'messageViews',
          args: (messageId) => ({ id: messageId }),
          updated: (update, { key: messageId, data }) => {
            if (!update.ok || !data.messageViews.includes(messageId)) return;
            const next = applyMessageUpdate(
              messageId,
              update.value as MessageEntity | null,
              data.messageContents,
              data.messageStreams,
              data.messageBlockStreams,
            );
            return {
              data: {
                ...next,
                currentThread: {
                  ...(data.currentThread as AgentThreadData),
                  messages: messagesOf(next.messageContents, next.messageStreams, next.messageBlockStreams, data.chatMessageIds),
                },
              },
            };
          },
        }),
      }),
      on: {
        CLOSE_IF_MATCHING: ({ threadId }, { data }) =>
          data.threadId === threadId
            ? {
                at: 'empty',
                data: {
                  currentThread: { ...defaultChatThread, messages: [] },
                  messagePagination: { hasMore: false, isLoading: false },
                  focusMessage: null,
                },
              }
            : undefined,
        OPTIMISTIC_FIELD: ({ threadId, key, value }, { data }) =>
          data.threadId === threadId
            ? { data: { currentThread: { ...(data.currentThread as AgentThreadData), [key]: value } } }
            : undefined,
        MESSAGE_TEXT_APPENDED: (ev, { data }) => {
          const { [ev.messageId]: held, ...others } = data.messageStreams;
          if (ev.done) {
            if (!held) return;
            const completed = finishedRun(held, ev);
            const messageStreams = completed ? { ...others, [ev.messageId]: completed } : others;
            return {
              data: {
                messageStreams,
                currentThread: {
                  ...(data.currentThread as AgentThreadData),
                  messages: messagesOf(data.messageContents, messageStreams, data.messageBlockStreams, data.chatMessageIds),
                },
              },
            };
          }
          if (!data.messageViews.includes(ev.messageId)) return;
          const continues = held !== undefined && held.at + held.text.length === ev.at;
          const run = continues ? { at: held.at, text: held.text + ev.text } : { at: ev.at, text: ev.text };
          const messageStreams = { ...others, [ev.messageId]: run };
          return {
            data: {
              messageStreams,
              currentThread: {
                ...(data.currentThread as AgentThreadData),
                messages: messagesOf(data.messageContents, messageStreams, data.messageBlockStreams, data.chatMessageIds),
              },
            },
          };
        },
        MESSAGE_BLOCK_TEXT_APPENDED: (ev, { data }) => {
          const { [ev.messageId]: held, ...others } = data.messageBlockStreams;
          if (ev.done) {
            if (!held) return;
            return {
              data: {
                messageBlockStreams: others,
                currentThread: {
                  ...(data.currentThread as AgentThreadData),
                  messages: messagesOf(data.messageContents, data.messageStreams, others, data.chatMessageIds),
                },
              },
            };
          }
          if (!data.messageViews.includes(ev.messageId)) return;
          const continues = held !== undefined && held.blockId === ev.blockId && held.at + held.text.length === ev.at;
          const run = continues
            ? { blockId: ev.blockId, at: held.at, text: held.text + ev.text }
            : { blockId: ev.blockId, at: ev.at, text: ev.text };
          const messageBlockStreams = { ...others, [ev.messageId]: run };
          return {
            data: {
              messageBlockStreams,
              currentThread: {
                ...(data.currentThread as AgentThreadData),
                messages: messagesOf(data.messageContents, data.messageStreams, messageBlockStreams, data.chatMessageIds),
              },
            },
          };
        },
        DISMISS_MESSAGE: (event, { data, tell }) => {
          tell('threads', { type: 'DELETE_MESSAGE', messageId: event.messageId });
          const nextChatIds = data.chatMessageIds.filter(listed => listed !== event.messageId);
          const pruned = pruneMessageStore(data.messageContents, data.messageStreams, data.messageBlockStreams, nextChatIds);
          return {
            data: {
              chatMessageIds: nextChatIds,
              ...pruned,
              currentThread: {
                ...(data.currentThread as AgentThreadData),
                messages: messagesOf(pruned.messageContents, pruned.messageStreams, pruned.messageBlockStreams, nextChatIds),
              },
            },
          };
        },
        RESPOND_TO_BLOCK_INTERACTION: (event, { data, tell }) => {
          tell('threads', {
            type: 'INTERACTIVE_MSG_RESPONSE',
            messageId: event.messageId,
            threadId: data.threadId,
            response: event.response,
          });
        },
      },
      states: {
        page: {
          data: { chatLimit: MESSAGE_PAGE_SIZE },
          follows: (follow) => ({
            chat: follow('threads', 'chat', {
              from: ['threadId', 'chatLimit'],
              args: ({ threadId, chatLimit }) => (threadId ? { threadId, limit: chatLimit } : false),
              updated: (update, { data, report }) => {
                if (!update.ok) return;
                const chat = update.value as ChatPage | null;
                if (data.writesLocked) {
                  return { data: { serverChat: chat, heldChat: true } };
                }
                return applyChatPage(data, chat, report);
              },
            }),
          }),
          on: {
            SET_WRITES_LOCKED: ({ locked, refused }, { data, report }) => {
              if (locked) return { data: { writesLocked: true } };
              if ((data.heldChat || refused) && data.serverChat !== undefined) {
                const applied = applyChatPage(data, data.serverChat as ChatPage | null, report);
                if (applied.at === 'empty') {
                  return { at: 'empty', data: { ...applied.data, writesLocked: false } };
                }
                if (applied.at === 'open.page') {
                  return { at: 'open.page', data: { ...applied.data, writesLocked: false } };
                }
                return { data: { ...applied.data, writesLocked: false } };
              }
              return { data: { writesLocked: false, heldChat: false } };
            },
            LOAD_MORE_MESSAGES: (_event, { data }) => {
              const { hasMore, isLoading } = data.messagePagination;
              if (!hasMore || isLoading) return;
              return {
                data: {
                  chatLimit: data.chatLimit + MESSAGE_PAGE_SIZE,
                  messagePagination: { hasMore, isLoading: true },
                },
              };
            },
            OPEN_MESSAGE: (event, { data, report }) => {
              report({ type: 'CHAT_OPEN_THREAD', threadId: event.threadId });
              const alreadyOpen = data.threadId === event.threadId;
              if (!alreadyOpen || data.messagePagination.isLoading || data.chatMessageIds.includes(event.messageId)) {
                return { data: { focusMessage: { threadId: event.threadId, messageId: event.messageId } } };
              }
              if (data.messagePagination.hasMore) {
                return {
                  data: {
                    focusMessage: { threadId: event.threadId, messageId: event.messageId },
                    chatLimit: data.chatLimit + MESSAGE_PAGE_SIZE,
                    messagePagination: { hasMore: true, isLoading: true },
                  },
                };
              }
              return { data: { focusMessage: null } };
            },
          },
        },
      },
    },
  },
  on: {
    SETTINGS_UPDATED: ({ settings, initial }, { data }) => {
      const chat = (settings as unknown as { chat?: AgentSettings })?.chat;
      if (!chat) return;
      const extracted = extractChatSettings(chat);
      if (!initial) {
        return { data: { chatSettings: extracted.chatSettings, modes: extracted.modes } };
      }
      const visibleModes = extracted.modes.filter(m => !m.hidden);
      const { mode, phase } = resolveDefaultModePhase(
        extracted.chatSettings,
        extracted.modes,
        visibleModes[0]?.name ?? data.mode,
        visibleModes[0]?.phases?.[0]?.name,
      );
      return {
        data: {
          chatSettings: extracted.chatSettings,
          modes: extracted.modes,
          mode,
          phase: phase ?? '',
        },
      };
    },
    SET_WRITES_LOCKED: ({ locked }) => ({ data: { writesLocked: locked } }),
    OPEN_CHAT: ({ threadId, restore, askBackend, initialHeader }, { data, snapshot, call }) => {
      if (askBackend) {
        call('opened', { threadId, ...(restore && { restore }) });
      }
      if (within(snapshot, 'open') && snapshot.data.threadId === threadId) {
        return;
      }
      const nextThread: AgentThreadData = {
        ...defaultChatThread,
        ...initialHeader,
        id: threadId as EARS.EntityId,
        messages: [],
      };
      return {
        at: 'open',
        data: {
          ...openStart(threadId),
          currentThread: nextThread,
          messagePagination: { hasMore: false, isLoading: true },
          ...(data.focusMessage && data.focusMessage.threadId !== threadId ? { focusMessage: null } : {}),
        },
      };
    },
    OPEN_MESSAGE: (event, { report }) => {
      report({ type: 'CHAT_OPEN_THREAD', threadId: event.threadId });
      return { data: { focusMessage: { threadId: event.threadId, messageId: event.messageId } } };
    },
    FOCUSED_MESSAGE_SHOWN: () => ({ data: { focusMessage: null } }),
    TOGGLE_QUICK_PROMPTS: ({ cursor }, { data }) => ({
      data: { quickPromptCursor: data.quickPromptCursor !== null ? null : cursor },
    }),
    CLOSE_QUICK_PROMPTS: () => ({ data: { quickPromptCursor: null } }),
    SET_MODE: (event, { data }) => {
      const newMode = event.mode;
      const modeConfig = data.modes.find(m => m.name === newMode);
      const updatedPhaseByModeName = { ...data.phaseByModeName, [data.mode]: data.phase };
      const newPhase = modeConfig?.phases?.length
        ? (newMode in updatedPhaseByModeName ? updatedPhaseByModeName[newMode] : modeConfig.phases[0].name)
        : undefined;
      return { data: { mode: newMode, phase: newPhase ?? '', phaseByModeName: updatedPhaseByModeName } };
    },
    SET_PHASE: (event, { data }) => ({
      data: {
        phase: event.phase,
        phaseByModeName: { ...data.phaseByModeName, [data.mode]: event.phase },
      },
    }),
    SEND_MESSAGE: (event, { data, call }) => {
      call('sent', {
        text: event.text,
        mode: data.mode,
        phase: data.phase,
        threadId: data.currentThread?.id,
        ...(event.references && { references: event.references }),
        ...(data.pendingThreadCwd && { cwdOverride: data.pendingThreadCwd }),
        ...(data.pendingForceDirectoryPicker && { forceDirectoryPicker: true }),
      });
      if (data.pendingThreadCwd || data.pendingForceDirectoryPicker) {
        return { data: { pendingThreadCwd: undefined, pendingForceDirectoryPicker: undefined } };
      }
    },
    SEND_COMMAND: (event, { data, call }) => {
      call('sentCommand', {
        command: event.command,
        text: event.text,
        mode: data.mode,
        phase: data.phase,
        threadId: data.currentThread?.id,
        ...(event.references && { references: event.references }),
        ...(data.pendingThreadCwd && { cwdOverride: data.pendingThreadCwd }),
      });
      if (data.pendingThreadCwd) {
        return { data: { pendingThreadCwd: undefined } };
      }
    },
    CLEAR_THREAD: (_event, { data }) => {
      const { mode, phase } = resolveDefaultModePhase(data.chatSettings, data.modes, data.mode, data.phase);
      return {
        at: 'empty',
        data: {
          currentThread: { ...defaultChatThread, messages: [] },
          messagePagination: { hasMore: false, isLoading: false },
          focusMessage: null,
          mode,
          phase: phase ?? '',
          phaseByModeName: { ...data.phaseByModeName, [mode]: phase },
          pendingThreadCwd: undefined,
          pendingForceDirectoryPicker: undefined,
        },
      };
    },
    NEW_THREAD_IN_PROJECT: (event, { data }) => {
      const { mode, phase } = resolveDefaultModePhase(data.chatSettings, data.modes, data.mode, data.phase);
      return {
        at: 'empty',
        data: {
          currentThread: { ...defaultChatThread, messages: [] },
          messagePagination: { hasMore: false, isLoading: false },
          focusMessage: null,
          mode,
          phase: phase ?? '',
          phaseByModeName: { ...data.phaseByModeName, [mode]: phase },
          pendingThreadCwd: event.directory,
          pendingForceDirectoryPicker: undefined,
        },
      };
    },
    NEW_THREAD_NO_PROJECT: (_event, { data }) => {
      const { mode, phase } = resolveDefaultModePhase(data.chatSettings, data.modes, data.mode, data.phase);
      return {
        at: 'empty',
        data: {
          currentThread: { ...defaultChatThread, messages: [] },
          messagePagination: { hasMore: false, isLoading: false },
          focusMessage: null,
          mode,
          phase: phase ?? '',
          phaseByModeName: { ...data.phaseByModeName, [mode]: phase },
          pendingThreadCwd: undefined,
          pendingForceDirectoryPicker: true,
        },
      };
    },
    FORK_THREAD: (event, { call }) => {
      call('forked', { messageId: event.messageId, threadId: event.threadId, threadTopic: event.threadTopic });
    },
    REVERT_THREAD: (event, { tell }) => {
      tell('threads', {
        type: 'REVERT_THREAD',
        messageId: event.messageId,
        threadId: event.threadId,
        ...(event.restoreFiles !== undefined && { restoreFiles: event.restoreFiles }),
        ...(event.userCliUuid !== undefined && { userCliUuid: event.userCliUuid }),
      });
    },
    SUMMARIZE_THREAD: (event, { tell }) => {
      tell('threads', { type: 'SUMMARIZE_THREAD', messageId: event.messageId, threadId: event.threadId });
    },
    PAUSE_TURN: (event, { tell }) => {
      tell('threads', { type: 'PAUSE_TURN', threadId: event.threadId });
    },
    UNQUEUE_MESSAGE: (event, { tell }) => {
      tell('threads', {
        type: 'FORWARD_BRAIN_EVENT',
        eventType: 'user.thread.unqueue',
        payload: { threadId: event.threadId, messageId: event.messageId },
      });
    },
    DISMISS_MESSAGE: (event, { tell }) => {
      tell('threads', { type: 'DELETE_MESSAGE', messageId: event.messageId });
    },
    RESPOND_TO_BLOCK_INTERACTION: () => {
      console.error('Cannot respond to block interaction: no current thread');
    },
    'CHAT.FAILURES_TOLD': (event, { data }) => ({
      data: { sendFailures: data.sendFailures.filter(failure => !event.told.includes(failure)) },
    }),
  },
});
