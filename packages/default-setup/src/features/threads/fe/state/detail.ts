import { type Read } from '@apackdev/state';
import { freshKey } from '@apackdev/sdk/fe';
import type { EARS } from '@apackdev/sdk';
import { state } from '#generated/state.ts';
import type {
  MessageEntity,
  ThreadDetailView,
  ThreadEditFields,
  ThreadEntity,
  ThreadViewData,
} from '#generated/types.ts';
import { finishedRun } from '../message-text.ts';
import type { ThreadListItem } from '../contract.ts';
import {
  applyMessageUpdate,
  defaultViewThread,
  messagesOf,
  pruneMessageStore,
  type MessageBlockStreamRun,
  type MessageStreamRun,
} from './shared.ts';

export interface DetailHeader {
  id: string;
  topic: string;
  pinned: boolean;
  archived: boolean;
}

export interface DetailRootData {
  writesLocked: boolean;
}

export interface DetailOpenData {
  detailThreadId: string;
  view: ThreadViewData;
  detailMessageIds: string[];
  messageContents: Record<string, Partial<MessageEntity>>;
  messageStreams: Record<string, MessageStreamRun>;
  messageBlockStreams: Record<string, MessageBlockStreamRun>;
  messageViews: string[];
  linkSave: string | null;
  linkRefusal: string | null;
  serverDetail: ThreadDetailView | null | undefined;
  heldDetail: boolean;
}

export type DetailReport =
  | { type: 'DETAIL_GONE' }
  | { type: 'DETAIL_HEADER_UPDATED'; header: DetailHeader }
  | {
      type: 'DETAIL_FIELD_WRITE';
      writeKey: string;
      threadId: string;
      key: keyof ThreadEditFields;
      value: ThreadEditFields[keyof ThreadEditFields];
      patch: Partial<ThreadListItem>;
    };

export type DetailEvent =
  | { type: 'OPEN_DETAIL'; threadId: string }
  | { type: 'CLOSE_DETAIL' }
  | { type: 'SET_WRITES_LOCKED'; locked: boolean; refused?: boolean }
  | { type: 'OPTIMISTIC_FIELD'; threadId: string; key: string; value: unknown }
  | { type: 'LINK_SETTLED'; key: string; ok: boolean; error?: string }
  | { type: 'UPDATE_THREAD_FIELD'; key: keyof ThreadEditFields; value: ThreadEditFields[keyof ThreadEditFields] }
  | { type: 'MESSAGE_TEXT_APPENDED'; messageId: EARS.EntityId; at: number; text: string; done?: true }
  | { type: 'MESSAGE_BLOCK_TEXT_APPENDED'; messageId: EARS.EntityId; blockId: EARS.EntityId; at: number; text: string; done?: true };

type DetailShape = {
  data: DetailRootData;
  reports: DetailReport;
  states: {
    closed: {};
    open: {
      data: DetailOpenData;
    };
  };
};

function detailStart(threadId: string): DetailOpenData {
  return {
    detailThreadId: threadId,
    view: {
      ...defaultViewThread,
      id: threadId as ThreadEntity['id'],
    },
    detailMessageIds: [],
    messageContents: {},
    messageStreams: {},
    messageBlockStreams: {},
    messageViews: [],
    linkSave: null,
    linkRefusal: null,
    serverDetail: undefined,
    heldDetail: false,
  };
}

function headerOf(view: { id?: string; topic?: string; pinned?: boolean; archived?: boolean }): DetailHeader {
  return {
    id: view.id ?? '',
    topic: view.topic ?? '',
    pinned: !!view.pinned,
    archived: !!view.archived,
  };
}

type ApplyDetailResult =
  | { readonly at: 'closed' }
  | { readonly at?: never; readonly data: Partial<DetailOpenData> };

function applyServerDetail(
  data: Read<DetailOpenData>,
  detail: ThreadDetailView | null,
  report: (event: DetailReport) => void,
): ApplyDetailResult {
  if (detail === null) {
    report({ type: 'DETAIL_GONE' });
    return { at: 'closed' };
  }
  const { messageIds, ...fields } = detail;
  const nextIds = messageIds as string[];
  const pruned = pruneMessageStore(data.messageContents, data.messageStreams, data.messageBlockStreams, nextIds);
  const nextView: ThreadViewData = {
    ...(data.view as ThreadViewData),
    ...fields,
    id: detail.id,
    messages: messagesOf(pruned.messageContents, pruned.messageStreams, pruned.messageBlockStreams, nextIds),
  };
  const nextHeader = headerOf(nextView);
  if (
    nextHeader.id !== (data.view.id ?? '')
    || nextHeader.topic !== (data.view.topic ?? '')
    || nextHeader.pinned !== !!data.view.pinned
    || nextHeader.archived !== !!data.view.archived
  ) {
    report({ type: 'DETAIL_HEADER_UPDATED', header: nextHeader });
  }
  return {
    data: {
      serverDetail: detail,
      heldDetail: false,
      detailMessageIds: [...nextIds],
      ...pruned,
      view: nextView,
    },
  };
}

