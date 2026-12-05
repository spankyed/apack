import { createClaudeTerminalStatus } from './terminal-status.ts'

interface ClaudeBackgroundHelperScope {
  sessionId: string
  pid: number
  generation: string
  policyKey: string
  command: string | null
  agents: unknown[]
}

/** Child helper results decorate only tasks admitted by the current original worker. */
export function createClaudeBackgroundHelperProjection() {
  let scope: ClaudeBackgroundHelperScope | undefined
  let projection: ReturnType<typeof createClaudeTerminalStatus> | undefined
  let latestStartedAt: bigint | undefined
  function canAccept(value: unknown): value is Record<string, unknown> & { startedAt: string } {
    if (!scope?.command || !projection || !value || typeof value !== 'object' || Array.isArray(value)) return false
    const event = value as Record<string, unknown>
    return event.kind === 'subagent' && event.sessionId === scope.sessionId && event.parentPid === scope.pid
      && event.generation === scope.generation && event.policyKey === scope.policyKey && event.command === scope.command
      && typeof event.startedAt === 'string' && /^[0-9]{1,30}$/.test(event.startedAt)
      && (latestStartedAt === undefined || BigInt(event.startedAt) > latestStartedAt)
  }
  return {
    configure(next: ClaudeBackgroundHelperScope) {
      const changed = !scope || [next.sessionId, next.pid, next.generation, next.policyKey, next.command]
        .some((value, index) => value !== [scope!.sessionId, scope!.pid, scope!.generation, scope!.policyKey, scope!.command][index])
      if (changed) {
        projection = createClaudeTerminalStatus(next.sessionId)
        latestStartedAt = undefined
      }
      scope = { ...next, agents: [...next.agents] }
      if (!projection!.updateSession(next.sessionId, next.agents)) {
        scope = undefined
        projection = undefined
        return false
      }
      return true
    },
    canAccept,
    accept(value: unknown) {
      if (!projection || !canAccept(value) || !projection.accept(value)) return false
      latestStartedAt = BigInt(value.startedAt)
      return true
    },
    get tasks() { return projection?.tasks ?? [] },
    clear() { scope = undefined; projection = undefined; latestStartedAt = undefined },
  }
}
