import { cancelPendingControlRequest, cancelPendingElicitation, type PendingControlRequest } from './_helpers/thread-context.ts';
/**
 * CC: Reconcile State — clears stale Claude Code run-state left over from a previous process.
 *
 * CLI query handles live in a module-level Map (handle-store.ts) — i.e.
 * process-memory only — so after the BE restarts, every thread whose
 * `context.claudeCode.isRunning === true` is stale by definition.
 *
 * Without this:
 *   - chat.ts keeps queueing every new user message against the phantom
 *     "running" turn and the queue never drains.
 *   - The FE initialises chatStates from the thread entity, so the chat panel
 *     shows "working" indefinitely after a crash mid-turn.
 *
 * Runs on flow entry before keepAlive.
 */

import type { ActionMeta } from '@apackdev/sdk/build';
import type { EntityId, Services } from '#generated/services.ts';
import type { ToolActivityEntry } from './_helpers/tool-activity-types.ts';

function retirePrintActivity(services: Services, threadId: EntityId, pending: PendingControlRequest) {
  const messages = services.repository.chatQueries;
  let activityMessage = pending.activityMessageId;
  if (!activityMessage) {
    // Earlier packs did not save the activity message ID. Only use the immediate predecessor of the approval.
    const ids = messages.chatPage(threadId, 16)?.messageIds ?? [];
    const index = ids.indexOf(pending.approvalMessageId as EntityId);
    if (index > 0) activityMessage = ids[index - 1];
  }
  if (!activityMessage || !messages.hasMessageInThread(activityMessage, threadId)) return;
  const message = messages.messageById(activityMessage);
  const block = message?.blocks?.find(block => block.type === 'tool-activity' && block.props.state === 'awaiting-response');
  if (!message || !block) return;
  const { entries, ...props } = block.props as { entries?: ToolActivityEntry[]; [key: string]: unknown };
  if (!pending.activityMessageId && !entries?.some(entry => entry.tool === pending.toolName && entry.status === 'running')) return;
  // On a tool-only turn the assistant row can still contain the empty writer's placeholder.
  // Read the assembled text so durable reply segments and native text records stay intact.
  if (message.sender === 'assistant' && message.text === 'Thinking…' && message.responseTimestamp === undefined
    && !message.context?.claudeNativeMessages && !message.context?.claudeStreamCompletedRecord) {
    services.chat.updateMessageState(activityMessage, { text: '' });
  }
  for (const entry of entries ?? []) {
    if (entry.status === 'running') services.chat.updateMessageToolEntry(block.id, { ...entry, status: 'interrupted' });
  }
  services.chat.updateMessageBlock(activityMessage, { type: block.type, props: { ...props, state: 'done' } }, block.id);
  services.chat.compactMessageBlock(block.id);
}

export const meta: ActionMeta = {
  label: 'CC: Reconcile State',
  description: 'Clears stale Claude Code run-state left over from a previous process.',
  category: 'claude-code',
  input: {},
};

export async function action(_params: Record<string, any>, services: Services) {
  const threads = (services.repository.threadQueries as any).allUnfiltered() as any[];
  let threadsFixed = 0;
  let artifactsFixed = 0;

  for (const thread of threads) {
    const cc = thread.context?.claudeCode;
    const isPaused = thread.chatState === 'paused';
    const pending = cc?.pendingControlRequest;
    const native = pending?.nativeTerminal;
    const terminal = native ? services.cli.claudeCode.getNativeTerminal(thread.id)?.state : undefined;
    const liveNativeDecision = native && terminal?.status === 'live'
      && terminal.ownerId === native.ownerId && terminal.sessionId === native.sessionId;
    const elicitation = cc?.pendingElicitation;
    const owner = elicitation || pending && !native ? services.cli.claudeCode.getConversation(thread.id)?.owner : undefined;
    const livePrintDecision = pending && !native && owner?.hasPendingToolApproval(pending.requestId);
    const liveElicitation = elicitation && owner?.handle.pid === elicitation.ownerPid
      && owner?.hasPendingElicitation(elicitation.requestId);
    if (elicitation && !liveElicitation) cancelPendingElicitation(services, thread.id, elicitation.requestId);
    if (liveElicitation || liveNativeDecision || livePrintDecision) continue;

    if (pending) {
      if (!native) retirePrintActivity(services, thread.id, pending);
      const answered = !native && services.repository.chatQueries.messageById(pending.approvalMessageId)?.responseTimestamp;
      if (!answered) cancelPendingControlRequest(services, thread.id, pending.requestId);
    }
    const staleChatState = thread.chatState === 'working' || isPaused && (!!pending || !!elicitation);
    const idleAfterReconcile = staleChatState || thread.chatState === 'idle';
    const staleContextChatState = idleAfterReconcile && (cc?.chatState === 'working' || cc?.chatState === 'paused');
    const needsContextRepair = cc && (
      cc.pendingElicitation !== undefined ||
      cc.isRunning === true ||
      cc.autoAcceptEdits !== undefined ||
      cc.queuedMessage !== undefined ||
      pending !== undefined ||
      staleContextChatState
    );

    // The session card keeps a separate copy of the run state. Also repair cards left behind by an older startup.
    if (cc && idleAfterReconcile) {
      const artifact = services.repository.chatCommands.findArtifactByType(thread.id, 'claude-session');
      const content = artifact?.content as { chatState?: string } | undefined;
      if (artifact && (content?.chatState === 'working' || content?.chatState === 'paused')) {
        services.repository.chatCommands.updateArtifact(artifact.id, { content: { ...content, chatState: 'idle' } });
        artifactsFixed++;
      }
    }

    if (!needsContextRepair && !staleChatState) continue;
    const updates: Record<string, any> = {};
    if (needsContextRepair) {
      const nextCc = {
        ...cc,
        isRunning: false,
        pendingElicitation: undefined,
        autoAcceptEdits: undefined,
        queuedMessage: undefined,
        pendingControlRequest: undefined,
        ...(idleAfterReconcile && { chatState: 'idle' }),
      };
      updates.context = { ...thread.context, claudeCode: nextCc };
    }
    if (staleChatState) updates.chatState = 'idle';
    services.repository.threadCommands.update(thread.id, updates);
    threadsFixed++;
  }

  if (threadsFixed || artifactsFixed) {
    services.logger.info(`[claude-code] Reconciled stale state (threads=${threadsFixed}, artifacts=${artifactsFixed})`);
  }

  return { success: true, threadsFixed, artifactsFixed };
}
