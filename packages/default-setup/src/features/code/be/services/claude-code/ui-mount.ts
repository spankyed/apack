import type { ClaudeRewindAction } from '../../../common/native-rewind.ts'
import { readClaudeUiActionKeys, type ClaudeUiActionKeyState, type ClaudeUiActionKeyRequest } from './ui-controls.ts'
import { CLAUDE_UI_TEXT_LIMIT_MESSAGE, CLAUDE_UI_TEXT_MAX_LENGTH } from '../../../common/native-prompt-limits.ts'
import { readClaudePromptPalette } from '../../../common/native-prompt-theme.ts'
import type { ClaudeNativeTaskDetails } from '../../../common/native-terminal.ts'
import { createClaudeApprovalHost } from './ui-approval-host.ts'
import { createClaudeQuestionHost } from './ui-question-host.ts'
import { selectClaudeAgentTranscriptRows } from './ui-agent-transcript.ts'
import { createClaudeTranscriptMessageHost } from './ui-transcript-messages.ts'
import { createClaudeUiNotices } from './ui-notices.ts'
import { createClaudeSiteScroll } from './ui-site-scroll.ts'
import { createClaudePaneHost } from './ui-pane-host.ts'
import { randomUUID } from 'node:crypto'
import { completeClaudeUiField, createClaudeUiDrawing, stampClaudeUiFields, type ClaudeUiDrawing, type ClaudeUiFieldCompletion } from './ui-tree.ts'
import type { ClaudeUiControls } from './ui-controls.ts'
import type { ClaudeBackgroundAgentView, ClaudeBackgroundUiTarget } from '../../../common/native-background.ts'
import type { ClaudeUiVimInput } from '../../../common/native-vim.ts'

import type { ClaudeUiNode, ClaudeUiFieldEvent, ClaudeUiFocusEvent, ClaudeUiFocusReply, ClaudeUiMountState, ClaudePromptEdit, ClaudePromptReply, ClaudePromptCompletionRequest, ClaudePromptCompletionReply } from './ui-presentation.ts'

export interface ClaudeBackgroundSessionTransfer {
  worker: ClaudeBackgroundUiTarget
  selection?: ClaudeBackgroundAgentView
}

export interface ClaudeUiOwner {
  readAgent?(): Promise<ClaudeNativeTaskDetails>
  readBackgroundAgentClear?(confirmation: {client_id: string; command_id: string}): Promise<ClaudeBackgroundSessionTransfer | undefined>
  readBackgroundRewind?(panel: {client_id: string; panel_id: string}): Promise<ClaudeBackgroundSessionTransfer | {problem: string} | undefined>
  readAgentHistory?(before: string): Promise<ClaudeNativeTaskDetails>
  readonly nativeView?: import('./ui-controls.ts').ClaudeUiAttach['native_view']
  readonly approval?: import('./ui-approval-source.ts').ClaudeUiApprovalSource
  readonly question?: { reject?(request: Omit<import('./terminal-dialogs.ts').ClaudeNativeQuestionDialogResponse, 'answer'>): Promise<void>; ownerId: string; render: import('./terminal-owner.ts').ClaudeNativeTerminalOwner['renderQuestionDialog']; hold: import('./terminal-owner.ts').ClaudeNativeTerminalOwner['holdQuestionDialog']; row?(): import('./ui-presentation.ts').ClaudeUiQuestionRow | undefined; subscribe?(listener: () => void): () => void; answer?: import('./terminal-owner.ts').ClaudeNativeTerminalOwner['answerQuestionDialog'] }
  readonly done: Promise<void>
  readonly sessionId?: string
  readonly billing?: import('../../../common/native-billing.ts').ClaudeBillingObservation
  subscribe(listener: (event: unknown) => void): () => void
  subscribePrediction?(listener: (event: import('./conversation.ts').ClaudePrintPrediction) => void): () => void
  handle: { ui: Pick<ClaudeUiControls, 'prepareParentCommand' | 'startParentCommand' | 'readParentCommand' | 'submitAgent' | 'agentsGesture' | 'backgroundReview' | 'settings' | 'agentPanel' | 'answerAgentCommand' | 'clientEvent' | 'servePrompt' | 'focus' | 'attach' | 'detach' | 'releaseInstance' | 'managedSettingsDiagnostics' | 'diagnostics' | 'toolGroups' | 'composerPlacements' | 'terminalPlacements' | 'render' | 'dismissIde' | 'key' | 'press' | 'input' | 'select' | 'promptEdit' | 'promptAutocomplete' | 'panes' | 'showPane' | 'focusPane' | 'closePane' | 'scroll'> & Partial<Pick<ClaudeUiControls, 'transcriptTimestamps' | 'vimState' | 'vimInput'>> }
}

function mergeAgentMessages(previous: ClaudeNativeTaskDetails['messages'], latest: ClaudeNativeTaskDetails['messages']) {
  const latestIds = new Set(latest.map(message => message.uuid))
  const overlap = previous.findIndex(message => latestIds.has(message.uuid))
  // Retain the loaded prefix. Claude's latest page owns the ordering and contents from the overlap onward.
  return [...previous.slice(0, overlap === -1 ? previous.length : overlap), ...latest]
}

