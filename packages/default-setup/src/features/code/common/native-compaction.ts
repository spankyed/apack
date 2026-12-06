const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

export function isClaudeCompactionUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value)
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value != null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** The journal uses camel case and stream-json uses snake case for the same native anchor. */
export function readClaudeCompactionSummaryUuid(metadata: unknown): string | undefined {
  const fields = object(metadata)
  const segment = object(fields?.preservedSegment ?? fields?.preserved_segment)
  const messages = object(fields?.preservedMessages ?? fields?.preserved_messages)
  const segmentAnchor = segment?.anchorUuid ?? segment?.anchor_uuid
  const messagesAnchor = messages?.anchorUuid ?? messages?.anchor_uuid
  const uuid = segmentAnchor ?? messagesAnchor
  if (isClaudeCompactionUuid(uuid) && (messagesAnchor === undefined || messagesAnchor === uuid)) return uuid
}
