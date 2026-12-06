import { claudeRewindAction } from '#features/code/common/native-rewind.ts'
import { ClaudeQuestionPartialAnswerSchema, ClaudeQuestionImagesSchema } from '#features/code/common/native-question.ts'
import { parseClaudeDecisionPauseScope } from '#features/code/common/native-decision-pause.ts'
import { createLogger } from '@apackdev/sdk/logger'
import { createClaudeSelectionReply } from '#features/code/be/services/claude-code/ui-selection-reply.ts'
import { services, type EntityId } from '#generated/services.ts'
import { repository } from '#generated/repository.ts'
import { selectClaudeTranscriptRows } from '#features/code/be/services/claude-code/ui-transcript-rows.ts'
import { randomUUID, createHash } from 'node:crypto'
import { prepareClaudeMemoryPath } from '#features/code/be/services/claude-code/memory-files.ts'
import type { ClaudePromptHostRequest, ClaudePromptHostResponse } from '#generated/types.ts'
import type { ClaudePromptHost } from '#features/code/be/services/claude-code/ui-prompt-host.ts'
import { getClaudeUiOwner } from '#features/code/be/services/claude-code/ui-owner.ts'
import { mountClaudeUi } from '#features/code/be/services/claude-code/ui-mount.ts'
import type { ClaudeUiMountState } from '#features/code/be/services/claude-code/ui-presentation.ts'
import type { ClaudeUiOwner } from '#features/code/be/services/claude-code/ui-mount.ts'
import type { ClaudeMemoryRequest, ClaudeUiViewRequest, ClaudeVimRequest, OutgoingThreadsEvents } from './types.ts'
import type { Reply } from '@apackdev/sdk/events'
import { registerThreadTeardown } from './thread-teardown.ts'

type ClaudePromptHostOperation = { [Kind in ClaudePromptHostRequest['kind']]: Omit<Extract<ClaudePromptHostRequest, { kind: Kind }>, 'requestId' | 'revision' | 'expiresAt'> }[ClaudePromptHostRequest['kind']]

interface ClaudeUiView {
  promptFocused: boolean
  client: string
  resumeKey: string
  attachmentId?: string
  threadId: string
  mountId: string
  nativeView?: import('#features/code/common/native-terminal.ts').ClaudeNativeAgentUiTarget
  backgroundView?: import('#features/code/common/native-background.ts').ClaudeBackgroundUiTarget
  expires: number
  messageIds: Set<string>
  userExpansion: Map<string, boolean>
  blockExpansion: Map<string, ReadonlySet<number>>
  reply: Reply<OutgoingThreadsEvents>
  state: ClaudeUiMountState
  pendingPrompt?: { requestId: string; kind: ClaudePromptHostRequest['kind']; finish(answer?: ClaudePromptHostResponse): void }
  owner?: ClaudeUiOwner
  mount?: ReturnType<typeof mountClaudeUi>
}
const logger = createLogger('claude-ui')
const views = new Map<string, ClaudeUiView>()
const retiredMounts = new Map<string, { threadId: string; expires: number }>()
const retiring = new Set<{ client: string; threadId: string; done: Promise<void> }>()
function retire(view: ClaudeUiView): void {
  if (!view.mount) return
  const entry = { client: view.client, threadId: view.threadId, done: view.mount.dispose() }
  retiring.add(entry)
  void entry.done.finally(() => retiring.delete(entry)).catch(() => {})
}
/** Release only this window's hosts, including detachments already started by unmount. */
export async function releaseClaudeUiViews(client: string, threadId: string): Promise<void> {
  for (const [key, view] of views) if (view.client === client && view.threadId === threadId) drop(key, view)
  await Promise.all([...retiring].filter(view => view.client === client && view.threadId === threadId).map(view => view.done))
}
/** An abandoned theme preview affects the shared writer even during the reconnect grace period. */
export function disconnectClaudeThemePickers(client: string): void {
  for (const [key, view] of views) {
    if (view.client === client && view.mount?.hasThemePicker) drop(key, view, true)
  }
}
const viewTransitions = new Map<string, number>()
/** Native Agent selection is shared by the session, so every window must release its old host. */
export async function suspendClaudeUiThreadViews(threadId: string): Promise<() => void> {
  viewTransitions.set(threadId, (viewTransitions.get(threadId) ?? 0) + 1)
  let released = false
  const resume = () => {
    if (released) return
    released = true
    const remaining = (viewTransitions.get(threadId) ?? 1) - 1
    if (remaining) viewTransitions.set(threadId, remaining)
    else {
      viewTransitions.delete(threadId)
      for (const view of views.values()) if (view.threadId === threadId) bind(view)
    }
  }
  for (const view of views.values()) if (view.threadId === threadId) {
    view.pendingPrompt?.finish()
    retire(view)
    view.mount = undefined; view.owner = undefined; view.attachmentId = undefined
    publish(view, { status: 'disconnected' })
  }
  try { await Promise.all([...retiring].filter(view => view.threadId === threadId).map(view => view.done)) }
  catch (error) { resume(); throw error }
  return resume
}
let timer: ReturnType<typeof setInterval> | undefined
const validId = (id: string) => /^[0-9a-f-]{36}$/i.test(id)
const validNativeBinding = (id: unknown) => typeof id === 'string' && id.length > 0 && id.length <= 256
const keyOf = (client: string, mountId: string) => JSON.stringify([client, mountId])
const viewCurrent = (view: ClaudeUiView) => views.get(keyOf(view.client, view.mountId)) === view
const sameNativeView = (first: ClaudeUiView['nativeView'], second: ClaudeUiView['nativeView']) => first?.ownerId === second?.ownerId && first?.sessionId === second?.sessionId && first?.revision === second?.revision && first?.taskId === second?.taskId

