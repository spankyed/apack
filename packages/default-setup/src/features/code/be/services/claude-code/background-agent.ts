import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { ClaudeBackgroundAgentListItem, ClaudeBackgroundAgentView } from '../../../common/native-background.ts'
import type { ClaudeBackgroundDesktopOwner } from './background-status-observer.ts'
import { parseClaudeNativeTaskResult } from './terminal-tasks.ts'

const readSelection = z.object({
  selection: z.object({
    sessionId: z.string(),
    sequence: z.number().int().positive(),
    view: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('main') }),
      z.object({ kind: z.literal('agent'), taskId: z.string().min(1).max(256).optional() }),
    ]),
  }),
})

const selections = new WeakMap<ClaudeBackgroundDesktopOwner, ClaudeBackgroundAgentView>()
const operating = new WeakSet<ClaudeBackgroundDesktopOwner>()

export function matchesClaudeBackgroundAgent(owner: ClaudeBackgroundDesktopOwner, target: ClaudeBackgroundAgentView) {
  const selected = selections.get(owner)
  return selected?.taskId === target.taskId && selected.revision === target.revision && selected.selectionId === target.selectionId
}

/** A raw terminal can change the selected view while the desktop does not observe it. */
export function retireClaudeBackgroundAgent(owner: ClaudeBackgroundDesktopOwner) {
  selections.delete(owner)
}

async function requestAgent(owner: ClaudeBackgroundDesktopOwner, operation: 'view' | 'list' | 'foreground' | 'background' | 'inspect', target?: Pick<ClaudeBackgroundAgentView, 'taskId' | 'revision'>, before?: string) {
  const sessionId = owner.identity.activeSessionId
  const result = await owner.transport.request({
    subtype: 'apack_background_agent_control', operation, session_id: sessionId,
    ...(target && {task_id: target.taskId, view_revision: target.revision}),
    ...(before !== undefined && {before}),
  })
  const {selection} = readSelection.parse(result)
  if (selection.sessionId !== sessionId) throw Error('Background Agent worker changed')
  return {result, ...selection}
}

const agentList = z.object({
  agents: z.array(z.object({taskId: z.string().min(1).max(256), name: z.string().max(256), status: z.string().max(64)})).max(256),
})

export async function listClaudeBackgroundAgents(owner: ClaudeBackgroundDesktopOwner): Promise<ClaudeBackgroundAgentListItem[]> {
  const response = await requestAgent(owner, 'list')
  return agentList.parse(response.result).agents
}

export async function selectClaudeBackgroundAgent(owner: ClaudeBackgroundDesktopOwner, taskId: string, source?: ClaudeBackgroundAgentView) {
  if (operating.has(owner)) throw Error('Another background Agent action is in progress')
  operating.add(owner)
  try {
    if (source) {
      if (taskId !== source.taskId || !matchesClaudeBackgroundAgent(owner, source)) throw Error('Background Agent selection changed')
      const facts = await requestAgent(owner, 'background', source)
      if (facts.view.kind !== 'main') throw Error('Background conversation was not restored')
      selections.delete(owner)
      return
    }
    const current = await requestAgent(owner, 'view')
    const facts = current.view.kind === 'main'
      ? await requestAgent(owner, 'foreground', {taskId, revision: current.sequence})
      : current
    if (facts.view.kind !== 'agent' || facts.view.taskId !== taskId) throw Error('A different Agent is selected in the background session')
    return retainSelection(owner, taskId, facts.sequence)
  } finally {
    operating.delete(owner)
  }
}

function retainSelection(owner: ClaudeBackgroundDesktopOwner, taskId: string, revision: number) {
  const prior = selections.get(owner)
  if (prior?.taskId === taskId && prior.revision === revision) return prior
  const selected = {taskId, revision, selectionId: randomUUID()}
  selections.set(owner, selected)
  return selected
}

/** Adopt only the native view reported by the completed command. */
export async function adoptClaudeBackgroundView(owner: ClaudeBackgroundDesktopOwner, revision: number, taskId?: string) {
  const current = await requestAgent(owner, 'view')
  if (current.sequence !== revision || (taskId === undefined
    ? current.view.kind !== 'main'
    : current.view.kind !== 'agent' || current.view.taskId !== taskId)) {
    throw Error('Native session selection changed. Your draft was kept.')
  }
  if (taskId !== undefined) return retainSelection(owner, taskId, revision)
  selections.delete(owner)
}

export async function readClaudeBackgroundAgent(owner: ClaudeBackgroundDesktopOwner, target: ClaudeBackgroundAgentView, before?: string) {
  if (!matchesClaudeBackgroundAgent(owner, target)) throw Error('Background Agent selection changed')
  const facts = await requestAgent(owner, 'inspect', target, before)
  if (!matchesClaudeBackgroundAgent(owner, target) || facts.view.kind !== 'agent'
    || facts.view.taskId !== target.taskId || facts.sequence !== target.revision) throw Error('Background Agent selection changed')
  const {details} = parseClaudeNativeTaskResult(facts.result, owner.identity.activeSessionId)
  if (details?.taskId !== target.taskId) throw Error('Background Agent transcript changed')
  return details
}