/** One independent native attachment per mounted view; never starts or owns a conversation. */
export function mountClaudeUi(options: {
  owner: ClaudeUiOwner
  isCurrent(): boolean
  publish(state: ClaudeUiMountState): void
  requestFocus?(focusId: string, revision: number, paneId?: string): void
  question?(): import('./ui-presentation.ts').ClaudeUiQuestionRow | undefined
  pauseQuestion?(row: import('./ui-presentation.ts').ClaudeUiQuestionRow, ownerId: string): Promise<void>
  messages?(groups: readonly import('./ui-controls.ts').ClaudeUiToolGroup[]): import('./ui-presentation.ts').ClaudeUiTranscriptRow[]
  promptHost?: import('./ui-prompt-host.ts').ClaudePromptHost
  offerPrediction?(text: string, revision: number, signal: AbortSignal): Promise<unknown>
  nativeView?: import('./ui-controls.ts').ClaudeUiAttach['native_view']
}) {
  const { owner } = options
  const client = { client_id: `apack-${randomUUID()}`, surface: 'desktop' as const }
  const instanceId = `${client.client_id}:above-prompt`
  let disposed = false
  let attached = false
  let attachmentError: string | undefined
  let dirty = false
  let rendering = false
  let scheduled: ReturnType<typeof setTimeout> | undefined
  let drawing: ClaudeUiDrawing | undefined
  let fieldDrawing: ClaudeUiDrawing | undefined
  const fieldRevisions = new Map<string, number>()
  const completedFields = new Map<string, ClaudeUiFieldCompletion>()
  let focusRevision = 0
  let promptRevision = 0
  let completionRevision = 0
  let generation = 0
  let pressing = false
  let stopPromptHost: (() => void) | undefined
  let disposal: Promise<void> | undefined
  let unsubscribe = () => {}
  let unsubscribePrediction = () => {}
  const mountLifetime = new AbortController()
  let unsubscribeQuestion = () => {}
  let unsubscribeApproval = () => {}
  let promptPalette: Record<string, string> | undefined
  let ide: ClaudeUiMountState['ide']
  let actionKeyState: ClaudeUiActionKeyState | undefined
  let keyQueue: Promise<unknown> = Promise.resolve()
  let clientQueue: Promise<unknown> = Promise.resolve()
  let lastState: ClaudeUiMountState = { status: 'connecting' }
  let agent: ClaudeNativeTaskDetails | undefined
  let earlierAgentHistory: Pick<NonNullable<typeof agent>, 'olderBefore' | 'textTruncated'> | undefined
  let agentHistory: ClaudeUiMountState['agentHistory']
  function refreshAgentHistory(next: NonNullable<typeof agent>) {
    if (!earlierAgentHistory || !agent) return next
    const messages = mergeAgentMessages(agent.messages, next.messages)
    if (next.textTruncated) earlierAgentHistory.textTruncated = true
    return { ...next, ...earlierAgentHistory, messages,
      truncated: !!(earlierAgentHistory.olderBefore || earlierAgentHistory.textTruncated) }
  }
  let gestureProblem: string | undefined
  let agentsGestureSequence = 0
  let agentProblem: string | undefined
  let agentReading = false
  let agentTimer: ReturnType<typeof setInterval> | undefined
  let panelQueue = Promise.resolve()
  let agentInput: ClaudeUiMountState['agentInput']
  const cancellingSettingsPanels = new WeakSet<object>()
  async function refreshAgent() {
    if (agentReading || !current() || !owner.readAgent && agentInput?.status !== 'panel') return
    agentReading = true
    try {
      const next = owner.readAgent ? await owner.readAgent() : undefined
      if (!current()) return
      agent = next && refreshAgentHistory(next); agentProblem = undefined
      const panelState = agentInput
      if (panelState?.status === 'panel' && panelState.panel?.commandName === 'rewind') {
        if (panelState.rewind?.status !== 'pending') await updateRewind(panelState)
      } else if (panelState?.status === 'panel' && panelState.panel) {
        const result = await owner.handle.ui.agentPanel({ client_id: client.client_id, panel_id: panelState.panel.id, operation: 'read' })
        if (!current()) return
        if (agentInput === panelState && result.open && panelState.panel.commandName === 'background' && panelState.backgroundReview?.status !== 'pending') {
          const response = await owner.handle.ui.backgroundReview({ client_id: client.client_id, panel_id: panelState.panel.id, operation: 'read' })
          if (current() && agentInput === panelState && 'open' in response) panelState.backgroundReview = { status: 'ready', review: response.review }
        }
        if (agentInput === panelState && !result.open) agentInput = { revision: panelState.revision, status: 'panel_done' }
      }
      messages.refresh(); publish(lastState)
    } catch (error) { if (current()) { agentProblem = error instanceof Error ? error.message : 'Agent conversation could not refresh'; if (agentInput?.status === 'panel' && agentInput.panel?.commandName === 'background') agentInput.backgroundReview = { ...agentInput.backgroundReview, status: 'error', problem: agentProblem }; publish(lastState) } }
    finally { agentReading = false }
  }

  async function updateRewind(state: NonNullable<typeof agentInput>, action?: ClaudeRewindAction) {
    const panel = state.panel
    if (!current() || agentInput !== state || panel?.commandName !== 'rewind') return
    const prior = state.rewind
    if (prior?.status === 'pending' || action && action.revision !== prior?.snapshot?.revision) return
    const resumePrevious = action?.kind === 'row' && prior?.snapshot?.stage === 'history'
      && prior.snapshot.revision === action.revision
      && prior.snapshot.rows.some(row => row.id === action.id && row.kind === 'previous_session')
    const snapshotWhilePending = resumePrevious ? undefined : prior?.snapshot
    if (action) { state.rewind = {status:'pending',snapshot:snapshotWhilePending}; publish(lastState) }
    try {
      const identity = {client_id:client.client_id,panel_id:panel.id}
      const readResume = resumePrevious ? owner.readBackgroundRewind : undefined
      const result = await owner.handle.ui.agentPanel({...identity,
        ...(action ? {operation:'rewind-action' as const,action} : {operation:'rewind-read' as const})}).catch((error: unknown) => {
          if (!readResume || !(error instanceof Error) || !/owner changed|belongs to a different selected view|identity does not match/.test(error.message)) throw error
          return undefined
        })
      if (readResume && (result?.open || !result)) {
        const deadline = Date.now() + 30000
        do {
          const outcome = await readResume(identity)
          if (outcome && 'problem' in outcome) {
            if (current() && agentInput === state) {
              agentInput = {revision:state.revision,status:'error',problem:outcome.problem}
              publish(lastState)
            }
            return
          }
          if (outcome) return outcome
          await new Promise(resolve => setTimeout(resolve, 250))
        } while (Date.now() < deadline)
        throw Error('Claude did not confirm the previous session in time. Your draft was kept.')
      }
      if (!result) return
      if (!current() || agentInput !== state || !action && state.rewind?.status === 'pending') return
      if (!result.open) agentInput = result.problem
        ? {revision:state.revision,status:'error',problem:result.problem}
        : {revision:state.revision,status:'command_done',decision:result.restored ? 'confirm' : 'cancel',
          ...(result.restored && result.recalledDraft ? {recalledRewindDraft:{panelId:panel.id,text:result.recalledDraft}} : {}),
          ...(result.restored && result.terminalDraftRetained ? {terminalRewindDraftRetained:true as const} : {})}
      else {
        if (!action && prior?.status === 'ready' && prior.snapshot?.revision === result.rewind?.revision && !result.problem) return
        state.rewind = {status:result.problem ? 'error' : 'ready',snapshot:result.rewind,problem:result.problem}
      }
      publish(lastState)
    } catch (error) {
      if (!current() || agentInput !== state || !action && state.rewind?.status === 'pending') return
      state.rewind = {status:'error',snapshot:snapshotWhilePending,problem:error instanceof Error ? error.message : 'Native Rewind is unavailable'}
      publish(lastState)
    }
  }

  let panes: ReturnType<typeof createClaudePaneHost> | undefined
  const scroll = createClaudeSiteScroll({ ui: owner.handle.ui, client, component: 'AbovePrompt', instanceId, current, drawing: () => drawing ?? fieldDrawing, publish: () => publish(lastState) })

  const messages = createClaudeTranscriptMessageHost({ ui: owner.handle.ui, client, current, rows: (groups, composer) => {
    const rows = [...(owner.readAgent ? selectClaudeAgentTranscriptRows(agent, owner.sessionId ?? '', groups) : options.messages?.(groups) ?? [])]
    // Native local output can remain live without ever entering the saved journal.
    const output = agentInput?.status === 'command_output' ? agentInput.output : undefined
    if (!owner.nativeView && owner.sessionId && output && !rows.some(row => row.uuid === output.messageId)) rows.push({ component: 'CommandOutput', messageId: output.messageId, uuid: output.messageId, sessionId: owner.sessionId, text: output.text, start: 0, end: output.text.length, isErrored: output.isErrored })
    if(owner.sessionId)for(const source of composer){
      const anchor='anchorIds' in source&&source.component==='TurnDuration'?source.anchorIds.map(id=>rows.find(row=>row.uuid===id||'resultUuid' in row&&row.resultUuid===id||'assistantUuid' in row&&row.assistantUuid===id)).find(Boolean):undefined
      if(source.component==='TurnDuration'&&!anchor)continue
      rows.push({component:source.component,uuid:source.id,sourceRevision:source.revision,messageId:anchor?.messageId??'composer',sessionId:owner.sessionId,text:'',start:0,end:0})
    }
    return rows
  }, publish: () => publish(lastState) })

  const approval = createClaudeApprovalHost({source: owner.approval, current, publish: () => publish(lastState)})
  const question = createClaudeQuestionHost({ source: owner.question, ui: owner.handle.ui, client, row: () => owner.question?.row ? owner.question.row() : options.question?.(), current, publish: () => publish(lastState), pause: options.pauseQuestion })

  const notices = createClaudeUiNotices({ current, sessionId: () => owner.sessionId, publish: () => publish(lastState) })

  function publish(state: ClaudeUiMountState): void {
    // An observer must not break native attachment cleanup or the process event reader.
    lastState = state
    const pane = panes?.state?.roster
    notices.setHeld(pane?.panes.find(value => value.id === pane.shown_id)?.hold_toasts === true)
    try { options.publish({ ...state, ...(messages.timestamps.length ? { transcriptTimestamps: messages.timestamps } : {}), ...(current()&&ide?{ide}:{}), billing: current() ? owner.billing : undefined, ...(messages.managedSettingsRevision ? { managedSettingsRevision: messages.managedSettingsRevision } : {}), ...(messages.managedSettingsDiagnostics.length?{managedSettingsDiagnostics:messages.managedSettingsDiagnostics}:{}), ...(messages.diagnostics.length?{diagnostics:messages.diagnostics}:{}), ...(actionKeyState ? { actionKeys: actionKeyState } : {}), ...(promptPalette ? { promptPalette } : {}), ...(agent ? { agent } : {}), ...(agentHistory ? { agentHistory } : {}), ...(agentProblem ? { agentProblem } : {}), ...(gestureProblem ? { gestureProblem } : {}), ...(agentInput ? { agentInput } : {}), ...(question.state ? { question: question.state } : {}), ...(approval.state ? {approval: approval.state} : {}), ...(messages.state.some(row=>!['Spinner','SessionMode','PromptHint','InfoNotice'].includes(row.component)) ? { transcriptMessages: messages.state.filter(row=>!['Spinner','SessionMode','PromptHint','InfoNotice'].includes(row.component)) } : {}), ...(messages.state.some(row=>['Spinner','SessionMode','PromptHint','InfoNotice'].includes(row.component)) ? {composer:messages.state.filter(row=>['Spinner','SessionMode','PromptHint','InfoNotice'].includes(row.component))} : {}), ...(notices.state ? { notices: notices.state } : {}), ...(panes?.state ? { panes: panes.state } : {}), ...(scroll.state ? { scroll: scroll.state } : {}) }) } catch { /* presentation is not process authority */ }
  }
  function current(): boolean {
    if (disposed) return false
    if (options.isCurrent()) return true
    void dispose().catch(() => {})
    return false
  }
  function schedule(): void {
    if (!attached || rendering || scheduled || !current()) return
    // At most one render in flight, with a bounded refresh rate during invalidation bursts.
    scheduled = setTimeout(() => { scheduled = undefined; void render() }, 50)
  }
  function retireDrawing(): void {
    if (!fieldDrawing || !fieldDrawing.fields.size && !fieldDrawing.clientInstances.size) { publish({ status: 'rendering' }); return }
    function retire(node: import('./ui-presentation.ts').ClaudeUiNode): import('./ui-presentation.ts').ClaudeUiNode {
      if (node.kind === 'button' || node.kind === 'markdown') {
        const { actionId, ...inert } = node
        // Retain Client control identity without retaining its retired callback capability.
        return node.kind === 'button' && actionId && fieldDrawing?.clientActions.has(actionId)
          ? { ...(inert as Extract<ClaudeUiNode, { kind: 'button' }>), renderId: actionId } : inert
      }
      if (node.kind === 'box' || node.kind === 'link' || node.kind === 'client') return { ...node, children: node.children.map(retire) }
      if (node.kind === 'text' && node.children) return { ...node, children: node.children.map(retire) }
      return node
    }
    // Keep in-progress fields mounted, but never display an expired button/link as actionable.
    publish({ status: 'live', tree: retire(fieldDrawing.tree) })
  }
  function invalidate(clientSnapshot = false): void {
    if (!current()) return
    generation++
    ide = undefined
    if (!clientSnapshot) drawing = undefined
    const alreadyDirty = dirty
    dirty = true
    if (attached && !alreadyDirty && !clientSnapshot) retireDrawing()
    schedule()
  }
  async function render(): Promise<void> {
    if (!current() || !dirty || rendering) return
    rendering = true
    dirty = false
    const revision = generation
    // Stamp only callbacks completed before this render began. A reply racing newer typing is stale.
    const completed = new Map(completedFields)
    try {
      const result = await owner.handle.ui.render({ ...client, component: 'AbovePrompt', instance_id: instanceId, props: {} })
      if (!current() || revision !== generation) return
      drawing = createClaudeUiDrawing(result.tree, fieldDrawing, drawing)
      ide = result._apack_ide ? {...result._apack_ide,actionId:randomUUID()} : undefined
      actionKeyState = result._apack_action_keys
      stampClaudeUiFields(drawing.tree, completed)
      for (const id of fieldRevisions.keys()) if (!drawing.fields.has(id)) { fieldRevisions.delete(id); completedFields.delete(id) }
      fieldDrawing = drawing
      publish({ status: 'live', tree: drawing.tree })
    } catch (error) {
      if (current() && revision === generation) {
        ide = undefined
        drawing = undefined
        fieldDrawing = undefined
        publish({ status: 'error', message: error instanceof Error ? error.message : 'Native UI render failed' })
      }
    } finally {
      rendering = false
      if (dirty) schedule()
    }
  }
  function dispose(): Promise<void> {
    if (disposal) return disposal
    disposed = true
    mountLifetime.abort()
    ide = undefined
    actionKeyState = undefined
    if (agentTimer) clearInterval(agentTimer)
    agentTimer = undefined
    panes?.dispose()
    scroll.dispose()
    notices.dispose()
    const messagesReleased = messages.dispose()
    approval.dispose()
    question.dispose()
    stopPromptHost?.(); stopPromptHost = undefined
    fieldDrawing = undefined
    fieldRevisions.clear()
    completedFields.clear()
    generation++
    drawing = undefined
    if (scheduled) clearTimeout(scheduled)
    scheduled = undefined
    unsubscribeApproval()
    unsubscribeQuestion()
    unsubscribePrediction()
    unsubscribe()
    promptPalette = undefined
    publish({ status: 'disconnected' })
    disposal = (async () => {
      await ready
      await messagesReleased
      attached = false
      // Attach may have applied before a lost/error reply; detach is idempotent natively.
      await owner.handle.ui.detach(client.client_id)
    })()
    return disposal
  }

  panes = createClaudePaneHost({ ui: owner.handle.ui, client, current, publish: () => publish(lastState), actionKeys: state => { actionKeyState = state }, requestFocus: options.requestFocus })
  publish({ status: 'connecting' })
  unsubscribeApproval = owner.approval?.subscribe(() => approval.refresh()) ?? (() => {})
  unsubscribeQuestion = owner.question?.subscribe?.(() => question.refresh()) ?? (() => {})
  let predictionSource: { signal: AbortSignal; revision: number } | undefined
  const offerPrediction = options.offerPrediction
  function watchPredictions(): void {
    if (!offerPrediction) return
    unsubscribePrediction = owner.subscribePrediction?.(event => {
      if (!current() || !attached || event.signal.aborted) return
      if (event.kind === 'result') {
        predictionSource = { signal: event.signal, revision: promptRevision }
        return
      }
      if (predictionSource?.signal !== event.signal || predictionSource.revision !== promptRevision) return
      const signal = AbortSignal.any([event.signal, mountLifetime.signal])
      void offerPrediction(event.text, predictionSource.revision, signal).catch(() => {})
    }) ?? (() => {})
  }
  let managedModelRefresh = 0
  function refreshManagedModel() {
    const state = agentInput
    if (!current() || state?.status !== 'panel' || !state.panel) return
    const settings = state.settings, editor = settings?.snapshot?.editor
    const configModel = state.panel.commandName === 'config' && editor?.kind === 'choice' && editor.model
    if ((!configModel && state.panel.commandName !== 'model') || !settings?.snapshot || settings.status === 'pending') return
    const {requestId} = settings
    const refresh = managedModelRefresh
    const stillCurrent = () => current() && agentInput === state && state.settings?.requestId === requestId && state.settings.status !== 'pending' && managedModelRefresh === refresh
    void owner.handle.ui.settings({client_id: client.client_id, panel_id: state.panel.id, action: {kind: 'read'}}).then(result => {
      if (!stillCurrent()) return
      state.settings = {requestId, status: result.problem ? 'error' : 'ready', ...result}
      publish(lastState)
    }, () => {
      if (!stillCurrent()) return
      state.settings = {requestId, status: 'error', problem: 'Claude Code model options changed. Refresh to load the current options.'}
      publish(lastState)
    })
  }
  unsubscribe = owner.subscribe(event => {
    const line = event as Record<string, unknown>
    if (current() && line.type === 'system' && ['apack_native_editor_changed', 'apack_native_editor_failed'].includes(String(line.subtype))) {
      const state = agentInput, settings = state?.status === 'panel' ? state.settings : undefined
      if (state?.status === 'panel' && state.panel && settings?.snapshot?.permissions?.editor && settings.status !== 'pending') {
        if (line.subtype === 'apack_native_editor_failed' && line.client_id === client.client_id && line.panel_id === state.panel.id) {
          state.settings = {...settings, status: 'error', problem: typeof line.problem === 'string' ? line.problem : 'Native environment editor failed'}; publish(lastState)
        }
        const requestId = settings.requestId
        void owner.handle.ui.settings({client_id: client.client_id, panel_id: state.panel.id, action: {kind: 'read'}}).then(result => {
          if (!current() || agentInput !== state || state.settings?.requestId !== requestId || state.settings.status === 'pending') return
          state.settings = {requestId, status: result.problem ? 'error' : 'ready', ...result}; publish(lastState)
        }, error => {
          if (current() && agentInput === state && state.settings?.requestId === requestId && state.settings.status !== 'pending') {state.settings = {...state.settings, status: 'error', problem: error instanceof Error ? error.message : 'Native environment editor could not refresh'}; publish(lastState)}
        })
      }
    }
    if (current() && line.type === 'system' && line.subtype === 'ui_invalidate' && line.managed_settings_diagnostics === true) {
      managedModelRefresh++
      refreshManagedModel()
    }
    if (current() && (line.type === 'rate_limit_event' || line.subtype === 'apack_billing_changed' || line.type === 'conversation_reset')) publish(lastState)
    notices.receive(line)
    messages.receive(line)
    question.receive(line)
    panes?.receive(line)
    scroll.receive(line)
    if (line.type === 'system' && line.subtype === 'apack_ui_action_keys' && line.client_id === client.client_id && current()) {
      actionKeyState = readClaudeUiActionKeys(line.action_keys)
      publish(lastState)
    }
    if (line.type === 'system' && line.subtype === 'ui_prompt_theme' && current()) {
      const palette = readClaudePromptPalette(line.palette)
      if (palette) { promptPalette = palette; publish(lastState) }
    }
    if (line.type === 'system' && line.subtype === 'ui_focus' && current() && line.client_id === client.client_id && line.component === 'AbovePrompt' && line.instance_id === instanceId) {
      const target = [...(drawing?.focusables ?? [])].find(([, identity]) => identity.plugin === line.plugin && identity.key === line.key)
      if (target) { try { options.requestFocus?.(target[0], focusRevision) } catch { /* closed presentation */ } }
    }
    if (line.type === 'system' && line.subtype === 'ui_invalidate' && line.event === 'ui.render' && line.tool_groups !== true && line.composer_placements !== true && line.terminal_placements !== true && line.terminal_timestamps !== true) {
      if (line.client_snapshot === true && line.client_id !== client.client_id) return
      invalidate(line.client_snapshot === true)
    }
  })
  const ready = (async () => {
    try {
      if (options.promptHost) stopPromptHost = owner.handle.ui.servePrompt(client.client_id, options.promptHost)
      await owner.handle.ui.attach({ ...client, ...((options.nativeView ?? owner.nativeView) ? { native_view: options.nativeView ?? owner.nativeView } : {}) })
      attached = true
      if (current()) watchPredictions()
      if (current()) { await refreshAgent(); if (!current()) return; invalidate(); messages.start(); question.start(); approval.refresh(); await panes?.start(); if (current()) agentTimer = setInterval(() => { void refreshAgent() }, 1000) }
    } catch (error) {
      stopPromptHost?.(); stopPromptHost = undefined
      attachmentError = error instanceof Error ? error.message : 'Native UI attachment failed'
      if (current()) publish({ status: 'error', message: attachmentError })
    }
  })()
  void owner.done.then(() => dispose(), () => dispose()).catch(() => {})

  let promptHostRefresh = Promise.resolve()
  let openingBackgroundRewind = false
  async function submitParentCommand(revision: number, text: string, hasReferences: boolean): Promise<import('./ui-controls.ts').ClaudeParentCommandResult> {
    await ready
    if (owner.nativeView || !attached || !current()) throw new Error('Claude composer is not attached')
    if (!Number.isSafeInteger(revision) || revision <= (agentInput?.revision ?? 0) || ['pending', 'confirmation', 'deciding', 'panel'].includes(agentInput?.status ?? '')) throw new Error('A native command is pending')
    const prepared = await owner.handle.ui.prepareParentCommand({ client_id: client.client_id, text })
    if (!current()) throw new Error('Claude composer changed before command execution')
    if (prepared.kind !== 'prepared') {
      agentInput = undefined; messages.refresh(); publish(lastState)
      return prepared
    }
    if (hasReferences) throw new Error('Remove attachments or references before running a native command')
    agentInput = { revision, status: 'pending' }; messages.refresh(); publish(lastState)
    const ticket = { client_id: client.client_id, command_id: prepared.id }
    try {
      let startError: unknown
      try { await owner.handle.ui.startParentCommand(ticket) } catch (error) { startError = error }
      // Execution is single-use. Read the held ticket even if reset invalidates this drawing.
      let retryUntil = Date.now() + 2000
      for (;;) {
        let outcome
        try { outcome = await owner.handle.ui.readParentCommand(ticket) }
        catch (error) {
          const message = error instanceof Error ? error.message : ''
          if (Date.now() >= retryUntil || !/owner changed before its reply|reply identity does not match|session changed during UI request/.test(message)) throw error
          await new Promise(resolve => setTimeout(resolve, 50)); continue
        }
        retryUntil = Date.now() + 2000
        if (outcome.kind === 'running') { await new Promise(resolve => setTimeout(resolve, 50)); continue }
        if (outcome.kind === 'failed') throw new Error(outcome.message)
        if (outcome.kind === 'prepared') throw startError ?? new Error('Native command did not start')
        const result = outcome.result
        if (current()) {
          if (result.kind === 'panel') agentInput = { revision, status: 'panel', panel: { id: result.id, commandName: result.commandName } }
          else if (result.kind === 'command_output') agentInput = { revision, status: 'command_output', output: result }
          else if (result.kind === 'confirmation') agentInput = { revision, status: 'confirmation', command: result }
          else agentInput = { revision, status: 'done' }
          messages.refresh(); publish(lastState)
        }
        return result
      }
      } catch (error) { if (current()) { agentInput = { revision, status: 'error', problem: error instanceof Error ? error.message : 'Native command failed' }; publish(lastState) } throw error }
  }

  return {
    async loadEarlierAgentMessages(before: string) {
      const read = owner.readAgentHistory
      if (!current() || !read || !agent || agent.olderBefore !== before || agentHistory?.status === 'pending') return
      const baseline = agent
      agentHistory = { status: 'pending', before }; publish(lastState)
      try {
        const page = await read(before)
        if (!current() || !agent) return
        const latest = mergeAgentMessages(baseline.messages, agent.messages)
        const mergedMessages = mergeAgentMessages(page.messages, latest)
        earlierAgentHistory = { olderBefore: page.olderBefore, textTruncated: page.textTruncated || agent.textTruncated }
        agent = { ...agent, ...earlierAgentHistory, messages: mergedMessages,
          truncated: !!(earlierAgentHistory.olderBefore || earlierAgentHistory.textTruncated) }
        agentHistory = { status: 'done', before }
        messages.refresh()
      } catch (error) {
        if (current()) agentHistory = { status: 'error', before, problem: error instanceof Error ? error.message : 'Earlier Agent messages could not load' }
      } finally { if (current()) publish(lastState) }
    },
    ready,
    refreshPromptHost() {
      const refresh = promptHostRefresh.then(async () => {
        await ready
        if (!attached || !current()) return
        // Original duplicate attachment updates answers without replacing the client/drawing.
        await owner.handle.ui.attach({ ...client, ...((options.nativeView ?? owner.nativeView) ? { native_view: options.nativeView ?? owner.nativeView } : {}) })
      })
      promptHostRefresh = refresh.catch(() => {})
      return refresh
    },
    dispose,
    get hasThemePicker() {
      const editor = agentInput?.settings?.snapshot?.editor
      return agentInput?.status === 'panel' && agentInput.panel?.commandName === 'theme'
        && editor?.kind === 'choice' && editor.canPreview === true
    },
    submitParentCommand,
    async openBackgroundRewind(revision: number) {
      if (openingBackgroundRewind || !Number.isSafeInteger(revision) || revision <= (agentInput?.revision ?? 0)
        || ['pending', 'confirmation', 'deciding', 'panel'].includes(agentInput?.status ?? '')) return
      openingBackgroundRewind = true
      try {
        const result = await submitParentCommand(revision, '/rewind', false)
        if (current() && result.kind !== 'panel') {
          agentInput = {revision,status:'error',problem:'Claude did not open Rewind. Your draft was kept.'}
          publish(lastState)
        }
      } catch (error) {
        if (current() && revision >= (agentInput?.revision ?? 0)) {
          agentInput = {revision,status:'error',problem:error instanceof Error ? error.message : 'Native Rewind could not open'}
          publish(lastState)
        }
      } finally { openingBackgroundRewind = false }
    },
    async submitAgent(revision: number, text: string) {
      if (!owner.nativeView || !current() || !Number.isSafeInteger(revision) || revision <= (agentInput?.revision ?? 0) || ['pending', 'confirmation', 'deciding', 'panel'].includes(agentInput?.status ?? '')) return
      if (text.length > CLAUDE_UI_TEXT_MAX_LENGTH || !text.trim()) {
        agentInput = { revision, status: 'error', problem: text.length > CLAUDE_UI_TEXT_MAX_LENGTH ? CLAUDE_UI_TEXT_LIMIT_MESSAGE : 'Enter a message for the Agent.' }
        publish(lastState)
        return
      }
      agentInput = { revision, status: 'pending' }; messages.refresh(); publish(lastState)
      try {
        await ready
        if (!attached || !current()) return
        const result = await owner.handle.ui.submitAgent({ client_id: client.client_id, text })
        if (!current()) return
        if (result.kind === 'review') agentInput = { revision, status: 'review', review: { text: result.text, removed: result.removed } }
        else if (result.kind === 'panel') agentInput = { revision, status: 'panel', panel: { id: result.id, commandName: result.commandName } }
        else if (result.kind === 'command_output') agentInput = { revision, status: 'command_output', output: { messageId: result.messageId, commandName: result.commandName, text: result.text, isErrored: result.isErrored, ...(result.outcome ? { outcome: result.outcome } : {}) } }
        else if (result.kind === 'blocked') agentInput = { revision, status: 'blocked', problem: result.message }
        else if (result.kind === 'confirmation') agentInput = { revision, status: 'confirmation', command: { id: result.id, title: result.title, confirmLabel: result.confirmLabel, ...(result.commandName ? { commandName: result.commandName } : {}) } }
        else agentInput = { revision, status: 'done', receipt: { messageId: result.messageId } }
        publish(lastState); if (agentInput.status === 'done') void refreshAgent()
      } catch (error) { if (current()) { agentInput = { revision, status: 'error', problem: error instanceof Error ? error.message : 'Agent input failed' }; publish(lastState) } }
    },
    async agentsGesture(sequence: number, revision: number) {
      if (!current() || !Number.isSafeInteger(sequence) || sequence <= agentsGestureSequence || revision !== promptRevision) return
      agentsGestureSequence = sequence
      const work = async () => {
        await ready
        if (!current() || !attached || revision !== promptRevision) return
        gestureProblem = undefined
        try { await owner.handle.ui.agentsGesture({ client_id: client.client_id, sequence }) }
        catch (error) { if (current()) gestureProblem = error instanceof Error ? error.message : 'Claude agents could not be opened' }
        if (current()) publish(lastState)
      }
      keyQueue = keyQueue.catch(() => {}).then(work)
      await keyQueue
    },
    async backgroundReview(revision: number, panelId: string, sourceRevision: string, decision: 'confirm' | 'cancel') {
      const state = agentInput
      if (!current() || state?.status !== 'panel' || state.panel?.id !== panelId || state.panel.commandName !== 'background' || state.revision !== revision || state.backgroundReview?.review?.revision !== sourceRevision || state.backgroundReview.status === 'pending') return
      state.backgroundReview = { ...state.backgroundReview, status: 'pending', problem: undefined }; publish(lastState)
      try {
        await owner.handle.ui.backgroundReview({ client_id: client.client_id, panel_id: panelId, operation: decision, revision: sourceRevision })
        if (current() && agentInput === state && decision === 'cancel') { agentInput = { revision, status: 'panel_done' }; publish(lastState) }
      } catch (error) {
        if (current() && agentInput === state) { state.backgroundReview = { ...state.backgroundReview!, status: 'error', problem: error instanceof Error ? error.message : 'Native background review failed' }; publish(lastState) }
      }
    },
    async settings(revision: number, panelId: string, requestId: string, action: import('../../../common/native-settings.ts').ClaudeSettingsOperation) {
      const cancelling = action.kind === 'editor' && action.command.action === 'cancel'
      if (!current() || agentInput?.status !== 'panel' || agentInput.revision !== revision || agentInput.panel?.id !== panelId || cancellingSettingsPanels.has(agentInput) || agentInput.settings?.status === 'pending' && !cancelling) return
      const panelState = agentInput, policyAtStart = managedModelRefresh
      if (cancelling) cancellingSettingsPanels.add(panelState)
      panelState.settings = {requestId,status:'pending',...(panelState.settings?.snapshot?{snapshot:panelState.settings.snapshot}:{})}; publish(lastState)
      try {
        const result = await owner.handle.ui.settings({client_id:client.client_id,panel_id:panelId,action})
        if (!current() || agentInput !== panelState || panelState.settings?.requestId !== requestId) return
        if (panelState.panel?.commandName === 'ide' && !result.problem && result.snapshot.ide?.stage === 'finished') {
          agentInput = {revision,status:'panel_done'}
          messages.refresh()
        } else panelState.settings = {requestId,status:result.problem?'error':'ready',...result}
        publish(lastState)
      } catch (error) {
        if (current() && agentInput === panelState && panelState.settings?.requestId === requestId) { panelState.settings = {requestId,status:'error',snapshot:panelState.settings.snapshot?{...panelState.settings.snapshot,commitPending:false}:undefined,problem:error instanceof Error?error.message:'Native Settings could not load'}; publish(lastState) }
      } finally {
        if (cancelling) cancellingSettingsPanels.delete(panelState)
        if (agentInput === panelState && panelState.settings?.requestId === requestId && policyAtStart !== managedModelRefresh) refreshManagedModel()
      }
    },
    async acknowledgeRewindDraft(revision: number, panelId: string) {
      const input = agentInput
      if (!current() || input?.status !== 'command_done' || input.revision !== revision || input.recalledRewindDraft?.panelId !== panelId) return
      delete input.recalledRewindDraft
      try {
        await owner.handle.ui.agentPanel({client_id:client.client_id,panel_id:panelId,operation:'rewind-draft-adopted'})
      } catch { /* The desktop already has the draft. Leave the native copy if the worker changed. */ }
    },
    agentPanel(revision: number, panelId: string, text?: string, rewind?: ClaudeRewindAction) {
      const operation = panelQueue.then(async () => {
        if (!current() || agentInput?.status !== 'panel' || agentInput.revision !== revision || agentInput.panel?.id !== panelId) return
        if (agentInput.panel.commandName === 'rewind') {
          if (rewind) return updateRewind(agentInput, rewind)
          else if (text === undefined && agentInput.rewind?.status !== 'pending' && !agentInput.rewind?.snapshot) {
            const state = agentInput
            const result = await owner.handle.ui.agentPanel({client_id:client.client_id,panel_id:panelId,operation:'close'})
            if (current() && agentInput === state && !result.open) {
              agentInput = {revision,status:'command_done',decision:'cancel'}
              publish(lastState)
            }
          }
          return
        }
        const result = await owner.handle.ui.agentPanel({ client_id: client.client_id, panel_id: panelId, ...(text !== undefined ? { operation: 'input' as const, text } : { operation: 'close' as const }) })
        if (!current()) return
        if (!result.open && agentInput?.panel?.id === panelId) { agentInput = { revision, status: 'panel_done' }; publish(lastState) }
      }).catch(error => { if (current()) { agentProblem = error instanceof Error ? error.message : 'Native command panel failed'; publish(lastState) } })
      panelQueue = operation.then(() => {})
      return operation
    },
    async answerAgentCommand(revision: number, commandId: string, decision: 'confirm' | 'cancel') {
      if (!current() || agentInput?.status !== 'confirmation' || agentInput.revision !== revision || agentInput.command?.id !== commandId) return
      const command = agentInput.command
      agentInput = { revision, status: 'deciding', command, decision }; publish(lastState)
      try {
        const identity = { client_id: client.client_id, command_id: commandId }
        const readClear = command.commandName === 'clear' && decision === 'confirm' ? owner.readBackgroundAgentClear : undefined
        let outcome
        try { outcome = await owner.handle.ui.answerAgentCommand({ ...identity, decision }) }
        catch (error) {
          if (!readClear || !(error instanceof Error) || !/owner changed|belongs to a different selected view|identity does not match/.test(error.message)) throw error
          outcome = {pending: true as const}
        }
        if (readClear && 'pending' in outcome) {
          const deadline = Date.now() + 90000
          do {
            const reset = await readClear(identity)
            if (reset) return reset
            await new Promise(resolve => setTimeout(resolve, 250))
          } while (Date.now() < deadline)
          throw Error('Claude did not confirm the new conversation in time. Your draft was kept.')
        }
        while ('pending' in outcome && current()) {
          await new Promise(resolve => setTimeout(resolve, 250))
          if (!current()) return
          outcome = await owner.handle.ui.answerAgentCommand({ ...identity, operation: 'read' })
        }
        if (current()) {
          agentInput = 'panel' in outcome ? {revision,status:'panel',panel:outcome.panel} : {revision,status:'command_done',command,decision}
          publish(lastState); void refreshAgent()
        }
      } catch (error) { if (current()) { agentInput = { revision, status: 'error', problem: error instanceof Error ? error.message : 'Native command decision failed' }; publish(lastState) } }
    },
    stageQuestionPartial: question.stagePartial,
    answerQuestion: question.answer,
    rejectQuestion: question.reject,
    pauseQuestion: question.pause,
    answerApproval: approval.answer,
    refreshTranscript: () => { messages.refresh(); question.refresh() },
    notice(event: import('./ui-presentation.ts').ClaudeUiNoticeEvent) { notices.operate(event) },
    transcriptLayout(event: import('./ui-presentation.ts').ClaudeUiTranscriptLayout) { messages.layout(event) },
    scroll(event: import('./ui-presentation.ts').ClaudeUiScrollEvent) { if (event.paneId) panes?.scroll(event); else scroll.report(event) },
    pane(event: import('./ui-presentation.ts').ClaudeUiPaneEvent) { return panes?.operate(event) },
    get promptRevision() { return promptRevision },
    async focus(event: ClaudeUiFocusEvent): Promise<ClaudeUiFocusReply | undefined> {
      if (event.paneId) return panes?.focus(event)
      if (!current() || !Number.isSafeInteger(event.revision) || event.revision <= focusRevision || typeof event.isHeld !== 'boolean' || !['person', 'auto'].includes(event.by)) return
      focusRevision = event.revision
      const snapshot = drawing, revision = event.revision, epoch = generation
      const identity = typeof event.focusId === 'string' ? snapshot?.focusables.get(event.focusId) : event.focusId
      if (typeof event.focusId === 'string' && !identity) return
      await ready
      if (!attached || !current() || revision !== focusRevision || epoch !== generation) return
      const result = await owner.handle.ui.focus({ ...client, component: 'AbovePrompt', instance_id: instanceId,
        is_held: event.isHeld, by: event.by, ...(identity !== undefined ? { element: identity } : {}) })
      if (!current() || revision !== focusRevision || epoch !== generation || snapshot !== drawing) return
      if (identity === undefined) return
      const target = result.element === null ? null : [...(drawing?.focusables ?? [])].find(([, candidate]) => candidate.plugin === result.element?.plugin && candidate.key === result.element.key)?.[0]
      // An unrecognized native redirect must never focus a different view or an obsolete DOM node.
      if (target === undefined) return
      return { revision, moved: result.moved, focusId: target, ...(result.deny !== undefined ? { deny: result.deny } : {}) }
    },
    async autocompletePrompt(event: ClaudePromptCompletionRequest): Promise<ClaudePromptCompletionReply | undefined> {
      if (!current() || !Number.isSafeInteger(event.revision) || event.revision <= completionRevision) return
      completionRevision = event.revision
      const editRevision = promptRevision, { revision, ...box } = event
      try {
        await ready
        if (!current() || revision !== completionRevision || editRevision !== promptRevision) return
        if (!attached) return { revision, status: 'error', message: attachmentError ?? 'Native composer is not attached' }
        const result = await owner.handle.ui.promptAutocomplete({ ...client, ...box })
        if (!current() || revision !== completionRevision || editRevision !== promptRevision) return
        return { revision, status: 'ready', result }
      } catch (error) {
        if (current() && revision === completionRevision && editRevision === promptRevision) return { revision, status: 'error', message: error instanceof Error ? error.message : 'Native autocomplete failed' }
      }
    },
    async vim(input?: ClaudeUiVimInput) {
      await ready
      if (!current() || !attached) throw new Error('Claude Vim composer is not attached')
      const { ui } = owner.handle
      if (!ui.vimState || !ui.vimInput) return { state: { enabled: false as const } }
      if (!input) return { state: await ui.vimState(client.client_id) }
      const edit = await ui.vimInput(client.client_id, input)
      if (!edit.enabled) return { state: edit }
      return { state: { enabled: true as const, mode: edit.mode, pending: edit.pending }, edit }
    },
    async editPrompt(event: ClaudePromptEdit): Promise<ClaudePromptReply | undefined> {
      if (!current() || !Number.isSafeInteger(event.revision) || event.revision <= promptRevision) return
      promptRevision = event.revision
      const { revision, ...box } = event
      try {
        await ready
        if (!current() || revision !== promptRevision) return
        if (!attached) return { revision, status: 'error', message: attachmentError ?? 'Native composer is not attached' }
        const frame = await owner.handle.ui.promptEdit({ ...client, ...box })
        if (!current() || revision !== promptRevision) return
        return { revision, status: 'applied', frame }
      } catch (error) {
        if (current() && revision === promptRevision) return { revision, status: 'error', message: error instanceof Error ? error.message : 'Native composer edit failed' }
      }
    },
    clientEvent(event: import('./ui-presentation.ts').ClaudeUiClientEvent) {
      // Native sequences reject older input: an up must never overtake its down over separate RPCs.
      const operation = clientQueue.then(() => {
        if(!current()||!attached)return {handled:false}
        return owner.handle.ui.clientEvent({...event,client_id:client.client_id})
      })
      clientQueue = operation.then(() => undefined, () => undefined)
      return operation
    },
    async field(event: ClaudeUiFieldEvent): Promise<{ handled: boolean }> {
      if (question.ownsField(event.actionId)) return question.field(event)
      if (messages.ownsField(event.actionId)) return messages.field(event)
      if (panes?.ownsField(event.actionId)) return panes.field(event)
      if (!current() || !Number.isSafeInteger(event.revision) || event.revision <= (fieldRevisions.get(event.actionId) ?? 0) || typeof event.value !== 'string' || event.value.length > 16384) return { handled: false }
      const field = fieldDrawing?.fields.get(event.actionId)
      if (!field || (field.type === 'select' ? event.kind !== 'select' || !field.options?.includes(event.value) : event.kind !== 'change' && event.kind !== 'submit')) return { handled: false }
      fieldRevisions.set(event.actionId, event.revision)
      const identity = { ...client, plugin: field.plugin, handle: field.handle, key: field.key, component: 'AbovePrompt', instance_id: instanceId, value: event.value }
      // Native queues each plugin's field callbacks. Keyed identity safely re-resolves redraws.
      // Never retry a callback whose native side effect may already have happened.
      const result = field.type === 'select' ? await owner.handle.ui.select(identity)
        : await owner.handle.ui.input({ ...identity, kind: event.kind as 'change' | 'submit' })
      if (current() && fieldDrawing?.fields.has(event.actionId)) {
        completeClaudeUiField(completedFields, event, result)
        invalidate()
      }
      return { handled: current() && result.handled }
    },
    /** No retry: a native press may have applied its side effect even if its reply was lost. */
    key(request: ClaudeUiActionKeyRequest): Promise<{ handled: boolean }> {
      const operation = keyQueue.then(async () => {
        await ready
        if (!current() || !attached) return { handled: false }
        try {
          const result = await owner.handle.ui.key({ client_id: client.client_id, ...request })
          if (!current() || !attached) return { handled: false }
          actionKeyState = result.action_keys
          publish(lastState)
          return { handled: result.handled }
        } catch {
          if (current()) { actionKeyState = undefined; publish(lastState); invalidate() }
          return { handled: false }
        }
      })
      keyQueue = operation.catch(() => {})
      return operation
    },
    async press(actionId: string, href?: string): Promise<{ handled: boolean }> {
      if (ide?.actionId === actionId) {
        if(!current()||pressing||href!==undefined||!ide||actionId!==ide.actionId)return {handled:false}
        const revision=ide.revision;pressing=true;ide=undefined;publish(lastState)
        try {const result=await owner.handle.ui.dismissIde({client_id:client.client_id,revision});return {handled:current()&&result.handled}}
        finally {pressing=false;if(current())invalidate()}
      }
      if (question.ownsAction(actionId)) return question.press(actionId, href)
      if (messages.ownsAction(actionId)) return messages.press(actionId, href)
      if (panes?.ownsAction(actionId)) return panes.press(actionId, href)
      if (!current() || pressing) return { handled: false }
      const action = drawing?.actions.get(actionId)
      if (!action) return { handled: false }
      const isLink = drawing?.links.has(actionId)
      if (isLink) {
        // eslint-disable-next-line no-control-regex -- Match or reject native terminal control sequences explicitly.
        if (!href || href.length > 2048 || /[\u0000-\u0020\u007f]/.test(href)) return { handled: false }
        try { if (!['https:', 'http:', 'file:'].includes(new URL(href).protocol)) return { handled: false } } catch { return { handled: false } }
        const allowed = drawing?.links.get(actionId)
        if (allowed && !allowed.has(href)) return { handled: false }
      } else if (href !== undefined) return { handled: false }
      pressing = true
      // Retire immediately; a second click cannot reuse an accepted capability.
      drawing = undefined
      retireDrawing()
      try {
        const result = await owner.handle.ui.press({ ...client, ...action, ...(href !== undefined ? { href } : {}) })
        return { handled: current() && result.handled }
      } finally {
        pressing = false
        if (current()) invalidate()
      }
    },
  }
}