const sameBackgroundView = (first: ClaudeUiView['backgroundView'], second: ClaudeUiView['backgroundView']) => first?.ownerId === second?.ownerId && first?.parentSessionId === second?.parentSessionId && first?.sessionId === second?.sessionId && first?.jobSessionId === second?.jobSessionId && first?.jobId === second?.jobId && first?.pid === second?.pid && first?.processStart === second?.processStart && first?.agent?.taskId === second?.agent?.taskId && first?.agent?.revision === second?.agent?.revision && first?.agent?.selectionId === second?.agent?.selectionId

function publish(view: ClaudeUiView, state: ClaudeUiMountState): void {
  view.state = state
  view.reply({ type: 'CLAUDE_UI_STATE', threadId: view.threadId, mountId: view.mountId, resumeKey: view.resumeKey, attachmentId: view.attachmentId, state })
}
function drop(key: string, view: ClaudeUiView, retired = false): void {
  if (retired) retiredMounts.set(key, { threadId: view.threadId, expires: Date.now() + 30000 })
  views.delete(key)
  view.pendingPrompt?.finish()
  // A stopped thread can remain visible; explicitly retire the frontend drawing as well.
  try { publish(view, { status: 'disconnected' }) } catch { /* window already closed */ }
  retire(view)
  if (!views.size && timer) { clearInterval(timer); timer = undefined }
}
function bind(view: ClaudeUiView): void {
  if (viewTransitions.has(view.threadId)) return
  const owner = getClaudeUiOwner(view.threadId, view.nativeView, view.backgroundView)
  if (owner === view.owner) { view.mount?.refreshTranscript(); return }
  view.pendingPrompt?.finish()
  retire(view)
  view.mount = undefined
  view.owner = owner
  if (!owner) { view.attachmentId = undefined; publish(view, { status: 'disconnected' }); return }
  const attachmentId = randomUUID()
  view.attachmentId = attachmentId
  let promptQueue: Promise<unknown> = Promise.resolve()
  function ask(request: ClaudePromptHostOperation, signal: AbortSignal, expiresAt: number, expectedRevision?: number): Promise<ClaudePromptHostResponse | undefined> {
    const result = promptQueue.then(() => dispatch(request, signal, expiresAt, expectedRevision))
    promptQueue = result.then(() => undefined, () => undefined)
    return result
  }
  function dispatch(request: ClaudePromptHostOperation, signal: AbortSignal, expiresAt: number, expectedRevision?: number): Promise<ClaudePromptHostResponse | undefined> {
    if (signal.aborted || Date.now() >= expiresAt || !viewCurrent(view) || view.owner !== owner || getClaudeUiOwner(view.threadId, view.nativeView, view.backgroundView) !== owner) return Promise.resolve(undefined)
    if (expectedRevision !== undefined && (!view.promptFocused || view.mount?.promptRevision !== expectedRevision)) return Promise.resolve(undefined)
    // Queue each view's requests so Vue cannot collapse two host operations into one state update.
    if (view.pendingPrompt) return Promise.resolve(undefined)
    return new Promise(resolve => {
      const requestId = randomUUID()
      const finish = (answer?: ClaudePromptHostResponse) => {
        signal.removeEventListener('abort', aborted)
        if (view.pendingPrompt?.requestId === requestId) view.pendingPrompt = undefined
        resolve(answer)
      }
      const aborted = () => finish()
      view.pendingPrompt = { requestId, kind: request.kind, finish }
      signal.addEventListener('abort', aborted, { once: true })
      try { view.reply({ type: 'CLAUDE_PROMPT_HOST_REQUEST', threadId: view.threadId, mountId: view.mountId, request: { ...request, requestId, expiresAt, revision: view.mount?.promptRevision ?? 0 } }) } catch { finish() }
    })
  }
  const promptHost: ClaudePromptHost = {
    available: () => viewCurrent(view) && view.owner === owner && view.promptFocused,
    async read(signal, expiresAt) { const answer = await ask({ kind: 'read' }, signal, expiresAt); return answer?.kind === 'read' ? answer.box : undefined },
    async fill(input, signal, expiresAt) { const answer = await ask({ kind: 'fill', input }, signal, expiresAt); return answer?.kind === 'fill' ? { filled: answer.filled, change: answer.change } : false },
    async selection(signal, expiresAt) {
      const reply = await createClaudeSelectionReply(signal, expiresAt, () => viewCurrent(view) && view.owner === owner)
      if (!reply.url) return undefined
      try {
        const [selection, acknowledgement] = await Promise.all([reply.result, ask({ kind: 'selection', replyUrl: reply.url }, signal, expiresAt)])
        return acknowledgement?.kind === 'selection' && acknowledgement.submitted && !signal.aborted && viewCurrent(view) && view.owner === owner ? selection : undefined
      } finally { reply.close() }
    },
    async copy(text, signal, expiresAt) { const answer = await ask({ kind: 'copy', text }, signal, expiresAt); return answer?.kind === 'copy' && answer.copied },
    async suggest(text, signal, expiresAt) { const answer = await ask({ kind: 'suggest', text }, signal, expiresAt); return answer?.kind === 'suggest' && answer.shown },
  }
  view.mount = mountClaudeUi({ owner, promptHost: view.backgroundView?.agent ? undefined : promptHost, nativeView: owner.nativeView,
    offerPrediction: !view.nativeView && !view.backgroundView && owner.subscribePrediction ? (text, revision, lifetime) => {
      const timeout = 1000
      const signal = AbortSignal.any([lifetime, AbortSignal.timeout(timeout)])
      return ask({ kind: 'suggest', text }, signal, Date.now() + timeout, revision)
    } : undefined,
    pauseQuestion: !view.backgroundView ? async (row, ownerId) => {
      if (!viewCurrent(view) || view.owner !== owner || getClaudeUiOwner(view.threadId, view.nativeView) !== owner || owner.question?.ownerId !== ownerId) throw Error('Native question owner changed');
      const result = await services.action.executeIfFound('CC: Pause Turn', { threadId: view.threadId, nativeDecision: { ...row, ownerId, toolName: 'AskUserQuestion' } });
      if (result?.success !== true) throw Error(typeof result?.reason === 'string' ? result.reason : 'Native question cancellation was not acknowledged');
    } : undefined,
    question: () => {
      const raw = repository.threadQueries.byId(view.threadId as EntityId)?.context?.claudeCode?.pendingControlRequest
      if (!raw || typeof raw !== 'object') return undefined
      const pending = raw as { toolName?: unknown; approvalMessageId?: unknown; nativeTerminal?: Record<string, unknown> }
      const native = pending.nativeTerminal
      if (pending.toolName !== 'AskUserQuestion' || !native || native.ownerId !== owner.question?.ownerId || native.sessionId !== owner.sessionId) return undefined
      if (![pending.approvalMessageId, native.dialogId, native.revision, native.sessionId, native.requestId].every(value => typeof value === 'string')) return undefined
      return { messageId: pending.approvalMessageId as string, id: native.dialogId as string, revision: native.revision as string, sessionId: native.sessionId as string, requestId: native.requestId as string }
    },
    messages: groups => !view.nativeView && !view.backgroundView && view.messageIds.size && owner.sessionId ? selectClaudeTranscriptRows(repository.chatQueries.threadData(view.threadId as EntityId)?.messages ?? [], owner.sessionId, view.messageIds, view.userExpansion, view.blockExpansion, groups) : [],
    isCurrent: () => viewCurrent(view) && getClaudeUiOwner(view.threadId, view.nativeView, view.backgroundView) === owner,
    requestFocus: (focusId, revision, paneId) => {
      if (viewCurrent(view) && view.attachmentId === attachmentId && view.owner === owner) view.reply({ type: 'CLAUDE_UI_FOCUS_STATE', threadId: view.threadId, mountId: view.mountId, attachmentId, result: { revision, moved: true, focusId, ...(paneId ? { paneId } : {}) } })
    },
    publish: state => { if (viewCurrent(view) && view.owner === owner) publish(view, state) },
  })
}

