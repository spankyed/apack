export type ClaudeNativeCommandEnvelope =
  | { kind: 'invocation'; name: string; args: string; label: string }
  | { kind: 'output'; text: string; stream: 'stdout' | 'stderr' }

export function decodeClaudeCommandText(text: string): string {
  // Claude escapes these entities once. Keep all other markup literal.
  return text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
}

/** Recognize the complete invocation. Callers establish the provenance of the text. */
export function parseClaudeCommandInvocation(text: string): Extract<ClaudeNativeCommandEnvelope, { kind: 'invocation' }> | undefined {
  const fields = /^<command-name>([^<>]+)<\/command-name>\s*<command-message>([^<>]*)<\/command-message>\s*<command-args>([^<>]*)<\/command-args>$/.exec(text)
  if (fields && /^\/[^\s<>]+$/.test(fields[1]!)) return { kind: 'invocation', name: fields[1]!, args: fields[3]!, label: fields[2]! }
}

/** Recognize whole native journal envelopes; captured fields retain their original entity escaping. */
export function parseClaudeCommandEnvelope(row: Record<string, unknown>, text: string): ClaudeNativeCommandEnvelope | undefined {
  if ((row.type !== 'user' && !(row.type === 'system' && row.subtype === 'local_command')) || row.entrypoint !== 'cli' || row.origin !== undefined) return
  const invocation = parseClaudeCommandInvocation(text)
  if (invocation) return invocation
  const output = /^<local-command-(stdout|stderr)>([\s\S]*)<\/local-command-\1>$/.exec(text)
  if (output) return { kind: 'output', stream: output[1] as 'stdout' | 'stderr', text: output[2]! }
}
