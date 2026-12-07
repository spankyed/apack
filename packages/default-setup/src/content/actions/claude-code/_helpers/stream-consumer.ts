import { isClaudeCompactionUuid, readClaudeCompactionSummaryUuid } from '../../../../features/code/common/native-compaction.ts';
import { createClaudeStreamReconciler } from './stream-reconciliation.ts';
import { projectClaudeUiLog } from './native-ui-log.ts';
import { presentMcpElicitation } from './mcp-elicitation.ts';
import { createClaudeNativeMessageTracker } from './native-assistant-messages.ts';
import { projectClaudeInputReplay } from './native-input-replay.ts';
import type { ClaudeNestedActivity } from '#features/code/be/services/claude-code/nested-activity.ts';
import type { ClaudeConversationTurn } from '#features/code/be/services/claude-code/conversation.ts';
/**
 * Stream consumer — fire-and-forget async function that owns the `for await`
 * loop over a Claude Code CLI handle's event stream.
 *
 * Extracted from `chat.ts` so the chat action can return immediately after
 * starting the query. This function runs detached from the action lifecycle:
 * it processes all stream events, handles control_requests, and finalises
 * writers.
 *
 * Side effects are split between this consumer (ordering-critical state) and
 * flow actions (async-safe UI/artifact updates):
 * - Consumer: persistClaudeState, setRunning, writer/toolActivity, clearHandle,
 *   dequeueMessage → replayQueuedMessage (dequeue before setRunning to avoid race)
 * - Flow actions: updateClaudeState, diff artifact
 *   (triggered via cc.stream.* brain events → on() listeners in the flow)
 *
 * Error boundary: the entire body is wrapped in try/catch. Errors never
 * escape — the catch block logs, finalises writers, clears the handle, and
 * emits cc.stream.completed so the flow's Turn Completed action can clean up.
 */

import { parseClaudeStatus } from '../../../../extensions/blocks/display/native-status-text.ts';
import type { Services, EntityId } from '#generated/services.ts';
import { isPlanFileWrite, DONT_BYPASS } from './auto-approve.ts';
import { createStreamWriter } from './stream-writer.ts';
import { createToolActivityWriter } from './tool-activity-writer.ts';
import { createThinkingWriter } from './thinking-writer.ts';
import { createPlanDraft } from './plan-artifact.ts';
import { parseExitPlanModeInput, buildPlanApprovalContext } from './plan-approval.ts';
import { parseAskUserQuestionInput } from './ask-user-question.ts';
import { getClaudeState, persistClaudeState, cancelPendingElicitation, cancelPendingControlRequest, setRunning, dequeueMessage, updateClaudeState, updateChatState, extractStaleSessionId, markSessionBroken, type QueuedMessage } from './thread-context.ts';
import { refreshThreadContextUsage } from './context-usage.ts';

/** Tools whose execution mutates files and should roll up into a diff artifact. */
const FILE_MUTATION_TOOLS = new Set(['Write', 'Edit', 'NotebookEdit']);

/**
 * Sum per-model costUSD from the CLI's modelUsage map.
 * Falls back to 0 when the field is absent or malformed.
 */
function sumModelUsageCost(modelUsage: Record<string, any> | undefined): number {
  if (!modelUsage || typeof modelUsage !== 'object') return 0;
  let total = 0;
  for (const entry of Object.values(modelUsage)) {
    if (entry && typeof entry.costUSD === 'number') total += entry.costUSD;
  }
  return total;
}

export interface ConsumerContext {
  services: Services;
  threadId: EntityId;
  /** Original user message text — passed to cc.stream.completed for diff title. */
  text: string;
  phase?: string;
  /** The app's user message entity ID — used to store the CLI's user message UUID. */
  userMessageId?: string;
  /** Full input text, including app-injected bootstrap/reference context. */
  submittedPrompt?: string;
  nativeInputId?: string;
  // ── Resume diagnostics (for error logging) ──
  resumeSessionId?: string;
  sessionCwd?: string;
  /** True when forkFrom or revertTo was set on this turn. */
  isFork?: boolean;
  /** The --resume-session-at value when reverting. */
  revertCliUuid?: string;
  /** The --resume-session-at value when forking. */
  forkCliUuid?: string;
  /** Whether this turn was invoked with --worktree. */
  useWorktree?: boolean;
  persistent?: boolean;
  costBaseline?: number;
  activity?: ClaudeNestedActivity;
}

export interface ConsumerWriters {
  writer: ReturnType<typeof createStreamWriter>;
  toolActivity: ReturnType<typeof createToolActivityWriter>;
  thinking: ReturnType<typeof createThinkingWriter>;
  messageId: EntityId;
}

/** Map one owned native input/autonomous turn into app writers and persistence. */
export async function consumeConversationTurn(turn: ClaudeConversationTurn, ctx: ConsumerContext, initial?: ConsumerWriters): Promise<void> {
  const { services, threadId } = ctx;
  if (turn.stopped) {
    if (initial) {
      initial.thinking.finalise();
      initial.toolActivity.finalise('done');
      initial.writer.finalize(initial.writer.text || 'Claude Code stopped.');
    }
    return;
  }
  const messageId = initial?.messageId ?? services.chat.sendBlockMessage({ threadId, text: 'Thinking…', blocks: [], forkable: false }).messageId as EntityId;
  const thinking = initial?.thinking ?? createThinkingWriter(services, messageId);
  const writers = initial ?? { messageId, thinking,
    writer: createStreamWriter(services, messageId),
    toolActivity: createToolActivityWriter(services, messageId, { phase: ctx.phase }),
  };
  services.cli.claudeCode.storeHandle(threadId, turn.handle);
  setRunning(services, threadId, true);
  updateChatState(services, threadId, 'working');
  await consumeStream(turn.handle, { ...ctx, persistent: true, get costBaseline() { return turn.costBaseline; }, activity: turn.activity, nativeInputId: turn.inputId }, writers);
}

/**
 * Consume the CLI event stream in the background. The chat action calls this
 * without awaiting it, so the action returns immediately while this function
 * continues processing events.
 */
