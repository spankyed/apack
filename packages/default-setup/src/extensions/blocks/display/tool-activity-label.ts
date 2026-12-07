/** Labels for the settled and in-progress tool activity shown in chat. */

export interface ToolActivityEntry {
  id: string
  tool: string
  summary: string
  status: 'running' | 'ok' | 'denied' | 'error' | 'interrupted'
  durationMs?: number
  outputSummary?: string
  details?: { input?: unknown; output?: string; error?: string }
}

function presentVerb(tool: string): string {
  switch (tool) {
    case 'Read': return 'Reading'
    case 'Write': return 'Writing'
    case 'Edit': return 'Editing'
    case 'Glob':
    case 'Grep': return 'Searching'
    case 'Bash': return 'Running'
    case 'WebFetch': return 'Fetching'
    case 'WebSearch': return 'Searching'
    case 'Task': return 'Delegating'
    case 'NotebookEdit': return 'Editing'
    default: return 'Running'
  }
}

function pastVerb(tool: string): string {
  switch (tool) {
    case 'Read': return 'Read'
    case 'Write': return 'Wrote'
    case 'Edit': return 'Edited'
    case 'Glob':
    case 'Grep': return 'Searched'
    case 'Bash': return 'Ran'
    case 'WebFetch': return 'Fetched'
    case 'WebSearch': return 'Searched'
    case 'Task': return 'Delegated'
    case 'NotebookEdit': return 'Edited'
    default: return 'Ran'
  }
}

function noun(tool: string, n: number): string {
  const plural = n !== 1
  switch (tool) {
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'NotebookEdit': return plural ? 'files' : 'file'
    case 'Glob':
    case 'Grep':
    case 'WebSearch': return plural ? 'searches' : 'search'
    case 'Bash': return plural ? 'commands' : 'command'
    case 'WebFetch': return plural ? 'pages' : 'page'
    case 'Task': return plural ? 'tasks' : 'task'
    default: return plural ? 'tools' : 'tool'
  }
}

function groupByTool(entries: ToolActivityEntry[]): Array<{ tool: string; count: number }> {
  const counts = new Map<string, number>()
  for (const e of entries) counts.set(e.tool, (counts.get(e.tool) ?? 0) + 1)
  return Array.from(counts.entries()).map(([tool, count]) => ({ tool, count }))
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${(ms / 1000).toFixed(1)}s`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const mins = Math.floor(ms / 60_000)
  const secs = Math.round((ms % 60_000) / 1000)
  return `${mins}m ${secs}s`
}

export function computeLabel(
  entries: ToolActivityEntry[],
  state: 'streaming' | 'awaiting-response' | 'done' | 'error',
  phase?: string,
): string {
  if (state === 'awaiting-response') return 'Waiting for your response'
  const streamingLabel = phase === 'Plan' ? 'Planning' : 'Working'
  if (entries.length === 0) {
    return state === 'streaming' ? streamingLabel : 'No activity'
  }

  const running = entries.filter(e => e.status === 'running')
  if (state === 'done' || state === 'error') {
    const completed = entries.filter(entry => entry.status === 'ok')
    const groups = groupByTool(completed)
    const label = groups.length <= 2
      ? groups.map(({ tool, count }, index) => {
        const verb = pastVerb(tool)
        return `${index === 0 ? verb : verb.toLowerCase()} ${count} ${noun(tool, count)}`
      }).join(', ')
      : `Ran ${completed.length} tools`
    const errors = entries.filter(entry => entry.status === 'error').length
    const denied = entries.filter(entry => entry.status === 'denied').length
    const interrupted = entries.filter(entry => entry.status === 'interrupted').length
    return [
      label,
      errors && `${errors} error${errors === 1 ? '' : 's'}`,
      denied && `${denied} tool${denied === 1 ? '' : 's'} denied`,
      interrupted && `${interrupted} tool${interrupted === 1 ? '' : 's'} interrupted`,
    ].filter(Boolean).join(' · ') || 'No completed tools'
  }

  const groups = groupByTool(entries)

  if (running.length === 1 && running[0].tool === 'Bash') {
    const bash = running[0]
    const secs = bash.durationMs ? Math.round(bash.durationMs / 1000) : 0
    const dur = secs >= 5 ? ` (${secs}s)` : ''
    return `Running bash${dur}`
  }

  if (groups.length === 1) {
    const { tool, count } = groups[0]
    return `${presentVerb(tool)} ${count} ${noun(tool, count)}`
  }

  return streamingLabel
}

export function computeBadge(
  entries: ToolActivityEntry[],
  state: 'streaming' | 'awaiting-response' | 'done' | 'error',
  totalDurationMs?: number,
): string | null {
  if (state === 'streaming' || state === 'awaiting-response') return null
  if (entries.length === 0) return null
  const count = entries.length
  if (totalDurationMs != null && totalDurationMs > 0) {
    return `${count} · ${formatDuration(totalDurationMs)}`
  }
  return `${count}`
}
