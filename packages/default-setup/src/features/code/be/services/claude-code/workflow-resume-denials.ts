import type { ClaudeNativeTerminalOwner } from './terminal-owner.ts'

const workflowResumeDenials = new WeakMap<ClaudeNativeTerminalOwner, {
  sessionId: string; revision: number; runs: Map<string, number>
}>()

/** Compare with the watermark taken before dispatch, so a previous denial cannot release a fresh request. */
export function workflowResumeDenialRevision(owner: ClaudeNativeTerminalOwner, sessionId: string, runId?: string): number {
  const denials = workflowResumeDenials.get(owner)
  if (!denials || denials.sessionId !== sessionId) return 0
  return runId === undefined ? denials.revision : denials.runs.get(runId) ?? 0
}

export function recordWorkflowResumeDenial(owner: ClaudeNativeTerminalOwner, sessionId: string, runId: string): void {
  const previous = workflowResumeDenials.get(owner)
  const denials = previous?.sessionId === sessionId ? previous : {
    sessionId, revision: 0, runs: new Map<string, number>(),
  }
  denials.runs.delete(runId)
  denials.runs.set(runId, ++denials.revision)
  if (denials.runs.size > 256) {
    for (const oldest of denials.runs.keys()) {
      denials.runs.delete(oldest)
      break
    }
  }
  workflowResumeDenials.set(owner, denials)
}
