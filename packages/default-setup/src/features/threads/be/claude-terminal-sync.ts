import { write } from '#generated/ears.ts'
import { claudeOpus5RefusalRetryNotice, ClaudeNativeMessageRetirementsSchema } from '#features/code/common/native-notice.ts'
import type { ClaudeNativeLaunch } from '#features/code/common/native-launch.ts'
import type { EntityId } from '#generated/services.ts'
import { repository } from '#generated/repository.ts'
import { broadcast } from '#generated/events.ts'
import type { ClaudeNativeTerminalOwner } from '#features/code/be/services/claude-code/terminal-owner.ts'
import type { ClaudeNativeJournalEntry } from '#features/code/be/services/claude-code/terminal-journal.ts'
import { projectClaudeTerminalHistory } from './claude-terminal-history.ts'
import { nativeBashOutputFile } from '#features/code/common/native-bash-output.ts'
import { sendBlockMessage, updateMessageBlock, updateMessageState } from './services/chat.ts'
import { updateChatState } from './services/threads.ts'
import type { ClaudeNativeSubmissionReceipt } from '#features/code/be/services/claude-code/terminal-session.ts'
import type { MessageReferences, ToolActivityEntry } from './types.ts'
const object = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

const historyWatchers = new Set<() => void>()

/** Retire callbacks before killed owners can drain against an unloaded pack. */
export function disposeClaudeTerminalHistory() {
  for (const dispose of historyWatchers) dispose()
}

/** A saved native launch can outlive its in-process owner after the backend exits. */
export function reconcileDisconnectedClaudeTerminal(threadId: EntityId, hasOwner: () => boolean) {
  const thread = repository.threadQueries.byId(threadId)
  const state = thread?.context?.claudeCode
  if (!thread || state?.chatState !== 'working' || state.isRunning || !state.sessionId) return
  const launch = object(state.nativeLaunch)
  if (launch?.sessionId !== state.sessionId || launch.cwd !== state.cwd
    || object(state.nativeContinuation)?.sessionId === state.sessionId || hasOwner()) return
  repository.threadCommands.update(threadId, {
    context: { ...thread.context, claudeCode: { ...state, chatState: 'paused' } },
    ...(thread.chatState === 'working' ? { chatState: 'paused' } : {}),
  })
}

