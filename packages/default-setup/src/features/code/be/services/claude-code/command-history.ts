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