/** Route only through the submitting window's existing native UI attachment. */
export async function submitClaudeParentCommand(client: string, threadId: string, mountId: string, attachmentId: string | undefined, revision: number, text: string, hasReferences: boolean) {
  const key = keyOf(client, mountId), view = views.get(key)
  if (!view || view.threadId !== threadId || view.nativeView || view.backgroundView || view.expires <= Date.now()) throw new Error('Claude composer is not attached')
  bind(view)
  if (!view.mount || !attachmentId || view.attachmentId !== attachmentId) throw new Error('Claude composer changed before command execution')
  return view.mount.submitParentCommand(revision, text, hasReferences)
}

/** Keep modal key state with the exact editor that requested it. */
export async function operateClaudeVim(
  request: ClaudeVimRequest, client: string | undefined, signal: AbortSignal,
  ownsBackgroundTerminal?: (client: string, threadId: string) => boolean,
) {
  const { threadId, mountId, attachmentId, input } = request
  if (!client || !validId(mountId) || !validId(attachmentId)) throw new Error('Claude Vim composer is not attached')
  const view = views.get(keyOf(client, mountId))
  if (!view || view.threadId !== threadId || view.expires <= Date.now()) throw new Error('Claude Vim composer is not attached')
  const canEditHere = () => !view.backgroundView || ownsBackgroundTerminal?.(client, threadId) === false
  if (!canEditHere()) throw new Error('Background Vim input is owned by the native terminal')
  bind(view)
  const mount = view.mount
  if (!mount) throw new Error('Claude Vim composer is not attached')
  const current = () => {
    signal.throwIfAborted()
    if (!viewCurrent(view) || view.client !== client || view.expires <= Date.now()
      || view.mount !== mount || view.attachmentId !== attachmentId || !canEditHere()
      || view.owner !== getClaudeUiOwner(threadId, view.nativeView, view.backgroundView)) {
      throw new Error('Claude Vim composer changed')
    }
  }
  current()
  const result = await mount.vim(input)
  current()
  return result
}