/** Mirror the process, independent of mounted windows; UUIDs make repeated journal rows idempotent. */
export function syncClaudeTerminalThread(threadId: EntityId, owner: ClaudeNativeTerminalOwner, current: () => boolean, readLaunch: () => Promise<ClaudeNativeLaunch | undefined>) {
  const nativeMessages = new Map<string, { id: EntityId; terminal: boolean; queuedPrompt?: boolean; timestamp?: number; order?: number }>()
  const acceptedReferences = new Map<string, MessageReferences>()
  const pendingTools = new Map<string, ClaudeNativeJournalEntry>()
  const results = new Map<string, { text: string; error: boolean; uuid?: string; agentId?: string; assistantUuid?: string; bashOutputFile?: string }>()
  const agentRows = new Map<string, ClaudeNativeJournalEntry>()
  let lastTaskSnapshot = ''
  let disposed = false, journalPending = false, inFlight: Promise<void> | undefined, lastMetadata = '', problem: string | undefined
  const ownsHistory = () => !disposed && current()
  const initial = repository.chatQueries.threadData(threadId)
  const retired = new Set<string>(), rewoundUsers = new Set<string>(), rewoundNotices = new Set<string>()
  const retirementScopes = new Map<string, { uuids: Set<string>; rewoundUserUuids: Set<string>; rewoundNoticeUuids: Set<string> }>()
  function retainRetirements(value: unknown) {
    let changed = false
    for (const scope of ClaudeNativeMessageRetirementsSchema.parse(value)) {
      let ids = retirementScopes.get(scope.sessionId)
      if (!ids) { ids = { uuids: new Set(), rewoundUserUuids: new Set(), rewoundNoticeUuids: new Set() }; retirementScopes.set(scope.sessionId, ids) }
      for (const uuid of scope.uuids) {
        const key = JSON.stringify([scope.sessionId, uuid])
        if (!retired.has(key)) { retired.add(key); ids.uuids.add(uuid); changed = true }
      }
      for (const uuid of scope.rewoundUserUuids ?? []) {
        const key = JSON.stringify([scope.sessionId, uuid])
        if (!rewoundUsers.has(key)) { rewoundUsers.add(key); ids.rewoundUserUuids.add(uuid); changed = true }
      }
      for (const uuid of scope.rewoundNoticeUuids ?? []) {
        const key = JSON.stringify([scope.sessionId, uuid])
        if (!rewoundNotices.has(key)) { rewoundNotices.add(key); ids.rewoundNoticeUuids.add(uuid); changed = true }
      }
    }
    return changed
  }
  retainRetirements(initial?.context?.claudeCode?.retiredNativeMessages ?? [])
  const toolIds = new Set<string>(), toolCounts = new Map<string, number>()
  if (initial?.context?.claudeCode?.sessionId) toolCounts.set(initial.context.claudeCode.sessionId, initial.context.claudeCode.toolCallCount ?? 0)
  let lastTurnAt = initial?.context?.claudeCode?.lastTurnAt as number | undefined
  const pendingPrintInputs = new Map<string, EntityId>()
  for (const message of initial?.messages ?? []) {
    if (!message.id) continue
    const context = object(message.context), terminal = object(context?.claudeTerminalMessage)
    const pending = object(context?.claudeNativePendingPrintInput)
    if (message.sender === 'user' && typeof pending?.uuid === 'string' && typeof pending.sessionId === 'string') {
      pendingPrintInputs.set(JSON.stringify([pending.sessionId, pending.uuid]), message.id)
    }
    const sessionId = typeof terminal?.sessionId === 'string' ? terminal.sessionId : initial?.context?.claudeCode?.sessionId
    for (const block of message.blocks ?? []) {
      if (block.type !== 'tool-activity' || !sessionId) continue
      const entries = object(block.props)?.entries
      if (Array.isArray(entries)) for (const value of entries) {
        const tool = object(value)
        if (typeof tool?.id === 'string') toolIds.add(JSON.stringify([sessionId, tool.id]))
      }
    }
    const ids = [context?.cliUuid, object(context?.claudeNativeUserMessage)?.uuid,
      ...(Array.isArray(context?.claudeNativeMessages) ? context.claudeNativeMessages.map(value => object(value)?.uuid) : []),
      ...(message.blocks ?? []).flatMap(block => { const rows = object(block.props)?.nativeMessages; return Array.isArray(rows) ? rows.map(value => object(value)?.uuid) : [] })]
    for (const id of ids) if (typeof id === 'string' && sessionId) nativeMessages.set(JSON.stringify([sessionId, id]), { id: message.id, terminal: !!terminal, queuedPrompt: context?.claudeNativeQueuedPrompt === true, ...(typeof terminal?.timestamp === 'number' && Number.isFinite(terminal.timestamp) ? {timestamp:terminal.timestamp} : {}), ...(typeof terminal?.order === 'number' && Number.isSafeInteger(terminal.order) && terminal.order > 0 ? {order:terminal.order} : {}) })
  }
  let nativeOrder = 0
  for (const message of nativeMessages.values()) nativeOrder = Math.max(nativeOrder, message.order ?? 0)
  function isRetiredRefusalNotice(row: { sender?: string; text?: string; context?: unknown }, key: string) {
    const notice = object(object(row.context)?.claudeNativeNotice)
    return row.sender === 'system' && rewoundNotices.has(key) && row.text === claudeOpus5RefusalRetryNotice && notice?.subtype === 'informational' && notice.level === 'notice'
  }
  function applyRetirements() {
    if (retainRetirements(owner.state.messageRetirements ?? [])) {
      const thread = repository.threadQueries.byId(threadId)!
      repository.threadCommands.update(threadId, { context: { ...thread.context, claudeCode: { ...thread.context?.claudeCode, retiredNativeMessages: [...retirementScopes].map(([sessionId, ids]) => ({ sessionId, uuids: [...ids.uuids], ...(ids.rewoundUserUuids.size ? { rewoundUserUuids: [...ids.rewoundUserUuids] } : {}), ...(ids.rewoundNoticeUuids.size ? { rewoundNoticeUuids: [...ids.rewoundNoticeUuids] } : {}) })) } } })
    }
    for (const [key, message] of nativeMessages) {
      if ((!retired.has(key) && !rewoundUsers.has(key) && !rewoundNotices.has(key)) || !message.terminal) continue
      const row = repository.chatQueries.messageById(message.id), identity = object(object(row?.context)?.claudeTerminalMessage)
      if (!(row?.sender === 'assistant' && retired.has(key) || row?.sender === 'user' && rewoundUsers.has(key) || row && isRetiredRefusalNotice(row, key)) || !identity || JSON.stringify([identity.sessionId, identity.uuid]) !== key) continue
      write(message.id).destroy()
      nativeMessages.delete(key); pendingTools.delete(key); agentRows.delete(key)
    }
  }
  function upsert(entry: ClaudeNativeJournalEntry) {
    const row = projectClaudeTerminalHistory(entry)
    if (!row || row.sender === 'assistant' && retired.has(JSON.stringify([row.sessionId, row.uuid])) || row.sender === 'user' && rewoundUsers.has(JSON.stringify([row.sessionId, row.uuid])) || isRetiredRefusalNotice(row, JSON.stringify([row.sessionId, row.uuid]))) return
    const key = JSON.stringify([row.sessionId, row.uuid]), existing = nativeMessages.get(key)
    const pendingId = row.sender === 'user' ? pendingPrintInputs.get(key) : undefined
    if (pendingId) {
      // A placeholder queue row can precede the journal's authored input.
      if (row.context.claudeNativeQueuedPrompt) return
      pendingPrintInputs.delete(key)
      const held = repository.chatQueries.messageById(pendingId)
      const input = object(row.context.claudeNativeUserMessage)
      if (held?.sender === 'user' && input) {
        const context = { ...held.context }
        delete context.claudeNativePendingPrintInput
        updateMessageState(pendingId, { context: { ...context, cliUuid: row.uuid,
          claudeNativeUserMessage: { ...input, text: held.text ?? row.text } } })
        nativeMessages.set(key, { id: pendingId, terminal: false })
        return
      }
    }
    const references = row.sender === 'user' ? acceptedReferences.get(key) ?? row.references : row.references
    const queuedPrompt = row.context.claudeNativeQueuedPrompt === true
    if (existing && (!existing.terminal || (queuedPrompt && !existing.queuedPrompt))) return
    const timestamp = row.timestamp ?? existing?.timestamp, order = existing?.order ?? ++nativeOrder
    const terminal = object(row.context.claudeTerminalMessage)!
    // Preserve the recovered clock and ordinal when a later journal update omits them.
    row.context.claudeTerminalMessage = {...terminal, order, ...(timestamp !== undefined ? {timestamp} : {})}
    if (existing) nativeMessages.set(key, {...existing, queuedPrompt, order, timestamp})
    for (const block of row.blocks) {
      if (block.type !== 'tool-activity') continue
      const entries = block.props.entries as ToolActivityEntry[]
      for (const item of entries) {
        if (item.tool === 'Agent') { agentRows.set(key, entry); const input = object(item.details?.input); if (typeof input?.description === 'string') item.summary = input.description }
        const result = results.get(JSON.stringify([row.sessionId, item.id]))
        if (item.tool === 'Agent' && result?.agentId && result.assistantUuid === row.uuid && owner.state.sessionId === row.sessionId) {
          const agent = owner.state.tasks.find(agent => agent.id === result.agentId)
          if (agent) item.nativeAgent = { ...agent, ownerId: owner.state.ownerId, sessionId: owner.state.sessionId }
        }
        if (result?.uuid) {
          item.nativeResult = { uuid: result.uuid, sessionId: row.sessionId,
            ...(item.tool === 'Bash' && result.bashOutputFile ? { outputFile: result.bashOutputFile } : {}) }
        }
        if (result) { item.status = result.error ? 'error' : 'ok'; item.outputSummary = result.text.slice(0, 200); item.details = { ...item.details, output: result.text } }
        else if (['exited', 'error'].includes(owner.state.status)) { item.status = 'error'; item.details = { ...item.details, error: 'Native session ended before a result was recorded' } }
        else pendingTools.set(key, entry)
      }
      block.props.state = entries.some(item => item.status === 'running') ? 'streaming' : entries.some(item => item.status === 'error') ? 'error' : 'done'
    }
    if (existing) {
      // Replay can revisit a mailbox row imported before native reports had their own presentation.
      updateMessageState(existing.id, { text: row.text, context: row.context,
        ...(row.context.claudeNativeTeammateReports ? { sender: row.sender } : {}), ...(references ? { references } : {}) })
      // **A block is a row, so a sync writes each one against the row it already has.** Rebuilding the
      // array and handing it over is what this did when `blocks` was a field; writing them without their
      // ids would add a second copy of every block on each sync of the same message.
      //
      // Paired by type, which is a stable key here: the writers own one block each, so a restored message
      // has at most one of a type, and a type the message has never had is created by passing no id.
      const held = new Map(repository.chatQueries.blocksOf(existing.id).map(block => [block.type, block.id]))
      for (const block of row.blocks ?? []) updateMessageBlock(existing.id, block, held.get(block.type))
    }
    else {
      const result = repository.chatCommands.addMessage({ threadId, sender: row.sender, text: row.text, blocks: row.blocks, context: row.context, references, ...(timestamp !== undefined ? {timestamp} : {}) })
      // addMessage trims the human entry path; a native row's exact text is already accepted.
      if (result.text !== row.text) repository.chatCommands.updateMessageState({ messageId: result.id, updates: { text: row.text } })
      nativeMessages.set(key, { id: result.id, terminal: true, queuedPrompt, order, timestamp })
    }
  }
  async function flush() {
    if (inFlight) return inFlight
    inFlight = (async () => {
      try {
        const batch = await owner.readJournal()
        journalPending = batch.pending
        problem = batch.problems.length ? batch.problems.join('; ') : undefined
        if (!ownsHistory() || !repository.threadQueries.byId(threadId)) return
        applyRetirements()
        // Journal reads advance their cursor. Persist rows before fallible dialog RPCs.
        for (const entry of batch.entries) {
          const message = object(entry.row.message)
          if (entry.row.isSidechain === true || entry.row.agentId !== undefined || entry.row.parent_tool_use_id) continue
          if (entry.row.type === 'user' && Array.isArray(message?.content)) {
            for (const value of message.content) {
              const block = object(value)
              if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue
              const text = typeof block.content === 'string' ? block.content : Array.isArray(block.content) ? block.content.map(object).filter(value => value?.type === 'text').map(value => value?.text).join('\n') : ''
              const nativeResult = object(entry.row.toolUseResult)
              const singleResult = message.content.filter(value => object(value)?.type === 'tool_result').length === 1
              const agentId = singleResult && typeof nativeResult?.agentId === 'string' && nativeResult.agentId.length > 0 && nativeResult.agentId.length <= 256 ? nativeResult.agentId : undefined
              const bashOutputFile = singleResult && block.is_error !== true
                ? nativeBashOutputFile(entry.sessionId, nativeResult, text) : undefined
              results.set(JSON.stringify([entry.sessionId, block.tool_use_id]), { text, error: block.is_error === true, ...(typeof entry.row.uuid === 'string' ? { uuid: entry.row.uuid } : {}),
                ...(bashOutputFile ? { bashOutputFile } : {}),
                ...(agentId && typeof entry.row.sourceToolAssistantUUID === 'string' ? { agentId, assistantUuid: entry.row.sourceToolAssistantUUID } : {}) })
            }
          }
          if (entry.row.type === 'assistant' && Array.isArray(message?.content)) {
            const existing = nativeMessages.get(JSON.stringify([entry.sessionId, entry.row.uuid]))
            for (const value of message.content) {
              const block = object(value), key = JSON.stringify([entry.sessionId, block?.id])
              if (block?.type === 'tool_use' && typeof block.id === 'string' && !toolIds.has(key) && (!existing || existing.terminal)) {
                toolIds.add(key); toolCounts.set(entry.sessionId, (toolCounts.get(entry.sessionId) ?? 0) + 1)
              }
            }
          }
          const projected = projectClaudeTerminalHistory(entry)
          if (projected?.sender === 'user' && projected.timestamp !== undefined) lastTurnAt = Math.max(lastTurnAt ?? 0, projected.timestamp)
          upsert(entry)
        }
        for (const [key, entry] of pendingTools) {
          const message = object(entry.row.message), blocks = Array.isArray(message?.content) ? message.content.map(object) : []
          if (['exited', 'error'].includes(owner.state.status) || blocks.filter(block => block?.type === 'tool_use').every(block => results.has(JSON.stringify([entry.sessionId, block?.id])))) { pendingTools.delete(key); upsert(entry) }
        }
        const taskSnapshot = JSON.stringify([owner.state.sessionId, owner.state.tasks])
        if (taskSnapshot !== lastTaskSnapshot) {
          lastTaskSnapshot = taskSnapshot
          for (const entry of agentRows.values()) upsert(entry)
        }
        // A durable fork keeps the terminal alive on the native agents screen, but retires
        // this conversation's controls. Its journal and parent identity remain owned here.
        const backgrounded = owner.state.continuation?.sessionId === owner.state.sessionId
        if (!backgrounded) {
          await owner.refreshMcpInput()
          await owner.refreshNotice()
        }
        if (!ownsHistory() || !repository.threadQueries.byId(threadId)) return
        applyRetirements()
        const genericPermissions = backgrounded ? [] : await owner.getGenericToolPermissionDialogs()
        const toolPermissions = backgrounded ? [] : await owner.getToolPermissionDialogs()
        const workflows = backgrounded ? [] : await owner.getWorkflowDialogs()
        const reads = backgrounded ? [] : await owner.getFileDialogs()
        const bashes = backgrounded ? [] : await owner.getBashDialogs()
        const questions = backgrounded ? [] : await owner.getQuestionDialogs()
        const plans = backgrounded ? [] : await owner.getPlanDialogs()
        if (!ownsHistory() || !repository.threadQueries.byId(threadId)) return
        const dialogThread = repository.threadQueries.byId(threadId)!
        const priorControl = object(dialogThread.context?.claudeCode?.pendingControlRequest)
        const dialog = toolPermissions.at(0) ?? workflows.at(0) ?? reads.at(0) ?? bashes.at(0) ?? questions.at(0) ?? plans.at(0)
        const nativeControl = object(priorControl?.nativeTerminal), generic = genericPermissions.at(0)
        if (generic && (!priorControl || nativeControl)) {
          const same = nativeControl && nativeControl.ownerId === owner.state.ownerId && nativeControl.sessionId === generic.sessionId && nativeControl.dialogId === generic.id && nativeControl.revision === generic.revision
          if (!same && nativeControl && typeof priorControl?.approvalMessageId === 'string') updateMessageState(priorControl.approvalMessageId as EntityId, { responseTimestamp: Date.now(), blockResponse: { cancelled: true } })
          if (generic.sessionId === owner.state.sessionId && (!same || object(nativeControl?.genericTool)?.token !== generic.presentation.token)) {
            const question = 'Do you want to proceed?'
            const messageId = same ? priorControl!.approvalMessageId : sendBlockMessage({ threadId, text: generic.presentation.title, blocks: [
              { type: 'prompt', props: { content: question } }, { type: 'tool-input', props: { toolName: generic.toolName, input: generic.input } },
              { type: 'approval', props: { requireReason: false, allowReason: true, autoAcceptOption: false } },
            ], forkable: false, autoHide: true, asUser: true }).messageId
            const pendingControlRequest = { requestId: generic.revision, approvalMessageId: messageId, toolName: generic.toolName, originalInput: generic.input,
              nativeTerminal: { ownerId: owner.state.ownerId, sessionId: generic.sessionId, dialogId: generic.id, revision: generic.revision, requestId: generic.requestId,
                title: generic.presentation.title, question, reason: generic.reason, genericTool: generic.presentation } }
            const context = { ...dialogThread.context, claudeCode: { ...dialogThread.context?.claudeCode, pendingControlRequest } }
            repository.threadCommands.update(threadId, { context })

          }
        } else {
          const sameDialog = nativeControl && dialog && nativeControl.ownerId === owner.state.ownerId && nativeControl.sessionId === dialog.sessionId && nativeControl.dialogId === dialog.id && nativeControl.revision === dialog.revision
          if (nativeControl && !sameDialog && typeof priorControl?.approvalMessageId === 'string') {
            updateMessageState(priorControl.approvalMessageId as EntityId, { responseTimestamp: Date.now(), blockResponse: { cancelled: true } })
          }
          if (!priorControl || nativeControl && !sameDialog) {
            let pendingControlRequest = nativeControl ? undefined : priorControl
            if (dialog && dialog.sessionId === owner.state.sessionId) {
              const isToolPermission = dialog.toolName === 'WebFetch' || dialog.toolName === 'Skill'
              const isWorkflow = dialog.toolName === 'Workflow'
              const isPlan = dialog.toolName === 'EnterPlanMode' || dialog.toolName === 'ExitPlanMode'
              const isFile = dialog.toolName === 'Read' || dialog.toolName === 'Write' || dialog.toolName === 'Edit' || dialog.toolName === 'NotebookEdit'
              const isToolApproval = dialog.toolName !== 'AskUserQuestion'
              const question = isToolPermission ? dialog.toolName === 'WebFetch' ? 'Do you want to allow Claude to fetch this content?' : 'Claude may use instructions, code, or files from this Skill.' : isWorkflow ? 'Run this dynamic workflow?' : isPlan ? dialog.toolName === 'EnterPlanMode' ? 'Enter plan mode?' : 'Review this plan before continuing' : isToolApproval ? isFile ? dialog.question : 'Run this shell command?' : undefined
              const input = isToolApproval ? dialog.input : dialog.shownInput
              const title = isToolPermission ? dialog.presentation.title : isWorkflow ? 'Review workflow' : isPlan ? dialog.toolName === 'EnterPlanMode' ? 'Enter plan mode' : 'Review plan' : isToolApproval ? 'title' in dialog ? dialog.title : 'description' in dialog ? dialog.description ?? 'Run shell command' : 'Claude Code needs a decision' : typeof input.title === 'string' ? input.title : 'Claude Code has questions'
              const message = isToolApproval ? sendBlockMessage({ threadId, text: title, blocks: [
                { type: 'prompt', props: { content: question } },
                { type: 'tool-input', props: { toolName: dialog.toolName, input } },
                { type: 'approval', props: { requireReason: false, allowReason: true, autoAcceptOption: false } },
              ], forkable: false, autoHide: true, asUser: true }) : sendBlockMessage({ threadId, text: title,
                blocks: [{ type: 'prompt', props: { content: Array.isArray(input.questions) ? input.questions.map(value => object(value)?.question).filter(value => typeof value === 'string').join('\n\n') : title } }], forkable: false })
              if (!isToolApproval) updateMessageState(message.messageId, { context: { claudeNativeQuestion: { sessionId: dialog.sessionId, dialogId: dialog.id, ownerId: owner.state.ownerId } } })
              pendingControlRequest = { requestId: dialog.revision, approvalMessageId: message.messageId, toolName: dialog.toolName, originalInput: input,
                nativeTerminal: { ownerId: owner.state.ownerId, sessionId: dialog.sessionId, dialogId: dialog.id, revision: dialog.revision, requestId: dialog.requestId,
                  title, ...(isToolPermission ? { tool: dialog.presentation } : {}), ...(isWorkflow ? { workflow: dialog.presentation } : {}), ...(isToolApproval ? { question, reason: dialog.reason, ...(isFile ? { ...(dialog.review ? { review: dialog.review } : {}), file: dialog.approval } : {}), ...(isPlan ? { plan: dialog.presentation } : {}), ...(dialog.toolName === 'Bash' ? { cwd: dialog.cwd, ...(dialog.choices && dialog.choiceToken ? { bash: { choices: dialog.choices, token: dialog.choiceToken } } : {}) } : {}) } : { presentation: dialog.presentation }) } }
            }
            if (pendingControlRequest !== priorControl) {
              const context = { ...dialogThread.context, claudeCode: { ...dialogThread.context?.claudeCode, pendingControlRequest } }
              repository.threadCommands.update(threadId, { context })

            }
          }
          if (sameDialog && dialog?.toolName === 'Bash' && nativeControl && priorControl && object(nativeControl.bash)?.token !== dialog.choiceToken) {
            const context = { ...dialogThread.context, claudeCode: { ...dialogThread.context?.claudeCode,
              pendingControlRequest: { ...priorControl, nativeTerminal: { ...nativeControl, bash: dialog.choices && dialog.choiceToken ? { choices: dialog.choices, token: dialog.choiceToken } : undefined } } } }
            repository.threadCommands.update(threadId, { context })

          }
          if (sameDialog && dialog && ['Read', 'Write', 'Edit', 'NotebookEdit'].includes(dialog.toolName) && nativeControl && priorControl && 'approval' in dialog && object(nativeControl.file)?.token !== dialog.approval?.token) {
            const context = { ...dialogThread.context, claudeCode: { ...dialogThread.context?.claudeCode,
              pendingControlRequest: { ...priorControl, nativeTerminal: { ...nativeControl, file: dialog.approval } } } }
            repository.threadCommands.update(threadId, { context })

          }
          if (sameDialog && dialog && (dialog.toolName === 'WebFetch' || dialog.toolName === 'Skill') && nativeControl && priorControl && object(nativeControl.tool)?.token !== dialog.presentation.token) {
            const context = { ...dialogThread.context, claudeCode: { ...dialogThread.context?.claudeCode, pendingControlRequest: { ...priorControl, nativeTerminal: { ...nativeControl, title: dialog.presentation.title, tool: dialog.presentation } } } }
            repository.threadCommands.update(threadId, { context })

          }
          if (sameDialog && dialog?.toolName === 'Workflow' && nativeControl && priorControl && object(nativeControl.workflow)?.token !== dialog.presentation.token) {
            const context = { ...dialogThread.context, claudeCode: { ...dialogThread.context?.claudeCode, pendingControlRequest: { ...priorControl, nativeTerminal: { ...nativeControl, workflow: dialog.presentation } } } }
            repository.threadCommands.update(threadId, { context })

          }
        }
        const state = owner.state, metadata = state.session
        const working = owner.busy || state.status === 'live' && !!state.activity && (state.activity.pendingAgents > 0 || state.activity.pendingWorkflows > 0)
        const snapshot = JSON.stringify([state.sessionId, state.continuation, metadata, working, state.status, state.lastTurn, problem, lastTurnAt, toolCounts.get(state.sessionId), object(repository.threadQueries.byId(threadId)?.context?.claudeCode?.pendingControlRequest)?.requestId])
        if (snapshot === lastMetadata) return
        lastMetadata = snapshot
        const nativeLaunch = await readLaunch()
        if (!ownsHistory()) return
        const thread = repository.threadQueries.byId(threadId)
        if (!thread) return
        const prior = thread.context?.claudeCode ?? {}
        const previous = Array.isArray(prior.previousSessionIds) ? prior.previousSessionIds : []
        const nativeError = state.lastTurn?.reason === 'error' ? 'Native Claude turn failed; details remain in the native interface' : state.lastTurn?.reason === 'refusal' ? 'Native Claude refused the turn' : undefined
        const chatState = problem || nativeError || state.status === 'error' ? 'error' : object(prior.pendingControlRequest)?.nativeTerminal ? 'paused' : state.continuation?.sessionId === state.sessionId ? 'paused' : working ? 'working' : state.status === 'exited' || state.lastTurn?.reason === 'aborted' ? 'paused' : 'success'
        const context = { ...thread.context, claudeCode: { ...prior, sessionId: state.sessionId, ...(state.continuation ? { nativeContinuation: state.continuation } : {}), ...(nativeLaunch?.sessionId === state.sessionId ? {nativeLaunch} : {}),
          ...(prior.sessionId && prior.sessionId !== state.sessionId ? { previousSessionIds: [...new Set([...previous, prior.sessionId])] } : {}),
          ...(metadata ? { model: metadata.model, modelOverride: owner.modelSelection ?? prior.modelOverride, cwd: metadata.cwd, ...(metadata.permissionMode ? { permissionMode: metadata.permissionMode, prePlanMode: metadata.prePlanMode } : {}), turns: metadata.turns, startedAt: metadata.startedAt, ...(metadata.totalCostUsd !== undefined ? { totalCostUsd: metadata.totalCostUsd } : {}) } : {}),
          toolCallCount: toolCounts.get(state.sessionId) ?? 0, ...(lastTurnAt !== undefined ? { lastTurnAt } : {}), chatState, sessionError: problem ?? nativeError } }
        repository.threadCommands.update(threadId, { context })

        if (state.status === 'live' && metadata?.permissionMode && metadata.permissionMode !== prior.permissionMode
          && (metadata.permissionMode === 'plan' || prior.permissionMode === 'plan')) {
          broadcast('threads', { type: 'SET_PHASE', source: 'native', threadId, phase: metadata.permissionMode === 'plan' ? 'Plan' : 'Edit' })
        }
        updateChatState(threadId, chatState)
      } catch (error) {
        // An error replaces the published summary even when the next native snapshot is identical.
        lastMetadata = ''
        journalPending = false
        problem = error instanceof Error ? error.message : 'Native conversation history could not be synchronized'
        const thread = ownsHistory() ? repository.threadQueries.byId(threadId) : undefined
        if (thread && thread.context?.claudeCode?.sessionError !== problem) {
          const context = { ...thread.context, claudeCode: { ...thread.context?.claudeCode, sessionError: problem, chatState: 'error' } }
          repository.threadCommands.update(threadId, { context }); updateChatState(threadId, 'error')
        }
      }
    })().finally(() => { inFlight = undefined })
    return inFlight
  }
  const timer = setInterval(() => { void flush() }, 250)
  timer.unref?.()
  const dispose = () => {
    disposed = true
    clearInterval(timer)
    historyWatchers.delete(dispose)
  }
  historyWatchers.add(dispose)
  void flush()
  owner.beforeRelease(async () => {
    clearInterval(timer)
    try {
      await inFlight
      if (!disposed) {
        do { await flush() } while (journalPending && ownsHistory())
      }
    } finally {
      dispose()
    }
  })
  return {
    acceptSubmission(receipt: ClaudeNativeSubmissionReceipt, references: MessageReferences) {
      if (!ownsHistory() || receipt.sessionId !== owner.state.sessionId) return
      const key = JSON.stringify([receipt.sessionId, receipt.uuid]), retained = structuredClone(references)
      acceptedReferences.set(key, retained)
      const existing = nativeMessages.get(key)
      if (existing?.terminal) updateMessageState(existing.id, { references: retained })
    },
  }
}
