import { decodeClaudeCommandText, parseClaudeCommandEnvelope } from '../../../common/claude-command-envelope.ts'
import { stripVTControlCharacters } from 'node:util'

export type ClaudeCommandHistoryPresentation =
  | { kind: 'invocation'; text: string; name: string; args: string; label: string }
  | { kind: 'output'; text: string; stream: 'stdout' | 'stderr' }

/** Recognize whole persisted command envelopes, never strip tags from ordinary message bodies. */
export function presentClaudeCommandHistory(row: Record<string, unknown>, text: string): ClaudeCommandHistoryPresentation | undefined {
  const envelope = parseClaudeCommandEnvelope(row, text)
  if (envelope?.kind === 'invocation') {
    const name = decodeClaudeCommandText(envelope.name), args = stripVTControlCharacters(decodeClaudeCommandText(envelope.args))
    return { kind: 'invocation', name, args, label: decodeClaudeCommandText(envelope.label), text: name + (args ? ' ' + args : '') }
  }
  if (envelope?.kind === 'output') {
    const stream = envelope.stream
    const value = stripVTControlCharacters(decodeClaudeCommandText(envelope.text)).trim()
    // Native local-command stdout uses this sentinel for an empty result and hides it.
    return { kind: 'output', stream, text: stream === 'stdout' && value === '(no content)' ? '' : value }
  }
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

/** The pinned CLI writes interactive skill invocations as human prompts with message-first fields. */
export function readClaudeSkillInvocation(row: Record<string, unknown>): string | undefined {
  const message = record(row.message)
  if (row.type !== 'user' || row.entrypoint !== 'cli' || row.isMeta === true || row.isVirtual === true
    || row.isSidechain === true || row.agentId !== undefined || row.parent_tool_use_id
    || record(row.origin)?.kind !== 'human' || row.turnOrigin !== 'human'
    || typeof row.uuid !== 'string' || !row.uuid || typeof row.promptId !== 'string' || !row.promptId
    || message?.role !== 'user' || typeof message.content !== 'string'
    || !message.content.startsWith('<command-message>')) return
  const fields = /^<command-message>([^<>\s]+)<\/command-message>\n<command-name>\/([^<>\s]+)<\/command-name>(?:\n<command-args>([\s\S]*)<\/command-args>)?$/.exec(message.content)
  if (!fields || fields[0] !== message.content || fields[1] !== fields[2]) return
  // The skill formatter interpolates the original arguments verbatim, unlike local command envelopes.
  return '/' + fields[2] + (fields[3] ? ' ' + fields[3] : '')
}

/** A matching model-only turn companion distinguishes a skill envelope from literal human text. */
export function isClaudeSkillCompanion(parent: Record<string, unknown>, row: Record<string, unknown>): boolean {
  if (row.type !== 'user' || row.entrypoint !== 'cli' || row.isMeta !== true || row.turnCompanion !== true
    || row.isSidechain === true || row.isVirtual === true || row.agentId !== undefined || row.parent_tool_use_id
    || row.origin !== undefined || row.sessionId !== parent.sessionId
    || row.parentUuid !== parent.uuid || row.promptId !== parent.promptId) return false
  const message = record(row.message)
  const first = message?.role === 'user' && Array.isArray(message.content) ? record(message.content[0]) : undefined
  return first?.type === 'text' && typeof first.text === 'string' && first.text.startsWith('Base directory for this skill: ')
}
