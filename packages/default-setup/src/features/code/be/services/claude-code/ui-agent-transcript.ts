import type { ClaudeNativeTaskDetails } from '../../../common/native-terminal.ts'
import type { ClaudeUiTranscriptRow } from './ui-presentation.ts'
import type { ClaudeUiToolGroup } from './ui-controls.ts'
import { selectClaudeToolGroupRows, type ClaudeUiToolCandidate } from './ui-tool-group-rows.ts'

/** Exact native text and paired text tool results use their native renderers. */
export function selectClaudeAgentTranscriptRows(details: ClaudeNativeTaskDetails | undefined, sessionId: string, groups: readonly ClaudeUiToolGroup[] = []): ClaudeUiTranscriptRow[] {
  const rows: ClaudeUiTranscriptRow[] = [], replies = new Set<string>()
  for (const message of details?.messages ?? []) {
    if (message.role === 'system') continue
    if (message.role === 'user' && message.toolResult) {
      const { toolUseId, assistantUuid, tool, isErrored } = message.toolResult
      rows.push({ component: 'ToolResult', messageId: message.uuid, uuid: toolUseId, resultUuid: message.uuid,
        sessionId, text: message.text, start: 0, end: 0, blockIndex: 0, assistantUuid, tool, isErrored, agentResult: true })
      continue
    }
    if (message.role === 'assistant' && message.toolUse) {
      const { id, running, resultUuid } = message.toolUse
      rows.push({ component: 'ToolUse', messageId: message.uuid, uuid: id, sessionId, text: message.text,
        start: 0, end: 0, blockIndex: 0, assistantUuid: message.uuid, activityStatus: running ? 'running' : 'idle', resultUuid, agentTool: true })
      continue
    }
    if (message.role === 'assistant' && message.assistantBlocks) {
      message.assistantBlocks.forEach((block, blockIndex) => {
        if (block.kind !== 'tool') return
        rows.push({ component: 'ToolUse', messageId: message.uuid, uuid: block.id, sessionId, text: block.tool,
          start: 0, end: 0, blockIndex, assistantUuid: message.uuid, activityStatus: block.running ? 'running' : 'idle',
          resultUuid: block.resultUuid, agentTool: true })
      })
      if (message.apiMessageId) replies.add(message.apiMessageId)
      continue
    }
    if (message.renderText === undefined) continue
    const source = { messageId: message.uuid, uuid: message.uuid, sessionId, text: message.renderText, start: 0, end: message.renderText.length }
    if (message.role === 'user') rows.push({ ...source, component: 'UserMessage', origin: message.origin ?? { kind: 'unclassified' }, isExpanded: true })
    else {
      const isFirstOfReply = !message.apiMessageId || !replies.has(message.apiMessageId)
      if (message.apiMessageId) replies.add(message.apiMessageId)
      rows.push({ ...source, component: 'AssistantMessage', isFirstOfReply })
    }
  }
  if (!groups.length) return rows
  const results = new Map(rows.flatMap(row => row.component === 'ToolResult' ? [[row.uuid, row] as const] : []))
  const candidates = rows.flatMap<ClaudeUiToolCandidate>(row => {
    if (row.component !== 'ToolUse') return []
    const result = results.get(row.uuid)
    const paired = result?.assistantUuid === row.assistantUuid && result.resultUuid === row.resultUuid ? result : undefined
    if (result && !paired) return []
    const status = row.activityStatus === 'running' ? 'running' : paired?.isErrored ? 'error' : 'ok'
    return [{ messageId: row.messageId, blockIndex: row.blockIndex, expanded: false,
      tool: { id: row.uuid, tool: row.text, summary: row.text, status }, rows: paired ? [row, paired] : [row] }]
  })
  return selectClaudeToolGroupRows(rows, candidates, groups.filter(group => group.members.length > 0), new Set(rows.map(row => row.messageId)))
}
