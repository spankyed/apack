import type { ClaudeNativeTaskDetails } from '../../../common/native-terminal.ts'
import type { ClaudeUiTranscriptRow } from './ui-presentation.ts'

/** Exact native text and paired Read results use their native renderers. */
export function selectClaudeAgentTranscriptRows(details: ClaudeNativeTaskDetails | undefined, sessionId: string): ClaudeUiTranscriptRow[] {
  const rows: ClaudeUiTranscriptRow[] = [], replies = new Set<string>()
  for (const message of details?.messages ?? []) {
    if (message.role === 'system') continue
    if (message.role === 'user' && message.readResult) {
      const { toolUseId, assistantUuid, isErrored } = message.readResult
      rows.push({ component: 'ToolResult', messageId: message.uuid, uuid: toolUseId, resultUuid: message.uuid,
        sessionId, text: message.text, start: 0, end: 0, blockIndex: 0, assistantUuid, tool: 'Read', isErrored, agentRead: true })
      continue
    }
    if (message.role === 'assistant' && message.toolUse) {
      const { id, running, resultUuid } = message.toolUse
      rows.push({ component: 'ToolUse', messageId: message.uuid, uuid: id, sessionId, text: message.text,
        start: 0, end: 0, blockIndex: 0, assistantUuid: message.uuid, activityStatus: running ? 'running' : 'idle', resultUuid, agentTool: true })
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
  return rows
}