/** Keep a settings request bound to the initiating window's live main attachment. */
export async function operateClaudeMemory(request: ClaudeMemoryRequest, client: string | undefined, signal: AbortSignal) {
  const { threadId, mountId, attachmentId, sessionId, ownerId, action } = request
  if (!client || !validId(mountId) || !validId(attachmentId) || !action) {
    throw new Error('A Claude memory operation requires a current window and view')
  }
  const view = views.get(keyOf(client, mountId))
  const owner = services.cli.claudeCode.getNativeTerminal(threadId)
  if (!owner || !view) throw new Error('Claude memory view changed')
  const current = () => {
    signal.throwIfAborted()
    if (!viewCurrent(view) || view.client !== client || view.threadId !== threadId
      || view.attachmentId !== attachmentId || view.expires <= Date.now() || view.nativeView || view.backgroundView
      || !view.owner || view.owner !== getClaudeUiOwner(threadId) || services.cli.claudeCode.getNativeTerminal(threadId) !== owner
      || owner.state.status !== 'live' || owner.state.ownerId !== ownerId || owner.state.sessionId !== sessionId
      || owner.state.view?.kind !== 'main') throw new Error('Claude memory view changed')
  }
  current()
  if (action.kind === 'read') {
    const dialog = await owner.getMemoryDialog()
    current()
    return { dialog }
  }
  if (action.kind === 'createInstruction' || action.kind === 'openFolder') {
    if (typeof action.path !== 'string') throw new Error('Invalid Claude memory path')
    const dialog = await owner.getMemoryDialog()
    const path = await prepareClaudeMemoryPath(dialog, action, current)
    current()
    return { path }
  }
  if ((action.kind !== 'setAutoMemory' && action.kind !== 'setAutoDream') || typeof action.enabled !== 'boolean') throw new Error('Invalid Claude memory operation')
  const { enabled } = action
  if (action.kind === 'setAutoDream') await owner.setAutoDream(enabled)
  else await owner.setAutoMemory(enabled)
  try {
    current()
    const dialog = await owner.getMemoryDialog()
    current()
    return { dialog, saved: enabled }
  } catch {
    return { saved: enabled }
  }
}

