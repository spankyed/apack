import type { ClaudeUiToolGroup } from './ui-controls.ts'
import { selectClaudeToolGroupRows, type ClaudeUiToolCandidate } from './ui-tool-group-rows.ts'
import type { ClaudeUiGroupedTool } from './ui-presentation.ts'
import type { ClaudeUiTranscriptRow } from './ui-presentation.ts'

const uuid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9-]{36}$/i.test(value)

/** Only persisted rows belonging to this thread, session and mounted message set are eligible. */
export function selectClaudeTranscriptRows(messages: readonly { id?: string; sender?: string; text?: string; status?: string | null; context?: unknown; blocks?: readonly unknown[] }[], sessionId: string | undefined, selected: ReadonlySet<string>, userExpansion: ReadonlyMap<string, boolean> = new Map(), blockExpansion: ReadonlyMap<string, ReadonlySet<number>> = new Map(), nativeGroups: readonly ClaudeUiToolGroup[] = []): ClaudeUiTranscriptRow[] {
  if (!sessionId) return []
  const candidates: ClaudeUiToolCandidate[] = []
  const rows: ClaudeUiTranscriptRow[] = [], first = new Map<string, string>(), seen = new Set<string>(), duplicates = new Set<string>()
  for (const message of messages) {
    if (typeof message.id !== 'string' || typeof message.text !== 'string') continue
    const context = message.context && typeof message.context === 'object' ? message.context as Record<string, unknown> : {}
    if (message.sender === 'user' && (message.status === undefined || message.status === null)) {
      const value = context.claudeNativeUserMessage
      if (!value || typeof value !== 'object') continue
      const user = value as Record<string, unknown>
      if (user.sessionId !== sessionId || typeof user.uuid !== 'string' || !user.uuid || user.uuid.length > 256 || context.cliUuid !== user.uuid || user.text !== message.text || !message.text || !user.origin || typeof user.origin !== 'object' || !['unclassified', 'composer'].includes(String((user.origin as Record<string, unknown>).kind))) continue
      if ((user.origin as Record<string, unknown>).kind === 'composer') {
        const terminal = context.claudeTerminalMessage && typeof context.claudeTerminalMessage === 'object' ? context.claudeTerminalMessage as Record<string, unknown> : undefined
        const origin = terminal?.origin && typeof terminal.origin === 'object' ? terminal.origin as Record<string, unknown> : undefined
        if (terminal?.uuid !== user.uuid || terminal.sessionId !== sessionId || origin?.kind !== 'human') continue
      }
      if (seen.has(user.uuid)) duplicates.add(user.uuid)
      seen.add(user.uuid)
      if (selected.has(message.id)) rows.push({ component: 'UserMessage', messageId: message.id, uuid: user.uuid, sessionId, text: message.text, start: 0, end: message.text.length, origin: { kind: (user.origin as { kind: 'unclassified' | 'composer' }).kind }, isExpanded: userExpansion.get(message.id) ?? true })
      continue
    }
    if (message.sender !== 'assistant') continue
    const command = context.claudeNativeCommand && typeof context.claudeNativeCommand === 'object' ? context.claudeNativeCommand as Record<string, unknown> : undefined
    if (command?.kind === 'output') {
      const terminal = context.claudeTerminalMessage && typeof context.claudeTerminalMessage === 'object' ? context.claudeTerminalMessage as Record<string, unknown> : undefined
      if (terminal?.sessionId !== sessionId || typeof terminal.uuid !== 'string' || !terminal.uuid || terminal.uuid.length > 256 || context.cliUuid !== terminal.uuid || command.text !== message.text || !message.text || !['stdout', 'stderr'].includes(String(command.stream))) continue
      if (seen.has(terminal.uuid)) duplicates.add(terminal.uuid)
      seen.add(terminal.uuid)
      if (selected.has(message.id)) rows.push({ component: 'CommandOutput', messageId: message.id, uuid: terminal.uuid, sessionId, text: message.text, start: 0, end: message.text.length, isErrored: command.stream === 'stderr' })
      continue
    }
    for (const [blockIndex, value] of (message.blocks ?? []).entries()) {
      if (!value || typeof value !== 'object') continue
      const block = value as Record<string, unknown>
      if (block.type === 'tool-activity' && block.props && typeof block.props === 'object') {
        const terminal = context.claudeTerminalMessage && typeof context.claudeTerminalMessage === 'object' ? context.claudeTerminalMessage as Record<string, unknown> : undefined
        const entries = (block.props as Record<string, unknown>).entries
        if (!terminal && selected.has(message.id) && blockExpansion.get(message.id)?.has(blockIndex) && Array.isArray(entries)) {
          for (const item of entries) {
            if (!item || typeof item.id !== 'string' || !item.id || item.id.length > 256 ||
                typeof item.tool !== 'string' || !item.tool || item.tool.length > 256) continue;
            const printMcp = item.tool.startsWith('mcp__');
            const isErrored = item.status === 'error';
            const result = item.nativeResult;
            const pending = item.status === 'running' && !result && !printMcp;
            const resultUuid = pending ? undefined : result?.uuid;
            const assistantUuid = pending ? item.nativeCall?.uuid : result?.assistantUuid;
            const sourceSession = pending ? item.nativeCall?.sessionId : result?.sessionId;
            if (sourceSession !== sessionId || !uuid(assistantUuid) ||
                (!pending && (!uuid(resultUuid) || (item.status !== 'ok' && (!isErrored || printMcp))))) continue;

            const useKey = `tool-use:${item.id}`;
            if (seen.has(useKey)) duplicates.add(useKey);
            seen.add(useKey);
            const address = { messageId: message.id, uuid: item.id, sessionId, start: 0, end: 0,
              blockIndex, assistantUuid };
            rows.push({
              ...address, component: 'ToolUse', activityStatus: item.status, printTool: true,
              ...(resultUuid && { resultUuid }),
              text: typeof item.summary === 'string' ? item.summary : item.tool,
            });
            if (resultUuid) {
              const resultKey = `tool-result:${item.id}`;
              if (seen.has(resultKey)) duplicates.add(resultKey);
              seen.add(resultKey);
              rows.push({
                ...address, component: 'ToolResult', resultUuid, tool: item.tool, isErrored,
                text: typeof item.outputSummary === 'string' ? item.outputSummary : '',
                ...(printMcp ? { printMcp: true } : { printTool: true }),
              });
            }
          }
        }
        if (terminal?.sessionId === sessionId && terminal.uuid === context.cliUuid && typeof terminal.uuid === 'string' && /^[a-f0-9-]{36}$/i.test(terminal.uuid) && Array.isArray(entries)) for (const value of entries) {
          if (!value || typeof value !== 'object') continue
          const item = value as Record<string, unknown>, result = item.nativeResult as Record<string, unknown> | undefined
          const details = item.details && typeof item.details === 'object' ? item.details as Record<string, unknown> : undefined
          let candidate: ClaudeUiToolCandidate | undefined
          if (typeof item.id === 'string' && item.id && item.id.length <= 256 && typeof item.tool === 'string' && item.tool && item.tool.length <= 256) {
            const key = `tool-use:${item.id}`
            if (seen.has(key)) duplicates.add(key)
            seen.add(key)
            const children: ClaudeUiTranscriptRow[] = (['ToolUse','ToolProgress'] as const).map(component=>({component,messageId:message.id!,uuid:item.id as string,sessionId,text:typeof item.summary==='string'?item.summary:item.tool as string,start:0,end:0,blockIndex,assistantUuid:terminal.uuid as string,activityStatus:String(item.status),...(result?.sessionId===sessionId&&typeof result.uuid==='string'?{resultUuid:result.uuid}:{})}))
            if (selected.has(message.id) && blockExpansion.get(message.id)?.has(blockIndex)) rows.push(...children)
            if(['running','ok','denied','error'].includes(String(item.status))){candidate={messageId:message.id,blockIndex,expanded:blockExpansion.get(message.id)?.has(blockIndex)===true,tool:{...(item as unknown as ClaudeUiGroupedTool),summary:typeof item.summary==='string'?item.summary:item.tool},rows:children};const artifact=(block.props as Record<string,unknown>).artifactRef as Record<string,unknown>|undefined;if(artifact&&typeof artifact.artifactId==='string'&&typeof artifact.label==='string')candidate.artifact={artifactId:artifact.artifactId,label:artifact.label};candidates.push(candidate)}
          }
          if (!result || result.sessionId !== sessionId || typeof result.uuid !== 'string' || !/^[a-f0-9-]{36}$/i.test(result.uuid) || typeof item.id !== 'string' || !item.id || item.id.length > 256 || typeof item.tool !== 'string' || !item.tool || item.tool.length > 256 || !['ok', 'error'].includes(String(item.status)) || typeof details?.output !== 'string') continue
          const key = `tool-result:${item.id}`
          if (seen.has(key)) duplicates.add(key)
          seen.add(key)
          const resultRow:ClaudeUiTranscriptRow={ component: 'ToolResult', messageId: message.id, uuid: item.id, sessionId, text: details.output, start: 0, end: 0, blockIndex, assistantUuid: terminal.uuid, resultUuid: result.uuid, tool: item.tool, isErrored: item.status === 'error' }
          candidate?.rows.push(resultRow)
          if (selected.has(message.id) && blockExpansion.get(message.id)?.has(blockIndex)) rows.push(resultRow)
        }
      }
      if (block.type !== 'thinking' || !block.props || typeof block.props !== 'object') continue
      const props = block.props as Record<string, unknown>
      if (typeof props.content !== 'string' || !Array.isArray(props.nativeMessages)) continue
      let through = 0
      for (const value of props.nativeMessages) {
        if (!value || typeof value !== 'object') continue
        const row = value as Record<string, unknown>
        if (row.sessionId !== sessionId || typeof row.uuid !== 'string' || !row.uuid || row.uuid.length > 256 || typeof row.text !== 'string'
          || typeof row.start !== 'number' || typeof row.end !== 'number' || !Number.isSafeInteger(row.start) || !Number.isSafeInteger(row.end)
          || row.start < through || row.end <= row.start || row.end > props.content.length || props.content.slice(row.start, row.end) !== row.text) continue
        through = row.end
        if (seen.has(row.uuid)) duplicates.add(row.uuid)
        seen.add(row.uuid)
        if (row.isSummary === true && row.text.trim() && selected.has(message.id) && blockExpansion.get(message.id)?.has(blockIndex)) {
          // Native main narration rows are standalone summary producers, independent of text-row grouping.
          rows.push({ component: 'AssistantMessage', isSummary: true, blockIndex, isFirstOfReply: true, messageId: message.id, uuid: row.uuid, sessionId, text: row.text, start: row.start, end: row.end })
        }
      }
    }
    if (!Array.isArray(context.claudeNativeMessages)) continue
    let through = 0
    for (const value of context.claudeNativeMessages) {
      if (!value || typeof value !== 'object') continue
      const row = value as Record<string, unknown>
      if (row.sessionId !== sessionId || typeof row.uuid !== 'string' || !row.uuid || row.uuid.length > 256 || typeof row.text !== 'string'
        || typeof row.start !== 'number' || typeof row.end !== 'number' || !Number.isSafeInteger(row.start) || !Number.isSafeInteger(row.end)
        || row.start < through || row.end <= row.start || row.end > message.text.length || message.text.slice(row.start, row.end) !== row.text) continue
      through = row.end
      if (seen.has(row.uuid)) duplicates.add(row.uuid)
      seen.add(row.uuid)
      const apiId = typeof row.apiMessageId === 'string' && row.apiMessageId ? row.apiMessageId : undefined
      if (apiId && !first.has(apiId)) first.set(apiId, row.uuid)
      if (selected.has(message.id)) rows.push({ component: 'AssistantMessage', messageId: message.id, uuid: row.uuid, sessionId, text: row.text, start: row.start, end: row.end, isFirstOfReply: !apiId || first.get(apiId) === row.uuid })
    }
  }
  return selectClaudeToolGroupRows(rows.filter(row => !duplicates.has(row.component === 'ToolResult' ? `tool-result:${row.uuid}` : (row.component === 'ToolUse' || row.component === 'ToolProgress') ? `tool-use:${row.uuid}` : row.uuid)), candidates, nativeGroups, selected)
}
