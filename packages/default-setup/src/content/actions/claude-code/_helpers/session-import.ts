import type { EntityId, Services } from '#generated/services.ts';
import { sameClaudeProfile, type ClaudeNativeProfile } from '../../../../features/code/common/native-profile.ts';
import { parseClaudeCommandEnvelope } from '../../../../features/code/common/claude-command-envelope.ts';
import { readClaudeWorktreeOrigin } from './worktree-session.ts';

const object = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** Native transcript facts used by each saved-session import route. */
export function importedSessionMetadata(transcript: readonly Record<string, unknown>[], sessionId: string, cwd?: string) {
  let totalCostUsd = 0, model = '', startedAt: number | undefined, lastTurnAt: number | undefined;
  const turns = new Set<string>(), tools = new Set<string>();
  for (const [index, row] of transcript.entries()) {
    if (row.type === 'cost-state' && typeof row.totalCostUSD === 'number'
      && Number.isFinite(row.totalCostUSD) && row.totalCostUSD >= 0) totalCostUsd = Math.max(totalCostUsd, row.totalCostUSD);
    if (row.type !== 'user' && row.type !== 'assistant') continue;
    // Claude saves compacted context in a user-shaped row for the next model turn.
    if (row.type === 'user' && row.isCompactSummary === true) continue;
    const message = object(row.message);
    const content = message?.content;
    const commandText = typeof content === 'string' ? content : Array.isArray(content) && content.every(block => object(block)?.type === 'text' && typeof object(block)?.text === 'string') ? content.map(block => object(block)!.text as string).join('\n') : undefined;
    const timestamp = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : Number.NaN;
    if (Number.isFinite(timestamp)) {
      startedAt = Math.min(startedAt ?? timestamp, timestamp);
      lastTurnAt = Math.max(lastTurnAt ?? timestamp, timestamp);
    }
    if (row.type === 'assistant') {
      if (typeof message?.model === 'string' && message.model && !message.model.startsWith('<')) model = message.model;
      if (Array.isArray(message?.content)) for (const block of message.content) {
        const tool = object(block);
        if (tool?.type === 'tool_use' && typeof tool.id === 'string') tools.add(tool.id);
      }
    } else if (row.isMeta !== true && row.isVirtual !== true
      && !(commandText !== undefined && parseClaudeCommandEnvelope(row, commandText))
      && !(Array.isArray(message?.content) && message.content.some(block => object(block)?.type === 'tool_result'))) {
      turns.add(typeof row.uuid === 'string' ? row.uuid : String(index));
    }
  }
  const worktree = readClaudeWorktreeOrigin(transcript, sessionId, cwd) !== undefined;
  return { useWorktree: worktree, sessionWorktree: worktree, nativeLaunch: cwd ? {sessionId,cwd} : undefined, totalCostUsd, model, turns: turns.size, toolCallCount: tools.size,
    ...(startedAt !== undefined ? { startedAt } : {}), ...(lastTurnAt !== undefined ? { lastTurnAt } : {}) };
}

/** A running owner takes precedence over saved state, including while a replacement is settling. */
export function representedClaudeSessions(services: Services, profile: ClaudeNativeProfile): Map<string, EntityId> {
  const saved = new Map<string, EntityId>(), live = new Map<string, EntityId>();
  const defaultProfile = services.cli.claudeCode.profile();
  for (const thread of services.repository.threadQueries.all()) {
    const state = thread.context?.claudeCode;
    if (!sameClaudeProfile(state?.profile ?? defaultProfile, profile) || state?.forkFrom || state?.revertTo || state?.forkPending) continue;
    const running = services.cli.claudeCode.getNativeTerminal(thread.id)?.state.sessionId
      ?? services.cli.claudeCode.getConversation(thread.id)?.owner.sessionId;
    if (running) {
      if (!live.has(running)) live.set(running, thread.id);
    } else if (state?.sessionId && !saved.has(state.sessionId)) {
      saved.set(state.sessionId, thread.id);
    }
  }
  for (const [sessionId, threadId] of live) saved.set(sessionId, threadId);
  return saved;
}