export const threadsDetailState = state<DetailShape, DetailEvent>()({
  initial: 'closed',
  data: {
    writesLocked: false,
  },
  on: {
    OPEN_DETAIL: ({ threadId }) => ({
      at: 'open',
      data: detailStart(threadId),
    }),
    CLOSE_DETAIL: () => ({ at: 'closed' }),
    SET_WRITES_LOCKED: ({ locked }) => ({ data: { writesLocked: locked } }),
  },
  states: {
    closed: {},
    open: {
      data: detailStart(''),
      follows: (follow) => ({
        detail: follow('threads', 'detail', {
          from: ['detailThreadId'],
          args: ({ detailThreadId }) => (detailThreadId ? { id: detailThreadId } : false),
          updated: (update, { data, report }) => {
            if (!update.ok) return;
            const detail = update.value as ThreadDetailView | null;
            if (data.writesLocked) {
              return { data: { serverDetail: detail, heldDetail: true } };
            }
            return applyServerDetail(data, detail, report);
          },
        }),
        detailMessages: follow('threads', 'message', {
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
                view: {
                  ...(data.view as ThreadViewData),
                  messages: messagesOf(next.messageContents, next.messageStreams, next.messageBlockStreams, data.detailMessageIds),
                },
              },
            };
          },
        }),
      }),
      on: {
        SET_WRITES_LOCKED: ({ locked, refused }, { data, report }) => {
          if (locked) return { data: { writesLocked: true } };
          if ((data.heldDetail || refused) && data.serverDetail !== undefined) {
            const applied = applyServerDetail(data, data.serverDetail as ThreadDetailView | null, report);
            if (applied.at === 'closed') {
              return { at: 'closed', data: { writesLocked: false } };
            }
            return { data: { ...applied.data, writesLocked: false } };
          }
          return { data: { writesLocked: false, heldDetail: false } };
        },
        OPTIMISTIC_FIELD: ({ threadId, key, value }, { data, report }) => {
          if (data.view.id !== threadId) return;
          const nextView = { ...(data.view as ThreadViewData), [key]: value };
          if (key === 'topic' || key === 'pinned' || key === 'archived') {
            report({ type: 'DETAIL_HEADER_UPDATED', header: headerOf(nextView) });
          }
          return { data: { view: nextView } };
        },
        LINK_SETTLED: ({ key, ok, error }, { data }) => {
          if (data.linkSave !== key) return;
          return { data: { linkSave: null, linkRefusal: ok ? null : (error ?? null) } };
        },
        UPDATE_THREAD_FIELD: ({ key, value }, { data, report }) => {
          const writeKey = freshKey();
          const { messages: _messages, linkedThreads: _linkedThreads, ...rest } = data.view;
          const nextView = { ...(data.view as ThreadViewData), [key]: value };
          report({
            type: 'DETAIL_FIELD_WRITE',
            writeKey,
            threadId: data.view.id,
            key,
            value,
            patch: { ...rest, [key]: value } as Partial<ThreadListItem>,
          });
          return {
            data: {
              view: nextView,
              ...(key === 'linkedThreads' ? { linkSave: writeKey, linkRefusal: null } : {}),
            },
          };
        },
        MESSAGE_TEXT_APPENDED: (ev, { data }) => {
          const { [ev.messageId]: held, ...others } = data.messageStreams;
          if (ev.done) {
            if (!held) return;
            const completed = finishedRun(held, ev);
            const messageStreams = completed ? { ...others, [ev.messageId]: completed } : others;
            return {
              data: {
                messageStreams,
                view: {
                  ...(data.view as ThreadViewData),
                  messages: messagesOf(data.messageContents, messageStreams, data.messageBlockStreams, data.detailMessageIds),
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
              view: {
                ...(data.view as ThreadViewData),
                messages: messagesOf(data.messageContents, messageStreams, data.messageBlockStreams, data.detailMessageIds),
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
                view: {
                  ...(data.view as ThreadViewData),
                  messages: messagesOf(data.messageContents, data.messageStreams, others, data.detailMessageIds),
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
              view: {
                ...(data.view as ThreadViewData),
                messages: messagesOf(data.messageContents, data.messageStreams, messageBlockStreams, data.detailMessageIds),
              },
            },
          };
        },
      },
    },
  },
});