/** Delivery identity owns each mount. A heartbeat renews its lease without launching a process. */
export function handleClaudeUiView(event: ClaudeUiViewRequest, client?: string, reply?: Reply<OutgoingThreadsEvents>,
  ownsBackgroundTerminal?: (client: string, threadId: string) => boolean,
  completeBackgroundSessionTransfer?: (client: string, threadId: string, source: NonNullable<ClaudeUiView['backgroundView']>,
    command: {kind:'clear' | 'rewind'; id:string}, transfer: import('#features/code/be/services/claude-code/ui-mount.ts').ClaudeBackgroundSessionTransfer) => void): void {
  if (event.type === 'CLAUDE_UI_KEY') logger.debug('Native action key received', { mountId: event.mountId, sequence: event.sequence, client: !!client, reply: !!reply })
  if (!client || !validId(event.mountId) || !event.threadId || event.threadId.length > 256) return
  // A replaced frontend actor cannot receive replies. Its view can still retire its own
  // attachment using the credential issued before replacement, without claiming a new host.
  if (!reply) {
    if (event.type !== 'CLAUDE_UI_UNMOUNT' || !event.resumeKey || !validId(event.resumeKey)) return
    const previous = [...views.entries()].find(([, candidate]) => candidate.resumeKey === event.resumeKey)
    if (previous && previous[1].threadId === event.threadId && previous[1].mountId === event.mountId) drop(previous[0], previous[1], true)
    return
  }
  if (event.type === 'CLAUDE_UI_MOUNT' && typeof event.promptFocused !== 'boolean') return
  if ((event.type === 'CLAUDE_UI_MOUNT' || event.type === 'CLAUDE_UI_UNMOUNT') && event.resumeKey !== undefined && !validId(event.resumeKey)) return
  if (event.type === 'CLAUDE_UI_MOUNT' && event.messageIds !== undefined && (!Array.isArray(event.messageIds) || !event.messageIds.every(validNativeBinding))) return
  if (event.type === 'CLAUDE_UI_MOUNT' && event.userExpansion !== undefined && (!event.userExpansion || typeof event.userExpansion !== 'object' || Array.isArray(event.userExpansion) || !Object.entries(event.userExpansion).every(([id, value]) => id.length > 0 && id.length <= 256 && typeof value === 'boolean'))) return
  if (event.type === 'CLAUDE_UI_MOUNT' && event.blockExpansion !== undefined && (!event.blockExpansion || typeof event.blockExpansion !== 'object' || Array.isArray(event.blockExpansion) || !Object.entries(event.blockExpansion).every(([id, indices]) => id.length > 0 && id.length <= 256 && Array.isArray(indices) && indices.every(index => Number.isSafeInteger(index) && index >= 0)))) return
  if (event.type === 'CLAUDE_UI_MOUNT' && event.backgroundView !== undefined) {
    const target = event.backgroundView
    if (event.nativeView || !target || typeof target !== 'object' || ![target.ownerId, target.parentSessionId, target.sessionId, target.jobSessionId, target.jobId, target.processStart].every(validNativeBinding)
      || !Number.isSafeInteger(target.pid) || target.pid <= 1) return
    if (target.agent !== undefined && (!target.agent || !validNativeBinding(target.agent.taskId) || typeof target.agent.selectionId !== 'string' || !validId(target.agent.selectionId)
      || !Number.isSafeInteger(target.agent.revision) || target.agent.revision < 1)) return
  }
  if (event.type === 'CLAUDE_UI_MOUNT' && event.nativeView !== undefined) {
    const target = event.nativeView
    if (!target || typeof target !== 'object' || ![target.ownerId, target.sessionId, target.taskId].every(validNativeBinding) || !Number.isSafeInteger(target.revision) || target.revision < 1) return
  }
  const key = keyOf(client, event.mountId)
  // A queued heartbeat must never recreate a view after its explicit unmount.
  for (const [id, retired] of retiredMounts) if (retired.expires <= Date.now()) retiredMounts.delete(id)
  if (event.type === 'CLAUDE_UI_MOUNT' && retiredMounts.has(key)) return
  let view = views.get(key)
  if (!view && (event.type === 'CLAUDE_UI_MOUNT' || event.type === 'CLAUDE_UI_UNMOUNT') && event.resumeKey) {
    const previous = [...views.entries()].find(([, candidate]) => candidate.resumeKey === event.resumeKey)
    if (!previous || previous[1].expires <= Date.now()) {
      if (previous) drop(previous[0], previous[1])
      if (event.type === 'CLAUDE_UI_MOUNT') reply({ type: 'CLAUDE_UI_LEASE_EXPIRED', threadId: event.threadId, mountId: event.mountId, resumeKey: event.resumeKey })
      return
    }
    const [oldKey, candidate] = previous
    if (candidate.mountId !== event.mountId || candidate.threadId !== event.threadId || event.type === 'CLAUDE_UI_MOUNT' && (!sameNativeView(candidate.nativeView, event.nativeView) || !sameBackgroundView(candidate.backgroundView, event.backgroundView))) return
    if (event.type === 'CLAUDE_UI_UNMOUNT') { drop(oldKey, candidate, true); return }
    // Resume the same physical window; another connection needs its server-issued credential.
    views.delete(oldKey); candidate.pendingPrompt?.finish()
    candidate.client = client; candidate.reply = reply; candidate.resumeKey = randomUUID()
    views.set(key, candidate); view = candidate
  }
  if (view && view.threadId !== event.threadId) return
  if (view && event.type === 'CLAUDE_UI_MOUNT' && (!sameNativeView(view.nativeView, event.nativeView) || !sameBackgroundView(view.backgroundView, event.backgroundView))) return
  if (view && view.expires <= Date.now()) { drop(key, view); view = undefined }
  if (view?.backgroundView && event.type !== 'CLAUDE_UI_MOUNT' && event.type !== 'CLAUDE_UI_UNMOUNT'
    && ownsBackgroundTerminal?.(client, view.threadId)) return
  if (view?.backgroundView?.agent && !['CLAUDE_UI_MOUNT', 'CLAUDE_UI_UNMOUNT', 'CLAUDE_UI_AGENT_HISTORY',
    'CLAUDE_UI_AGENT_INPUT', 'CLAUDE_UI_SETTINGS', 'CLAUDE_UI_COMMAND_PANEL', 'CLAUDE_UI_COMMAND_DECISION',
    'CLAUDE_UI_PRESS', 'CLAUDE_UI_FIELD', 'CLAUDE_UI_SCROLL', 'CLAUDE_UI_TRANSCRIPT_LAYOUT'].includes(event.type)) return
  if (event.type === 'CLAUDE_PROMPT_HOST_RESPONSE') {
    if (!view) return
    bind(view)
    if (view.pendingPrompt?.requestId === event.requestId && view.pendingPrompt.kind === event.kind) view.pendingPrompt.finish(event)
    return
  }
  if (event.type === 'CLAUDE_UI_AGENTS_GESTURE') {
    if (!view) return
    bind(view); void view.mount?.agentsGesture(event.sequence, event.revision)
    return
  }
  if (event.type === 'CLAUDE_UI_BACKGROUND_REVIEW') {
    if (!view || !validId(event.panelId) || !validId(event.sourceRevision) || !['confirm', 'cancel'].includes(event.decision)) return
    bind(view); void view.mount?.backgroundReview(event.revision, event.panelId, event.sourceRevision, event.decision)
    return
  }
  if (event.type === 'CLAUDE_UI_SETTINGS') {
    if (!view || !validId(event.panelId) || !validId(event.requestId)) return
    bind(view); void view.mount?.settings(event.revision, event.panelId, event.requestId, event.action)
    return
  }
  if (event.type === 'CLAUDE_UI_COMMAND_PANEL') {
    if (!view || !validId(event.panelId) || event.text !== undefined && (view.backgroundView?.agent || typeof event.text !== 'string' || !event.text.length || event.text.length > 4096)) return
    const rewind = event.rewind === undefined ? undefined : claudeRewindAction.safeParse(event.rewind)
    if (rewind && (!rewind.success || event.text !== undefined)) return
    bind(view)
    const source = view.backgroundView
    if (event.rewindDraftAdopted !== undefined) {
      if (event.rewindDraftAdopted === true && source && !source.agent && !rewind && event.text === undefined)
        void view.mount?.acknowledgeRewindDraft(event.revision, event.panelId)
      return
    }
    void view.mount?.agentPanel(event.revision, event.panelId, event.text, rewind?.data).then(transfer => {
      if (transfer && source) completeBackgroundSessionTransfer?.(client, event.threadId, source, {kind:'rewind', id:event.panelId}, transfer)
    })
    return
  }
  if (event.type === 'CLAUDE_UI_COMMAND_DECISION') {
    if (!view || !validId(event.commandId) || !['confirm', 'cancel'].includes(event.decision)) return
    bind(view)
    const source = view.backgroundView
    void view.mount?.answerAgentCommand(event.revision, event.commandId, event.decision).then(reset => {
      if (reset && source?.agent) completeBackgroundSessionTransfer?.(client, event.threadId, source, {kind:'clear', id:event.commandId}, reset)
    })
    return
  }
  if (event.type === 'CLAUDE_UI_AGENT_HISTORY') {
    if ((!view?.nativeView && !view?.backgroundView?.agent) || typeof event.before !== 'string' || !event.before || event.before.length > 256) return
    bind(view)
    void view.mount?.loadEarlierAgentMessages(event.before)
    return
  }
  if (event.type === 'CLAUDE_UI_BACKGROUND_REWIND') {
    if (!view?.backgroundView || view.backgroundView.agent || !validId(event.attachmentId)) return
    bind(view)
    if (view.attachmentId === event.attachmentId) void view.mount?.openBackgroundRewind(event.revision)
    return
  }
  if (event.type === 'CLAUDE_UI_AGENT_INPUT') {
    if ((!view?.nativeView && !view?.backgroundView?.agent) || !validId(event.attachmentId) || typeof event.text !== 'string') return
    bind(view)
    if (event.attachmentId !== view.attachmentId) return
    void view.mount?.submitAgent(event.revision, event.text)
    return
  }
  if (event.type === 'CLAUDE_UI_NOTICE') {
    if (!view) return
    bind(view)
    view.mount?.notice(event)
    return
  }
  if (event.type === 'CLAUDE_UI_TRANSCRIPT_LAYOUT') {
    if (!view) return
    bind(view)
    view.mount?.transcriptLayout(event)
    return
  }
  if (event.type === 'CLAUDE_UI_SCROLL') {
    if (!view) return
    bind(view)
    view.mount?.scroll(event)
    return
  }
  if (event.type === 'CLAUDE_UI_PANE') {
    if (!view) return
    bind(view)
    void view.mount?.pane(event)?.catch(() => { /* A failed operation retains the native roster. */ })
    return
  }
  if (event.type === 'CLAUDE_UI_FOCUS') {
    if (!view || !validId(event.attachmentId)) return
    bind(view)
    const target = view, mount = target.mount
    const { type: _, threadId: __, mountId: ___, attachmentId, ...focus } = event
    if (!mount || target.attachmentId !== attachmentId) return
    void mount.focus(focus).then(result => {
      if (result && viewCurrent(target) && target.mount === mount && getClaudeUiOwner(target.threadId, target.nativeView, target.backgroundView) === target.owner) target.reply({ type: 'CLAUDE_UI_FOCUS_STATE', threadId: target.threadId, mountId: target.mountId, attachmentId, result })
    }).catch(() => { /* focus failure must not replace or disable the live drawing */ })
    return
  }
  if (event.type === 'CLAUDE_PROMPT_AUTOCOMPLETE') {
    if (!view || !validId(event.attachmentId)) return
    bind(view)
    const target = view, mount = target.mount
    const { type: _, threadId: __, mountId: ___, attachmentId, ...box } = event
    if (!mount || target.attachmentId !== attachmentId) return
    void mount.autocompletePrompt(box).then(result => {
      if (result && viewCurrent(target) && target.mount === mount && getClaudeUiOwner(target.threadId, target.nativeView, target.backgroundView) === target.owner) {
        target.reply({ type: 'CLAUDE_PROMPT_COMPLETIONS', threadId: target.threadId, mountId: target.mountId, attachmentId, result })
      }
    }).catch(() => { /* delivery connection closed */ })
    return
  }
  if (event.type === 'CLAUDE_PROMPT_EDIT') {
    if (!view || !validId(event.attachmentId)) return
    bind(view)
    const target = view, mount = target.mount
    const { type: _, threadId: __, mountId: ___, attachmentId, ...box } = event
    if (!mount || target.attachmentId !== attachmentId) return
    void mount.editPrompt(box).then(result => {
      if (result && viewCurrent(target) && target.mount === mount && getClaudeUiOwner(target.threadId, target.nativeView, target.backgroundView) === target.owner) {
        target.reply({ type: 'CLAUDE_PROMPT_STATE', threadId: target.threadId, mountId: target.mountId, attachmentId, result })
      }
    }).catch(() => { /* delivery connection closed */ })
    return
  }
  if (event.type === 'CLAUDE_UI_UNMOUNT') {
    if (view) drop(key, view, true)
    else retiredMounts.set(key, { threadId: event.threadId, expires: Date.now() + 30000 })
    return
  }
  if(event.type==='CLAUDE_UI_CLIENT'){
    if(!view||!validId(event.id))return
    bind(view)
    void view.mount?.clientEvent({id:event.id,sequence:event.sequence,event:event.event}).catch(()=>{})
    return
  }
  if (event.type === 'CLAUDE_UI_KEY') {
    if (!view || !validId(event.attachmentId) || !Number.isSafeInteger(event.sequence) || event.sequence < 1) return
    bind(view)
    const target = view, mount = target.mount
    const { attachmentId } = event
    if (target.attachmentId !== attachmentId) return
    // Trace acknowledgement lifetime without recording the key, prompt or callback authority.
    const identity = { mountId: target.mountId, sequence: event.sequence }
    logger.debug('Native action key routing', { ...identity, attached: !!mount })
    if (mount) void mount.key({ revision: event.revision, event: event.event }).then(result => {
      const currentView = viewCurrent(target), currentMount = target.mount === mount && target.attachmentId === attachmentId
      const currentOwner = currentView && currentMount && getClaudeUiOwner(target.threadId, target.nativeView, target.backgroundView) === target.owner
      logger.debug('Native action key completion', { ...identity, handled: result.handled, currentView, currentMount, currentOwner })
      if (currentView && currentMount && currentOwner) {
        target.reply({ type: 'CLAUDE_UI_KEY_RESULT', threadId: target.threadId, mountId: target.mountId, attachmentId, sequence: event.sequence, handled: result.handled, actionKeys: target.state.actionKeys })
      }
    }).catch(() => { logger.debug('Native action key acknowledgement unavailable', identity) })
    return
  }
  if (event.type === 'CLAUDE_UI_APPROVAL_ANSWER') {
    if (!view || !view.backgroundView || !validId(event.frameId) || !event.answer || typeof event.answer !== 'object' || JSON.stringify(event.answer).length > 210000) return
    bind(view)
    void view.mount?.answerApproval(event.frameId, event.answer)
    return
  }
  if(event.type==='CLAUDE_UI_DECISION_PAUSE') {
    if(!view||view.backgroundView)return;
    const scope=parseClaudeDecisionPauseScope(event.scope);if(!scope)return;
    bind(view);const owner=view.owner;
    const identity={threadId:event.threadId,mountId:event.mountId,messageId:scope.messageId,ownerId:scope.ownerId};
    logger.info('Native decision Pause received',identity);
    if(!owner||owner.question?.ownerId!==scope.ownerId||getClaudeUiOwner(view.threadId,view.nativeView)!==owner){logger.info('Native decision Pause completed',{...identity,handled:false});return;}
    void services.action.executeIfFound('CC: Pause Turn',{threadId:view.threadId,nativeDecision:scope}).then(result=>{
      logger.info('Native decision Pause completed',{...identity,handled:result?.success===true});
    }).catch(()=>logger.warn('Native decision Pause failed',identity));
    return;
  }
  if(event.type==='CLAUDE_UI_QUESTION_PAUSE') {
    if(!view||view.backgroundView||typeof event.messageId!=='string'||event.messageId.length>512||!validId(event.token))return;
    bind(view);
    const identity = { threadId: event.threadId, mountId: event.mountId, messageId: event.messageId, ownerId: view.owner?.question?.ownerId, tokenDigest: createHash('sha256').update(event.token).digest('hex') };
    logger.info('Native question Pause received', identity);
    void Promise.resolve(view.mount?.pauseQuestion(event.messageId,event.token)).then(handled => {
      logger.info('Native question Pause completed', { ...identity, handled: handled === true });
    }).catch(() => logger.warn('Native question Pause failed', identity));
    return;
  }
  if(event.type==='CLAUDE_UI_QUESTION_REJECT') {
    if(!view||typeof event.messageId!=='string'||event.messageId.length>512||!validId(event.token))return
    bind(view);void view.mount?.rejectQuestion(event.messageId,event.token);return
  }
  if (event.type === 'CLAUDE_UI_QUESTION_PARTIAL') {
    if (!view?.promptFocused || view.backgroundView || typeof event.messageId !== 'string' ||
        event.messageId.length > 512 || !validId(event.token) || !event.answer ||
        JSON.stringify(event.answer).length > 131072) return
    const answer = ClaudeQuestionPartialAnswerSchema.safeParse(event.answer)
    const images = event.images === undefined ? undefined : ClaudeQuestionImagesSchema.safeParse(event.images)
    if (!answer.success || images && !images.success) return
    bind(view)
    void view.mount?.stageQuestionPartial(event.messageId, event.token, event.sequence, answer.data, images?.data)
    return
  }
  if (event.type === 'CLAUDE_UI_QUESTION_ANSWER') {
    if (!view || !view.backgroundView || typeof event.messageId !== 'string' || event.messageId.length > 512 || !validId(event.token) || (event.decision !== undefined && event.decision !== 'clarify') || !event.answer || typeof event.answer !== 'object' || JSON.stringify(event.answer).length > 131072) return
    bind(view)
    const images = event.images === undefined ? undefined : ClaudeQuestionImagesSchema.safeParse(event.images)
    if (images && !images.success) return
    void view.mount?.answerQuestion(event.messageId, event.token, event.answer, event.decision, images?.data)
    return
  }
  if (event.type === 'CLAUDE_UI_PRESS' || event.type === 'CLAUDE_UI_FIELD') {
    if (!view || !validId(event.actionId)) return
    bind(view)
    const target = view
    const mount = target.mount
    const operation = event.type === 'CLAUDE_UI_PRESS' ? mount?.press(event.actionId, event.href) : mount?.field(event)
    void operation?.catch(error => {
      if (viewCurrent(target) && target.mount === mount && getClaudeUiOwner(target.threadId, target.nativeView, target.backgroundView) === target.owner) publish(target, { status: 'error', message: error instanceof Error ? error.message : 'Native UI action failed' })
    })
    return
  }
  if (!view) {
    if (views.size >= 256 || [...views.values()].filter(item => item.client === client).length >= 16) return
    view = { client, promptFocused: event.promptFocused, resumeKey: randomUUID(), threadId: event.threadId, mountId: event.mountId, nativeView: event.nativeView ? { ...event.nativeView } : undefined, backgroundView: event.backgroundView ? {...event.backgroundView, agent: event.backgroundView.agent && {...event.backgroundView.agent}} : undefined, expires: 0, messageIds: new Set(), userExpansion: new Map(), blockExpansion: new Map(), reply, state: { status: 'disconnected' } }
    views.set(key, view)
  }
  if (event.messageIds !== undefined) {
    view.messageIds = new Set(event.messageIds)
  }
  if (event.userExpansion !== undefined) view.userExpansion = new Map(Object.entries(event.userExpansion))
  if (event.blockExpansion !== undefined) view.blockExpansion = new Map(Object.entries(event.blockExpansion).map(([id, indices]) => [id, new Set(indices)]))
  const promptFocusChanged = view.promptFocused !== event.promptFocused
  view.promptFocused = event.promptFocused
  view.reply = reply
  view.expires = Date.now() + 30000
  publish(view, view.state)
  bind(view)
  if (promptFocusChanged) void view.mount?.refreshPromptHost().catch(() => { /* A retired/unavailable owner cannot advertise a new host. */ })
  timer ??= setInterval(() => {
    for (const [entryKey, entry] of views) {
      if (entry.expires <= Date.now()) drop(entryKey, entry)
      else bind(entry)
    }
  }, 1000)
  timer.unref?.()
}

export function clearClaudeUiViews(threadId?: string): void {
  for (const [key, retired] of retiredMounts) if (threadId === undefined || retired.threadId === threadId) retiredMounts.delete(key)
  for (const [key, view] of views) if (threadId === undefined || view.threadId === threadId) drop(key, view)
}
registerThreadTeardown(clearClaudeUiViews)