export async function consumeStream(
  handle: any,
  ctx: ConsumerContext & { activity: ClaudeNestedActivity },
  initialWriters: ConsumerWriters,
): Promise<void> {
  const { services, threadId, text } = ctx;
  let phase = ctx.phase;
  const log = services.logger;

  // True when this consumer still owns the thread's handle slot. False after
  // killTurn() cleared it, or after any caller stored a replacement handle.
  // When false, we must not call clearHandle / persistClaudeState / emit
  // cc.stream.completed — those belong to whoever owns the slot now.
  const stillCurrent = () => ctx.persistent
    ? services.cli.claudeCode.isCurrentTurn(threadId, handle)
    : services.cli.claudeCode.getHandle(threadId) === handle;

  let currentMessageId: EntityId = initialWriters.messageId;
  let writer = initialWriters.writer;
  let toolActivity = initialWriters.toolActivity;
  let thinking = initialWriters.thinking;
  let currentMessageHasCliUuid = false;
  let currentMessageCliUuid: string | undefined;
  const reconciliation = createClaudeStreamReconciler();
  let streamApiMessageId: string | undefined;
  let nativeMessages = createClaudeNativeMessageTracker({ completePartial: true });
  let nativeSessionId = ctx.resumeSessionId;
  const nativeLogIds = new Set<string>();
  let compactBoundary: { uuid: string; sessionId: string; summaryUuid?: string } | undefined;
  let recordedCompactions: Set<string> | undefined;
  const printToolCalls = new Map<string, { uuid: string; sessionId: string; mcp: boolean }>();
  const activity = ctx.activity;
  let nestedToolCount = 0;
  let nestedToolErrors = false;
  let priorSegmentToolCount = 0;
  let priorSegmentsHadToolErrors = false;

  /** Idempotent — safe to call from every finalization path. */
  const finaliseThinking = () => { if (thinking.isStreaming) thinking.finalise(); };

  /**
   * Finalises whatever this turn is holding, once — and it is called from one `finally`, so **every** way
   * out of the stream passes through it.
   *
   * **A writer's lifetime was bound to nothing.** Three of them lived in these bindings and were finalised
   * by convention at a dozen call sites, and the ones that mattered most were missed: the superseded
   * branch below returns without finalising the stream writer, and it is reached by every `killTurn`
   * caller — the user stopping a turn, a denied permission, a new message while parked on a prompt, revert
   * and summarize. What that left was a message marked complete with a tail up to a commit old, and a
   * writer whose timer fired afterwards and wrote the row again with no `responseTimestamp`.
   *
   * So the turn owns them and the `finally` releases them, which is this repo's shape for anything with a
   * lifetime — `dev-hold.ts`'s one cleanup promise, `holdExclusiveLock`, the shutdown hooks. The explicit
   * finalise calls stay where they are, because they pass text this cannot know (a warning replacing the
   * reply, a paused turn's partial); this guarantees that *something* finalised, and every writer's
   * finalise is idempotent so the backstop is free.
   *
   * It reads the bindings rather than closing over their values, because `splitMessage` replaces all three
   * mid-stream and the ones to release are whichever are current.
   */
  let released = false;
  const releaseWriters = () => {
    if (released) return;
    released = true;
    // **One `try` each, because they are three independent releases.** Wrapped together, a throw in the
    // first skipped the other two — and the stream writer going unfinalised is the precise failure this
    // backstop exists to prevent, so a single `catch` turned one error into the bug it was guarding.
    for (const release of [
      () => finaliseThinking(),
      () => toolActivity.finalise(toolActivity.entries.some(e => e.status === 'error') ? 'error' : 'done'),
      () => writer.finalize(),
    ]) {
      // A release that throws must not replace whatever ended the turn
      try { release(); } catch (releaseErr: any) {
        log.warn('releasing one of the turn\'s writers failed', { error: releaseErr?.message ?? String(releaseErr) });
      }
    }
  };

  // Set by the control_request handler after a user-interactive flow.
  // The next `message_start` will split into a new message.
  let splitOnNextMessageStart = false;

  // Track file-mutation paths across all messages for the diff artifact.
  const mutatedPathsSet = new Set<string>();
  const mutatedPaths: string[] = [];

  function collectNestedAccounting(): void {
    const nested = activity.takeAccounting();
    nestedToolCount += nested.toolCallCount;
    nestedToolErrors ||= nested.hadErrors;
    for (const path of nested.mutatedPaths) {
      if (!mutatedPathsSet.has(path)) { mutatedPathsSet.add(path); mutatedPaths.push(path); }
    }
  }


  // Track whether we've captured the CLI's user message UUID for this turn.
  // The first `user` event echoes the prompt with the UUID the CLI assigned.
  let userUuidTracked = false;

  // Extracted from the `result` line directly — survives even if handle.result
  // rejects (error subtypes like error_during_execution).
  let resultFromLine: { sessionId: string; text: string; totalCostUsd: number; sessionCostUsd?: number; durationMs: number; subtype?: string; isError?: boolean; errors?: string[] } | undefined;

  /** Finalize the current message and create a new "Thinking…" placeholder. */
  function splitMessage() {
    // The blocks reach their final state before the message is marked complete. A window drops its live view
    // of a message on the response timestamp and falls back to the row, so the row has to already hold the
    // finished block — and with growth written on the row interval, what it holds otherwise is up to one
    // interval stale.
    finaliseThinking();
    const segmentHadErrors = toolActivity.entries.some(e => e.status === 'error');
    priorSegmentToolCount += toolActivity.entries.length;
    priorSegmentsHadToolErrors ||= segmentHadErrors;
    toolActivity.finalise(segmentHadErrors ? 'error' : 'done');
    writer.finalize(writer.text);
    services.chat.updateMessageState(currentMessageId as any, { forkable: currentMessageHasCliUuid } as any);

    const msg = services.chat.sendBlockMessage({ threadId, text: 'Thinking…', blocks: [], forkable: false });
    log.debug('message split', { previousId: currentMessageId, nextId: msg.messageId });
    const newThinking = createThinkingWriter(services, msg.messageId as EntityId);
    return {
      currentMessageId: msg.messageId as EntityId,
      writer: createStreamWriter(services, msg.messageId as EntityId),
      toolActivity: createToolActivityWriter(services, msg.messageId as EntityId, { phase }),
      thinking: newThinking,
      currentMessageHasCliUuid: false,
    };
  }

  const ownedElicitations = new Set<string>();
  function finalizePausedText() {
    const hasOutput = writer.text || thinking.hasContent || toolActivity.entries.length;
    writer.finalize(hasOutput ? writer.text : 'Claude Code stopped.');
  }

  function publishCompaction(summaryText?: string) {
    const boundary = compactBoundary;
    compactBoundary = undefined;
    if (!boundary) return;
    const { uuid, sessionId, summaryUuid } = boundary;
    const key = (id: string) => JSON.stringify([sessionId, id]);
    recordedCompactions ??= new Set((services.repository.chatQueries.threadData(threadId)?.messages ?? [])
      .flatMap(({ context }) => {
        if (!context?.claudeNativeCompaction || typeof context.cliUuid !== 'string') return [];
        const native = context.claudeTerminalMessage;
        return native && typeof native === 'object' && 'sessionId' in native && native.sessionId === sessionId
          ? [key(context.cliUuid)] : [];
      }));
    const newBoundary = !recordedCompactions.has(key(uuid));
    const newSummary = summaryUuid && summaryText && !recordedCompactions.has(key(summaryUuid));
    if (!newBoundary && !newSummary) return;

    const boundaryContext = {
      cliUuid: uuid,
      claudeTerminalMessage: { uuid, sessionId },
      claudeNativeCompaction: 'boundary',
      ...(summaryUuid ? { claudeNativeCompactionSummaryUuid: summaryUuid } : {}),
    };
    const label = 'Conversation compacted';
    if (newBoundary) {
      if (!writer.text && !thinking.hasContent && !toolActivity.entries.length && !currentMessageHasCliUuid) {
        // The empty reply placeholder becomes the divider. The post-compaction response gets its own writer.
        writer.finalize(label);
        services.chat.updateMessageState(currentMessageId, { sender: 'system', forkable: false, context: boundaryContext });
      } else {
        services.repository.chatCommands.addMessage({ threadId, sender: 'system', text: label, forkable: false, context: boundaryContext });
      }
      recordedCompactions.add(key(uuid));
    }
    if (newSummary && summaryUuid && summaryText) {
      services.repository.chatCommands.addMessage({
        threadId, sender: 'system', text: summaryText, forkable: false,
        context: { cliUuid: summaryUuid, claudeTerminalMessage: { uuid: summaryUuid, sessionId },
          claudeNativeCompaction: 'summary', claudeNativeCompactionAnchor: uuid },
      });
      recordedCompactions.add(key(summaryUuid));
    }

    splitOnNextMessageStart = false;
    currentMessageCliUuid = undefined;
    streamApiMessageId = undefined;
    nativeMessages = createClaudeNativeMessageTracker({ completePartial: true });
    ({ currentMessageId, writer, toolActivity, thinking, currentMessageHasCliUuid } = splitMessage());
  }

  try {
    // ─── Drain the event stream ──────────────────────────────────────────
    let eventCount = 0;
    for await (const ev of handle.events) {
      if (!stillCurrent()) throw new Error('Claude turn was superseded');
      const line = ev as any;
      eventCount++;

      if (eventCount <= 5 || eventCount % 20 === 0) {
        log.debug('stream event', { n: eventCount, type: typeof line?.type === 'string' ? line.type.slice(0,64) : 'unknown' });
      }
      if (line.type === 'stream_event' && !line.parent_tool_use_id && line.event?.type === 'message_start') streamApiMessageId = typeof line.event.message?.id === 'string' ? line.event.message.id : undefined;
      if (line.type === 'conversation_reset') { reconciliation.clear(); printToolCalls.clear(); streamApiMessageId = undefined; }
      const mismatch = reconciliation.observe(line);
      if (mismatch) {
        log.warn('Claude stream reconciliation', { kind: mismatch.kind });
        if (mismatch.kind === 'conflict') {
          services.chat.updateMessageState(currentMessageId, {context:{claudeStreamReconciliation:{kind:'conflict',apiMessageId:mismatch.apiMessageId}}});
          services.chat.sendSystemMessage({threadId,text:'Claude response display is inconsistent with its completed native message. Partial output is preserved; review the native transcript before relying on it.'});
        }
      }

      // Split into a new message after approval/question answer — but only
      // when the CLI actually starts a new assistant message turn, not on
      // intermediate events (tool results, text deltas) that may arrive
      // between the approval and the stream resuming.
      const isMessageStart = line.type === 'assistant' || (line.type === 'stream_event' && (line as any).event?.type === 'message_start');
      if (compactBoundary && (isMessageStart || line.type === 'result')) publishCompaction();
      if (splitOnNextMessageStart && isMessageStart) {
        splitOnNextMessageStart = false;
        nativeMessages = createClaudeNativeMessageTracker({ completePartial: true });
        currentMessageCliUuid = undefined;
        ({ currentMessageId, writer, toolActivity, thinking, currentMessageHasCliUuid } = splitMessage());
      }

      // First `system/init` event carries sessionId/model/cwd.
      if (line.type === 'system' && line.subtype === 'init') {
        if (line.session_id) {
          nativeSessionId = line.session_id;
          if (ctx.userMessageId && ctx.nativeInputId && !userUuidTracked) {
            const message = services.repository.chatQueries.messageById(ctx.userMessageId as EntityId);
            // The journal may keep an input even if Pause cancels its stream before the replay acknowledgement.
            if (message?.sender === 'user' && !message.context?.cliUuid) {
              services.chat.updateMessageState(ctx.userMessageId as EntityId, { context: {
                ...message.context, claudeNativePendingPrintInput: { uuid: ctx.nativeInputId, sessionId: line.session_id },
              } });
            }
          }
          log.debug('[stream] persisting sessionId from system/init', {
            threadId, sessionId: line.session_id, cwd: line.cwd || 'NONE',
          });
          const nativeLaunch = await services.cli.claudeCode.getNativeLaunch(threadId);
          if (!stillCurrent()) throw new Error('Claude turn was superseded');
          persistClaudeState(services, threadId, {
            sessionId: line.session_id,
            nativeLaunch: nativeLaunch?.sessionId === line.session_id ? nativeLaunch : undefined,
            lastTurnAt: Date.now(),
            cwd: line.cwd || undefined,
            sessionWorktree: ctx.useWorktree ?? false,
          });
        }
        services.emitter.tell({ role: 'brain' }, { type: 'TRIGGER_BRAIN_EVENT', 
          eventType: 'cc.stream.started',
          payload: {
            threadId,
            sessionId: line.session_id || '',
            model: line.model || '',
            cwd: line.cwd || '',
          },
        });
        continue;
      }

      if (line.type === 'system' && line.subtype === 'compact_boundary') {
        if (nativeSessionId && line.session_id === nativeSessionId && isClaudeCompactionUuid(line.uuid)
          && !line.parent_tool_use_id && line.isReplay !== true && line.uuid !== compactBoundary?.uuid) {
          publishCompaction();
          compactBoundary = { uuid: line.uuid, sessionId: nativeSessionId, summaryUuid: readClaudeCompactionSummaryUuid(line.compact_metadata) };
        }
        continue;
      }

      if (line.type === 'user' && line.isSynthetic === true && !line.parent_tool_use_id && line.isReplay !== true
        && compactBoundary?.summaryUuid && line.uuid === compactBoundary.summaryUuid && line.session_id === compactBoundary.sessionId) {
        const content = line.message?.content;
        const text = typeof content === 'string' ? content : Array.isArray(content)
          ? content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
          : '';
        if (text.trim()) publishCompaction(text);
        continue;
      }

      if (line.type === 'system' && line.subtype === 'ui_log') {
        const notice = projectClaudeUiLog(line, nativeSessionId);
        if (notice) {
          const key = JSON.stringify([notice.sessionId, notice.uuid]);
          if (!nativeLogIds.has(key)) {
            const message = services.chat.sendSystemMessage({ threadId, text: notice.text });
            services.chat.updateMessageState(message.messageId, { text: notice.text, context: {
              cliUuid: notice.uuid, claudeNativeLog: { uuid: notice.uuid, sessionId: notice.sessionId, plugin: notice.plugin },
            } });
            nativeLogIds.add(key);
          }
        }
        continue;
      }

      if (line.type === 'stream_event') {
        const evt = (line as any).event;

        // New text content block starting after prior text → inject separator
        // so successive assistant segments don't concatenate without whitespace.
        if (evt?.type === 'content_block_start' && evt?.content_block?.type === 'text') {
          if (writer.text) {
            writer.push('\n');
          }
        }

        // Anthropic text deltas.
        const delta = evt?.delta;

        // Extended thinking deltas — accumulate into the thinking writer.
        if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
          // Clear the "Thinking…" placeholder text on the first thinking delta
          // so only the thinking block is visible, not redundant text below it.
          //
          // **Only while the reply is still empty.** A write of `text` replaces the field and drops the
          // segments the stream writer has appended to it, and the writer goes on counting from the offset
          // it thinks the row holds — so clearing after any reply text has arrived loses it and puts the
          // rest at an offset the row no longer has. Whole-field writes used to heal that by rewriting
          // everything; appends do not. Thinking precedes text within a message, so this is a guard against
          // an ordering rather than a case anyone has seen
          if (!thinking.hasContent && !writer.text) {
            services.chat.updateMessageState(currentMessageId as any, { text: '' });
          }
          thinking.push(delta.thinking);
          continue;
        }

        if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
          // Finalize thinking when the first text delta arrives.
          finaliseThinking();
          writer.push(delta.text);
          continue;
        }
      }

      if (line.type === 'assistant') {
        // Track the CLI's message UUID so revert can use --resume-session-at.
        if (line.uuid) {
          currentMessageCliUuid = line.uuid;
          currentMessageHasCliUuid = true;
        }
        const blocks = line.message?.content || [];
        const nativeThinking = blocks.filter((block: { type?: string; thinking?: unknown }) => block?.type === 'thinking' && typeof block.thinking === 'string');
        if (nativeThinking.length) thinking.acceptNativeMessage({
          uuid: nativeThinking.length === 1 ? line.uuid : undefined,
          sessionId: line.session_id || nativeSessionId,
          apiMessageId: line.message?.id,
          text: nativeThinking.map((block: { thinking: string }) => block.thinking).join('\n\n'),
          signature: nativeThinking.length === 1 ? nativeThinking[0].signature : undefined,
          parentToolUseId: line.parent_tool_use_id,
        });
        for (const block of blocks) {
          if (block?.type === 'tool_use') {
            if (block.name === 'ExitPlanMode') continue;
            let nativeCall: { uuid: string; sessionId: string } | undefined;
            if (!line.isReplay && !line.parent_tool_use_id && typeof block.name === 'string' &&
                (!block.name.startsWith('mcp__') || handle.mcpApps) &&
                typeof block.id === 'string' && block.id.length > 0 && block.id.length <= 256 &&
                typeof line.uuid === 'string' && typeof line.session_id === 'string') {
              const mcp = block.name.startsWith('mcp__');
              const source = { uuid: line.uuid, sessionId: line.session_id };
              printToolCalls.set(block.id, { ...source, mcp });
              if (!mcp) nativeCall = source;
              if (printToolCalls.size > 256) printToolCalls.delete(printToolCalls.keys().next().value!);
            }

            // Finalize thinking and hand blocks ownership to tool-activity.
            finaliseThinking();
            writer.flush();
            const summary = block.input ? shortenInput(block.input) : '';
            const toolId = block.id || `tu-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            toolActivity.append({
              id: toolId,
              tool: block.name,
              summary,
              status: 'running',
              ...(nativeCall && { nativeCall }),
              details: { input: block.input },
            });
            {
              const target = toolActivity;
              activity.register(toolId, event => {
                const nested = event as any;
                if (nested.type === 'system' && nested.subtype === 'task_notification' && nested.handback_report) {
                  const reports = target.entries.find(entry => entry.id === toolId)?.handbacks ?? [];
                  target.update(toolId, { handbacks: [...reports, { taskId: nested.task_id, ...(nested.run_id ? { runId: nested.run_id } : {}), text: nested.handback_report.text, ...(typeof nested.handback_report.warning === 'string' ? { warning: nested.handback_report.warning } : {}) }] });
                  target.flush();
                  return;
                }
                if (!Array.isArray(nested.message?.content)) return;
                const parts: string[] = [];
                for (const block of nested.message.content) {
                  if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
                  else if (block?.type === 'tool_use' && typeof block.name === 'string') {
                    parts.push(`${block.name}: ${block.input && typeof block.input === 'object' ? shortenInput(block.input) : ''}`);
                  } else if (block?.type === 'tool_result') {
                    parts.push(`${block.is_error ? 'Tool error' : 'Tool result'}: ${extractToolResultText(block.content)}`);
                  }
                }
                const content = parts.join('\n').trim();
                if (!content) return;
                const previous = target.entries.find(entry => entry.id === toolId)?.details?.output ?? '';
                const output = `${previous}${previous ? '\n\n' : ''}${content}`;
                target.update(toolId, { outputSummary: 'Subagent activity', details: { output: output.length > 65536 ? `${output.slice(0, 65536)}\n[Subagent activity truncated]` : output } });
                // Flush late output now so teardown cannot leave a pending writer timer.
                target.flush();
              });
            }
            if (FILE_MUTATION_TOOLS.has(block.name) && block.input) {
              const p = (block.input as any).file_path || (block.input as any).path;
              if (typeof p === 'string' && !mutatedPathsSet.has(p)) {
                mutatedPathsSet.add(p);
                mutatedPaths.push(p);
              }
            }
            // Update the thread's recent-tools list (last 3).
            updateClaudeState(services, threadId, (prev) => {
              const recent = (prev.recentTools ?? []).slice(-2);
              recent.push({ name: block.name, summary, at: Date.now() });
              return { recentTools: recent };
            });
          }
        }
        const nativeText = blocks.filter((block: { type?: string; text?: unknown }) => block?.type === 'text' && typeof block.text === 'string').map((block: { text: string }) => block.text).join('\n');
        const projected = nativeMessages.accept(writer.text, {
          uuid: line.uuid,
          sessionId: line.session_id || nativeSessionId,
          apiMessageId: line.message?.id,
          streamApiMessageId,
          text: nativeText,
          parentToolUseId: line.parent_tool_use_id,
        });
        const pendingNative = writer.text.slice(projected.rows.at(-2)?.end ?? 0);
        if (nativeText && !projected.rows.some(row=>row.uuid===line.uuid) && projected.text === writer.text && !pendingNative.endsWith(nativeText)) {
          services.chat.updateMessageState(currentMessageId, {context:{claudeStreamCompletedRecord:{sessionId:line.session_id || nativeSessionId,uuid:line.uuid,apiMessageId:line.message?.id,text:nativeText}}});
        }
        if (projected.text.length > writer.text.length) writer.push(projected.text.slice(writer.text.length));
        if (currentMessageCliUuid || projected.rows.length) services.chat.updateMessageState(currentMessageId as any, {
          context: { ...(currentMessageCliUuid ? { cliUuid: currentMessageCliUuid } : {}), ...(projected.rows.length ? { claudeNativeMessages: projected.rows } : {}) },
        } as any);
        continue;
      }

      if (line.type === 'tool_progress') {
        if (line.tool_use_id && typeof line.elapsed_time_seconds === 'number') {
          toolActivity.update(line.tool_use_id, {
            durationMs: Math.round(line.elapsed_time_seconds * 1000),
          });
        }
        continue;
      }

      if (line.type === 'user') {
        // Tool results also carry user-event UUIDs. Only the native input replay
        // identifies the host prompt's persisted user row for file rewind.
        if (!userUuidTracked && line.isReplay === true && !line.parent_tool_use_id && (!ctx.nativeInputId || line.uuid === ctx.nativeInputId)) {
          if (!ctx.userMessageId) {
            log.warn('input replay without userMessageId — cliUuid tracking skipped', { threadId });
            userUuidTracked = true;
          } else if (line.uuid) {
            const accepted = projectClaudeInputReplay(line.message?.content, ctx.text, ctx.submittedPrompt, { uuid: line.uuid, sessionId: line.session_id || nativeSessionId });
            const context = { ...services.repository.chatQueries.messageById(ctx.userMessageId as EntityId)?.context };
            delete context.claudeNativePendingPrintInput;
            services.chat.updateMessageState(ctx.userMessageId as any, {
              ...(accepted.text !== undefined ? { text: accepted.text } : {}),
              context: { ...context, cliUuid: line.uuid, ...(accepted.claudeNativeUserMessage ? { claudeNativeUserMessage: accepted.claudeNativeUserMessage } : {}), ...(accepted.claudeSubmittedText !== undefined ? { claudeSubmittedText: accepted.claudeSubmittedText } : {}) },
            } as any);
            userUuidTracked = true;
          }
        }
        const content = (line.message as { content?: unknown })?.content;
        if (!Array.isArray(content)) continue;

        for (const block of content) {
          const b = block as { type?: string; tool_use_id?: unknown; content?: unknown; is_error?: unknown };
          if (b?.type !== 'tool_result') continue;
          const toolUseId = b.tool_use_id;
          if (typeof toolUseId !== 'string') continue;

          const resultText = extractToolResultText(b.content);
          const isError = b.is_error === true;
          const displayText = isError ? stripToolUseErrorEnvelope(resultText) : resultText;
          const outputSummary = displayText.length > 120
            ? displayText.slice(0, 117) + '…'
            : displayText;

          const call = printToolCalls.get(toolUseId);
          const nativeResult = !line.isReplay && !line.parent_tool_use_id && call && (!isError || !call.mcp) &&
            call.sessionId === line.session_id && typeof line.uuid === 'string'
            ? { uuid: line.uuid, sessionId: call.sessionId, assistantUuid: call.uuid }
            : undefined;
          toolActivity.update(toolUseId, {
            ...(nativeResult && { nativeResult }),
            status: isError ? 'error' : 'ok',
            outputSummary: outputSummary || undefined,
            details: isError ? { error: displayText } : { output: displayText },
          });

          if (isError) {
            log.warn('tool execution failed', {
              tool_use_id: toolUseId,
              preview: displayText.slice(0, 200),
            });
          }
        }
        continue;
      }

      // ─── Control requests (surfaced by pump) ────────────────────────
      if (line.type === 'control_request') {
        const req = (line as any).request ?? {};
        const requestId = (line as any).request_id ?? '';

        if (req.subtype === 'elicitation') {
          if (presentMcpElicitation(services, threadId, handle, requestId, req)) {
            ownedElicitations.add(requestId);
            splitOnNextMessageStart = true;
            services.emitter.tell({ role: 'brain' }, { type: 'TRIGGER_BRAIN_EVENT', eventType: 'cc.stream.paused', payload: { threadId, toolName: 'MCP input' } });
          }
          continue;
        }

        if (req.subtype === 'request_user_dialog') {
          handle.cancelUserDialog(requestId);
          services.chat.sendBlockMessage({ threadId, text: 'Claude Code requested a dialog that this app cannot display. The request was cancelled.', blocks: [], forkable: false });
          continue;
        }

        // Reject malformed requests missing a tool name.
        if (!req.tool_name) {
          log.warn('control_request missing tool_name, denying', { requestId });
          handle.respond(requestId, { behavior: 'deny', message: 'Invalid request: missing tool_name' });
          continue;
        }

        const hookAsked = req.subtype === 'can_use_tool' && req.decision_reason_type === 'hook';
        const canAutoApprove = req.subtype === 'can_use_tool' && !hookAsked;

        // Auto-approve plan-file writes during plan phase.
        if (canAutoApprove && phase === 'Plan' && isPlanFileWrite(req.tool_name, req.input)) {
          log.debug('auto-approved plan-file write', { tool: req.tool_name });
          handle.respond(requestId, { behavior: 'allow', updatedInput: req.input });
          continue;
        }

        // The saved mode comes from a native acknowledgement. An unset mode cannot authorize an edit.
        const ccState = getClaudeState(services, threadId as string);
        const permMode = ccState?.permissionMode;

        // Auto-approve tool requests when bypass mode is active (mid-turn aware).
        // Exclude interaction-point tools that aren't permission prompts.
        if (canAutoApprove && !DONT_BYPASS.has(req.tool_name) && permMode === 'bypassPermissions') {
          log.debug('bypass: auto-approved tool', { tool: req.tool_name });
          handle.respond(requestId, { behavior: 'allow', updatedInput: req.input });
          continue;
        }

        // Auto-approve file edits when permission mode is 'acceptEdits'
        // (the "Auto" toggle) OR the user opted in mid-turn.
        if (canAutoApprove && FILE_MUTATION_TOOLS.has(req.tool_name)) {
          if (ccState?.autoAcceptEdits || permMode === 'acceptEdits') {
            log.debug('auto-approved file edit', { tool: req.tool_name, source: ccState?.autoAcceptEdits ? 'mid-turn' : 'setting' });
            handle.respond(requestId, { behavior: 'allow', updatedInput: req.input });
            continue;
          }
        }

        writer.flush();
        finaliseThinking();

        // Send the appropriate interactive block.
        let approvalMessageId: string;

        if (req.tool_name === 'ExitPlanMode') {
          const parsed = parseExitPlanModeInput(req.input ?? {});
          // Grab git branch + PR for the plan header (best-effort, non-blocking).
          let planBranch: string | undefined;
          let planPR: string | undefined;
          try {
            planBranch = await services.cli.git.readCurrentBranch();
            const pr = await services.cli.github.findPRForBranch(planBranch);
            if (pr?.number) planPR = String(pr.number);
          } catch { /* non-critical */ }
          createPlanDraft(services, threadId, parsed.plan, undefined, {
            branch: planBranch,
            prNumber: planPR,
          });
          const planContext = buildPlanApprovalContext(parsed);
          const approval = services.chat.sendBlockMessage({
            threadId,
            text: 'Claude Code is ready to implement — review the plan and approve.',
            blocks: [
              { type: 'markdown', props: { content: planContext, label: 'Plan' } },
              { type: 'prompt', props: { content: 'Approve this plan and start implementing?' } },
              { type: 'approval', props: {
                options: [
                  { label: 'Yes, start a new thread and auto-accept edits', variant: 'primary', flags: { clearContext: true, autoAccept: true } },
                  { label: 'Yes, auto-accept edits', variant: 'secondary', flags: { autoAccept: true } },
                  { label: 'Deny', variant: 'neutral', flags: { approved: false } },
                ],
              } },
            ],
            forkable: false,
            autoHide: true,
            asUser: true,
          });
          approvalMessageId = approval.messageId;
        } else if (req.tool_name === 'AskUserQuestion') {
          const { questions } = parseAskUserQuestionInput(req.input ?? {});
          // Guard: if the CLI sends an AskUserQuestion with no parseable questions,
          // auto-approve rather than rendering an empty block.
          if (questions.length > 0) {
            const questionMsg = services.chat.sendQuestionBlock({
              threadId,
              text: questions[0].header || 'Select an option',
              prompt: questions[0].header || 'Select an option',
              questions: questions.map(q => ({
                question: q.question,
                header: q.header,
                options: q.options.map(o => ({ id: o.label, label: o.label, description: o.description || undefined })),
                multiSelect: q.multiSelect,
                allowCustom: true,
              })),
              forkable: false,
              autoHide: true,
              asUser: true,
            });
            approvalMessageId = questionMsg.messageId;
          } else {
            handle.respond(requestId, { behavior: 'allow', updatedInput: req.input });
            continue;
          }
        } else {
          const source = hookAsked && typeof req.decision_reason_hook_source === 'string'
            ? /^(plugin|skill)(?::([A-Za-z0-9][A-Za-z0-9._-]{0,63}))?$/.exec(req.decision_reason_hook_source) : null;
          const hookLabel = source
            ? `${source[1] === 'plugin' ? 'Plugin' : 'Skill'}${source[2] ? ' “' + source[2] + '”' : ' permission hook'}`
            : 'Permission hook';
          const hookReason = hookAsked && typeof req.decision_reason === 'string'
            ? parseClaudeStatus(req.decision_reason.slice(0, 4096)).map(span => span.text).join('').trim() : '';
          const reasonBlocks = hookAsked ? [{
            type: 'note' as const,
            props: { label: hookLabel, content: hookReason || 'Claude’s hook requested approval.' },
          }] : [];
          const approval = services.chat.sendBlockMessage({
            threadId,
            text: `Claude Code wants to run ${req.tool_name}`,
            blocks: [
              { type: 'prompt', props: { content: `Allow \`${req.tool_name}\`?` } },
              ...reasonBlocks,
              { type: 'tool-input' as any, props: { toolName: req.tool_name, input: req.input } },
              { type: 'approval', props: { requireReason: false, allowReason: false, autoAcceptOption: canAutoApprove && FILE_MUTATION_TOOLS.has(req.tool_name) } },
            ],
            forkable: false,
            autoHide: true,
            asUser: true,
          });
          approvalMessageId = approval.messageId;
        }

        log.debug('interactive block sent for control_request', {
          requestId,
          toolName: req.tool_name,
          approvalMessageId,
        });

        toolActivity.waitForResponse(typeof req.tool_use_id === 'string' ? req.tool_use_id : undefined);

        // Critical state: must be set before user can respond.
        persistClaudeState(services, threadId, {
          pendingControlRequest: {
            requestId,
            approvalMessageId,
            ...(toolActivity.hasEntries && { activityMessageId: currentMessageId }),
            toolName: req.tool_name ?? 'unknown',
            originalInput: req.input ?? {},
          },
        });
        setRunning(services, threadId, false);

        splitOnNextMessageStart = true;
        // After plan approval, the agent transitions to the edit phase.
        if (req.tool_name === 'ExitPlanMode') phase = 'Edit';
        // Emit to flow → CC: Stream Paused action updates artifact status.
        services.emitter.tell({ role: 'brain' }, { type: 'TRIGGER_BRAIN_EVENT', 
          eventType: 'cc.stream.paused',
          payload: { threadId, toolName: req.tool_name ?? 'unknown' },
        });
        continue;
      }

      // ─── Control cancellation (surfaced by pump) ───────────────────
      if (line.type === 'control_cancel_request') {
        if (stillCurrent()) {
          cancelPendingElicitation(services, threadId, line.request_id);
          if (cancelPendingControlRequest(services, threadId, line.request_id)) toolActivity.resumeAfterResponse();
        }
        continue;
      }

      if (line.type === 'tool_use_summary') {
        const ids: string[] = Array.isArray(line.preceding_tool_use_ids)
          ? line.preceding_tool_use_ids
          : [];
        const summaryText: string = typeof line.summary === 'string' ? line.summary : '';
        if (!summaryText) continue;
        for (const id of ids) {
          toolActivity.update(id, { outputSummary: summaryText });
        }
        continue;
      }

      // The `result` event is the CLI's terminal signal. Extract cost/duration
      // directly — handle.result may reject for error subtypes, losing this data.
      if (line.type === 'result') {
        log.debug('result line received', {
          subtype: (line as any).subtype,
          total_cost_usd: (line as any).total_cost_usd,
          modelUsage: (line as any).modelUsage ? Object.keys((line as any).modelUsage) : undefined,
          duration_ms: (line as any).duration_ms,
          num_turns: (line as any).num_turns,
          result: ((line as any).result || '').slice(0, 200),
          errors: (line as any).errors,
        });
        const reportedTotal = (line as any).total_cost_usd || sumModelUsageCost((line as any).modelUsage)
        resultFromLine = {
          sessionId: (line as any).session_id ?? '',
          text: (line as any).result ?? '',
          totalCostUsd: Math.max(0, reportedTotal - (ctx.costBaseline ?? 0)),
          sessionCostUsd: ctx.persistent && line.session_id && Number.isFinite(reportedTotal) && reportedTotal >= 0 ? reportedTotal : undefined,
          durationMs: (line as any).duration_ms ?? 0,
          subtype: (line as any).subtype,
          isError: (line as any).is_error === true,
          errors: (line as any).errors,
        };
        // Native background completion can trigger another assistant turn after this result.
        if (!ctx.persistent && (line as any).subtype === 'success' && (line as any).is_error !== true && handle.hasPendingBackgroundTasks(line)) {
          splitOnNextMessageStart = true;
          continue;
        }
        break;
      }
    }

    if (!stillCurrent()) throw new Error('Claude turn was superseded before finalization');
    publishCompaction();

    // ─── Stream drained — check for silent failures ─────────────────────
    // If no events arrived, the CLI likely failed immediately (wrong binary,
    // auth error, protocol mismatch, etc.). Await handle.result to surface
    // the actual error (exit code + stderr) instead of silently completing.
    if (eventCount === 0) {
      await handle.result;
    }

    // ─── Stream drained — finalize ─────────────────────────────────────
    // Use the result data extracted directly from the result line in the loop.
    // No need to await handle.result — it may reject for error subtypes
    // (error_during_execution, etc.) or SIGTERM kills, losing cost/duration.
    const result = resultFromLine ?? { sessionId: '', text: '', totalCostUsd: 0, durationMs: 0 };
    log.debug('stream drained', {
      eventCount,
      sessionId: result.sessionId,
      costUsd: result.totalCostUsd,
      durationMs: result.durationMs,
    });

    // ─── Error-result guard: don't re-persist broken sessions ─────────
    // The CLI emits `subtype: 'error_during_execution'` (or similar non-success
    // subtypes) when it fails to load/resume a session. Without this guard,
    // the broken sessionId gets re-persisted at line ~540, locking the thread
    // to a permanently un-resumable session.
    const isErrorResult = result.isError === true || (result.subtype != null && result.subtype !== 'success');

    collectNestedAccounting();
    const hadToolErrors = nestedToolErrors || priorSegmentsHadToolErrors || toolActivity.entries.some(e => e.status === 'error');

    if (isErrorResult) {
      const errorText = result.errors?.length ? result.errors.join('; ') : result.text || `CLI error: ${result.subtype}`;
      log.error('CLI returned error result', {
        subtype: result.subtype,
        errors: result.errors,
        eventCount,
        resumeSessionId: ctx.resumeSessionId ?? null,
        sessionCwd: ctx.sessionCwd ?? null,
        isFork: ctx.isFork ?? false,
        revertCliUuid: ctx.revertCliUuid ?? null,
        forkCliUuid: ctx.forkCliUuid ?? null,
      });

      if (result.subtype === 'error_max_structured_output_retries' && result.sessionId && !ctx.isFork) {
        // Native finished this turn with a validation error and kept its session.
        writer.finalize(`⚠️ ${errorText}`);
        persistClaudeState(services, threadId, { sessionId: result.sessionId, sessionError: errorText });
        updateChatState(services, threadId, 'error');
      } else {
        finalizeSessionError(services, threadId, writer, errorText, undefined, { isHistoryChange: !!ctx.isFork });
      }

      finaliseThinking();
      toolActivity.finalise('error');
      services.chat.updateMessageState(currentMessageId as any, { forkable: currentMessageHasCliUuid } as any);
    } else {
      // Critical state: persist sessionId for resume.
      if (result.sessionId) {
        persistClaudeState(services, threadId, {
          sessionId: result.sessionId,
          lastTurnAt: Date.now(),
        });
      }

      // Finalize writers (needs closure references).
      finaliseThinking();
      toolActivity.finalise(hadToolErrors ? 'error' : 'done');
      // If the stream produced text (either via streamed deltas into `writer`
      // or a terminal `result.result` string), finalize with it. Otherwise
      // leave `text` untouched and mark the message complete — mirrors the
      // paused-turn guard in the catch branch below (lines ~506-516). Without
      // this check, tool-only turns or turns where the CLI's assistant prose
      // arrived on a non-streaming code path would clobber the "Thinking…"
      // placeholder with an empty string.
      if (writer.text || result.text) {
        writer.finalize(writer.text || result.text);
        services.chat.updateMessageState(currentMessageId as any, { forkable: currentMessageHasCliUuid } as any);
      } else {
        services.chat.updateMessageState(currentMessageId as any, {
          responseTimestamp: Date.now(),
          forkable: currentMessageHasCliUuid,
        } as any);
      }
    }
    log.debug('stream consumer completed');

    // Close stdin so the CLI subprocess exits cleanly (prevents child leak).
    if (!ctx.persistent) {
      try { await handle.close(); } catch (closeErr: any) {
        log.debug('handle.close failed', { message: closeErr?.message });
      }
    }

    // Superseded by killTurn() + a new turn (e.g. user sent a new message
    // while awaiting permission). Writer finalization above applied to our
    // own message; do NOT touch thread-scoped state (clearHandle / isRunning)
    // or emit cc.stream.completed — those belong to the new turn's consumer.
    if (!stillCurrent()) {
      log.debug('stream consumer superseded before completion — skipping thread cleanup & emit');
      return;
    }

    // Critical cleanup: clear handle, mark not running, reset mid-turn flags, drain queue.
    // Dequeue before setRunning(false) to close the race window where a new
    // message could interleave between the two calls.
    (services.cli as any).claudeCode.clearHandle(threadId);
    const queued = dequeueMessage(services, threadId);
    persistClaudeState(services, threadId, { isRunning: false, autoAcceptEdits: undefined });
    if (queued) await replayQueuedMessage(services, threadId, queued, log);

    // Emit to flow → CC: Turn Completed action handles:
    //   updateClaudeState, diff artifact
    services.emitter.tell({ role: 'brain' }, { type: 'TRIGGER_BRAIN_EVENT', 
      eventType: 'cc.stream.completed',
      payload: {
        threadId,
        sessionId: result.sessionId,
        costUsd: result.totalCostUsd,
        sessionCostUsd: resultFromLine?.sessionCostUsd,
        durationMs: result.durationMs,
        toolCallCount: priorSegmentToolCount + toolActivity.entries.length + nestedToolCount,
        mutatedFileCount: mutatedPaths.length,
        mutatedPaths,
        hadErrors: !!hadToolErrors || !!isErrorResult,
        userText: text,
      },
    });

    // Fire-and-forget: read native context in the background AFTER all turn
    // cleanup (clearHandle, setRunning, queued replay, cc.stream.completed)
    // so a concurrent new turn doesn't race with this instance for the
    // same session JSONL.
    if (!isErrorResult && result.sessionId) {
      void refreshThreadContextUsage(services, threadId, { sessionId: result.sessionId, cwd: ctx.sessionCwd })
        .catch(err => log.debug('native context summary failed (non-critical)', { message: err?.message }));
    }

  } catch (err: any) {
    const message = err?.message || 'Claude Code request failed';

    // If the handle has been cleared by another operation (revert,
    // summarize, or a new turn replacing this one), this consumer is
    // superseded. The superseding operation already handled state cleanup
    // and the placeholder message may have been soft-deleted — touching
    // any shared state or emitting events could corrupt the session.
    if (!stillCurrent()) {
      log.debug('stream consumer superseded — finalizing message, skipping thread cleanup');
      // Finalize the message so "Thinking…" doesn't persist if not soft-deleted.
      // Thread-scoped state (handle, isRunning, cc.stream.completed) is left to
      // whoever superseded this consumer.
      finaliseThinking();
      toolActivity.finalise('done');
      const stopped = getClaudeState(services, threadId);
      if (stopped?.chatState === 'idle' && stopped.isRunning !== true) finalizePausedText();
      else if (!writer.text && toolActivity.entries.some(e => e.status === 'interrupted')) writer.finalize('');
      services.chat.updateMessageState(currentMessageId as any, {
        responseTimestamp: Date.now(),
        forkable: currentMessageHasCliUuid,
      } as any);
      return;
    }

    collectNestedAccounting();

    // If pause-turn already ran (isRunning=false), the kill was intentional.
    // Finalize writers cleanly and skip cleanup — pause-turn handled it.
    const state = getClaudeState(services, threadId);
    const failedMcpInput = state?.pendingElicitation?.ownerPid === handle.pid && !!state?.pendingElicitation && ownedElicitations.has(state.pendingElicitation.requestId);
    if (!state?.isRunning && !failedMcpInput) {
      log.debug('stream consumer exiting — turn was paused');
      finaliseThinking();
      const segmentHadErrors = nestedToolErrors || toolActivity.entries.some(e => e.status === 'error');
      toolActivity.finalise(segmentHadErrors ? 'error' : 'done');
      finalizePausedText();
      services.chat.updateMessageState(currentMessageId, { forkable: currentMessageHasCliUuid });

      // Emit cc.stream.completed so Turn Completed updates the thread context
      // (turn count, tool call count, cost). Cost is best-effort: resultFromLine
      // is only set if the CLI's terminal `result` event arrived before the kill
      // signal took effect — typically it hasn't, so cost will be 0.
      services.emitter.tell({ role: 'brain' }, { type: 'TRIGGER_BRAIN_EVENT', 
        eventType: 'cc.stream.completed',
        payload: {
          threadId,
          sessionId: resultFromLine?.sessionId || state?.sessionId || '',
          costUsd: resultFromLine?.totalCostUsd ?? 0,
          sessionCostUsd: resultFromLine?.sessionCostUsd,
          durationMs: resultFromLine?.durationMs ?? 0,
          toolCallCount: priorSegmentToolCount + toolActivity.entries.length + nestedToolCount,
          mutatedFileCount: mutatedPaths.length,
          mutatedPaths,
          hadErrors: !!segmentHadErrors,
          userText: text,
        },
      });

      return;
    }

    // Real error — not a user-initiated pause.
    log.error('stream consumer failed', { message, stack: err?.stack });
    finaliseThinking();
    toolActivity.finalise('error');

    // Session-not-found mid-stream: clear stale session and mark broken.
    finalizeSessionError(services, threadId, writer, message, writer.text, { isHistoryChange: !!ctx.isFork });
    services.chat.updateMessageState(currentMessageId as any, { forkable: currentMessageHasCliUuid } as any);

    // Kill the CLI subprocess on error (it may be in a bad state).
    try { handle.kill(); } catch { /* already gone */ }

    // Critical cleanup — dequeue before setRunning(false) to avoid race.
    (services.cli as any).claudeCode.clearHandle(threadId);
    const queued = dequeueMessage(services, threadId);
    persistClaudeState(services, threadId, { isRunning: false, autoAcceptEdits: undefined });
    if (queued) await replayQueuedMessage(services, threadId, queued, log);

    // Emit to flow → CC: Turn Completed action handles:
    //   updateChatState(services, threadId, 'idle')
    services.emitter.tell({ role: 'brain' }, { type: 'TRIGGER_BRAIN_EVENT', 
      eventType: 'cc.stream.completed',
      payload: { threadId, hadErrors: true, error: message },
    });
  } finally {
    const pending = getClaudeState(services, threadId)?.pendingElicitation;
    if (pending && pending.ownerPid === handle.pid && ownedElicitations.has(pending.requestId)) cancelPendingElicitation(services, threadId, pending.requestId);
    // Every way out of this stream passes here: the drain returning, the catch, and the early returns
    // inside both. What a path finalised itself this does not do again
    releaseWriters();
  }
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Finalize a session error: detect stale sessions, display warning, and mark
 * the session broken. Shared by the success-path error-result handler and the
 * catch-path error handler.
 */
export function finalizeSessionError(
  services: Services,
  threadId: EntityId,
  writer: ReturnType<typeof createStreamWriter>,
  errorText: string,
  prefix?: string,
  context?: { isHistoryChange?: boolean },
): void {
  const staleId = extractStaleSessionId(errorText);
  let warning: string;
  if (context?.isHistoryChange) {
    warning = `Could not apply the requested history change: ${errorText} Reset or resume a session before continuing.`;
  } else if (staleId) {
    warning = '⚠️ Session expired — the conversation file was deleted or is invalid. Your next message will start a fresh session in the same project directory. Previous messages are still visible for reference.';
  } else {
    warning = `⚠️ ${errorText}`;
  }

  writer.finalize(prefix ? `${prefix}\n\n${warning}`.trim() : warning);
  if (context?.isHistoryChange) {
    persistClaudeState(services, threadId, {historyError: errorText});
    updateChatState(services, threadId, 'error');
    return;
  }
  markSessionBroken(services, threadId, staleId ? `Session ${staleId} not found` : errorText);
}

/**
 * Replay a previously-dequeued message by re-invoking the chat action.
 *
 * The caller dequeues the message *before* calling `setRunning(false)` so
 * there is no race window where a new incoming message could interleave.
 */
export async function replayQueuedMessage(
  services: Services,
  threadId: EntityId,
  queued: QueuedMessage,
  log: any,
): Promise<void> {
  log.debug('draining queued message', { threadId, textLen: queued.text?.length });
  if (queued.messageId) {
    services.chat.updateMessageState(queued.messageId as any, { status: null } as any);
  }

  try {
    await services.action.executeIfFound('Claude Code Chat', {
      threadId,
      text: queued.text,
      mode: queued.mode,
      phase: queued.phase,
      channels: queued.channels,
      messageId: queued.messageId,
      references: queued.references,
      jsonSchema: queued.jsonSchema,
      systemPromptSnapshot: queued.systemPromptSnapshot,
      autoCompactWindow: queued.autoCompactWindow,
    });
  } catch (drainErr: any) {
    // If the replayed chat action threw *before* its own try/catch (lines
    // 137-234 of chat.ts — setRunning / placeholder / artifact setup), it
    // leaves isRunning=true and chatState='working' behind with no turn
    // actually running. Every subsequent user message would then queue
    // forever. Normalise state and surface the failure to the thread.
    const message = drainErr?.message || 'Queued message replay failed';
    log.error('queued message drain failed', { message, stack: drainErr?.stack });
    persistClaudeState(services, threadId, { isRunning: false, autoAcceptEdits: undefined });
    updateChatState(services, threadId, 'idle');
    services.chat.sendBlockMessage({
      threadId,
      text: `⚠️ Couldn't handle queued message: ${message}`,
      blocks: [],
      forkable: false,
    });
  }
}

/** Extract primary field from tool input for the inline tool-use note. */
function shortenInput(input: Record<string, unknown>): string {
  const keys = Object.keys(input);
  if (keys.length === 0) return '';
  const primary = (input as any).path || (input as any).file_path || (input as any).command || (input as any).pattern;
  if (typeof primary === 'string') return primary;
  return keys.slice(0, 3).join(', ');
}

/**
 * Normalise a `tool_result` block's `content` field to a plain string.
 */
function extractToolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(b => (b && typeof b === 'object' && 'text' in b ? String((b as { text?: unknown }).text ?? '') : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/**
 * Strip the `<tool_use_error>…</tool_use_error>` envelope the CLI wraps
 * around tool-failure messages.
 */
function stripToolUseErrorEnvelope(raw: string): string {
  const m = raw.match(/^\s*<tool_use_error>([\s\S]*?)<\/tool_use_error>\s*$/);
  return m ? m[1].trim() : raw.trim();
}
