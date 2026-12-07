import { createClaudeLifecycleTrace } from './lifecycle-trace.ts'
import { createClaudeBillingState, type ClaudeBillingObservation } from '../../../common/native-billing.ts'
import { parseMcpElicitationForm, validateMcpElicitationForm } from '#features/code/common/mcp-elicitation-form.ts'
import { createClaudeNestedActivity, type ClaudeNestedActivity } from './nested-activity.ts'
import { ClaudeProtocolError, ClaudeResultError } from './errors.ts'
import { normaliseResult, type QueryHandle } from './query.ts'
import { CLAUDE_UI_TEXT_MAX_LENGTH } from '../../../common/native-prompt-limits.ts'
import { ControlRequestLineSchema, type ControlRequestLine, type QueryResult, type ResultLine, type StreamLine, type UserInputMessage } from './types.ts'

export interface ClaudeConversationTurn {
  handle: QueryHandle
  inputId?: string
  /** Explicit teardown won before or during consumption; never register new app ownership. */
  stopped: boolean
  /** Native process cost already accounted for before this turn. */
  costBaseline: number
  activity: ClaudeNestedActivity
}
export type ClaudeSessionCostObserver = (sessionId: string, totalCostUsd: number) => void
export type ClaudeTurnConsumer = (turn: ClaudeConversationTurn) => Promise<void>
export type ClaudePrintPrediction =
  | { kind: 'result'; signal: AbortSignal }
  | { kind: 'offer'; signal: AbortSignal; text: string }

export interface ClaudeConversation {
  readonly billing?: ClaudeBillingObservation
  readonly handle: QueryHandle
  readonly busy: boolean
  readonly closing: boolean
  readonly sessionId?: string
  readonly sessionCwd?: string
  /** Last acknowledged selection, distinct from observed effective model. */
  readonly modelSelection?: string
  readonly done: Promise<void>
  start(input: string | UserInputMessage, consume: ClaudeTurnConsumer): string
  release(handle: QueryHandle): boolean
  ownsTurn(handle: QueryHandle): boolean
  hasPendingToolApproval(requestId: string): boolean
  hasPendingElicitation(requestId: string): boolean
  subscribe(listener: (event: StreamLine) => void): () => void
  subscribePrediction(listener: (event: ClaudePrintPrediction) => void): () => void
  close(): Promise<void>
  kill(): void
}

class ConversationQueue<T> implements AsyncIterable<T> {
  private values: T[] = []
  private waiting?: { resolve(value: IteratorResult<T>): void; reject(error: unknown): void }
  private ended = false
  private error?: unknown
  push(value: T): void {
    if (this.ended) return
    if (this.waiting) { this.waiting.resolve({ value, done: false }); this.waiting = undefined }
    else {
      if (this.values.length >= 4096) throw new ClaudeProtocolError('conversation turn event queue exceeded its limit')
      this.values.push(value)
    }
  }
  close(error?: unknown): void {
    this.ended = true
    this.error = error
    if (this.waiting) {
      if (error) this.waiting.reject(error)
      else this.waiting.resolve({ value: undefined as T, done: true })
      this.waiting = undefined
    }
  }
  [Symbol.asyncIterator](): AsyncIterator<T> {
    return { next: () => {
      if (this.error) return Promise.reject(this.error)
      if (this.values.length) return Promise.resolve({ value: this.values.shift()!, done: false })
      if (this.ended) return Promise.resolve({ value: undefined as T, done: true })
      if (this.waiting) return Promise.reject(new ClaudeProtocolError('a conversation turn has one event consumer'))
      return new Promise((resolve, reject) => { this.waiting = { resolve, reject } })
    }, return: async () => ({ value: undefined as T, done: true }) }
  }
}

/** One reader for the process lifetime; an ordinary result ends only its turn. */
export function createClaudeConversation(native: QueryHandle, consumeAutonomous: ClaudeTurnConsumer, accountedCostUsd = 0, reportCost?: ClaudeSessionCostObserver): ClaudeConversation {
  type ActiveTurn = { turn: ClaudeConversationTurn; queue: ConversationQueue<StreamLine>; consumed: Promise<void>; released: Promise<void>; resolveRelease(): void; terminal: boolean; resolve(result: QueryResult): void; reject(error: unknown): void }
  const activity = createClaudeNestedActivity()
  const billing = createClaudeBillingState()
  const trace = createClaudeLifecycleTrace('conversation', undefined, native.pid)
  let active: ActiveTurn | undefined
  let pending: { inputId: string; consume: ClaudeTurnConsumer } | undefined
  let closing = false
  let exited = false
  let stopped = false
  let sessionId: string | undefined
  let sessionCwd: string | undefined
  let changingModel = false
  let modelSelection: string | undefined
  if (!Number.isFinite(accountedCostUsd) || accountedCostUsd < 0) throw new ClaudeProtocolError('Invalid accounted native cost baseline')
  let cumulativeCost = accountedCostUsd
  let consumerFailure: unknown
  const listeners = new Set<(event: StreamLine) => void>()
  const predictionListeners = new Set<(event: ClaudePrintPrediction) => void>()
  let prediction: { sessionId: string; lifetime: AbortController; offered: boolean } | undefined
  function retirePrediction(): void {
    prediction?.lifetime.abort()
    prediction = undefined
  }
  let nativePredictionsPaused = false
  let syncingPredictions = false
  async function syncPredictionAvailability(): Promise<void> {
    if (syncingPredictions || closing || exited) return
    syncingPredictions = true
    try {
      // One native switch governs every window attached to this process.
      while (!closing && !exited && nativePredictionsPaused !== (predictionListeners.size === 0)) {
        const pause = predictionListeners.size === 0
        try { await native.setPromptSuggestionsPaused(pause) }
        catch { return } // Older clients may refuse this control; local presentation is still fenced.
        nativePredictionsPaused = pause
      }
    } finally { syncingPredictions = false }
  }
  queueMicrotask(() => { void syncPredictionAvailability() })
  function notifyPrediction(event: ClaudePrintPrediction): void {
    for (const listener of predictionListeners) { try { listener(event) } catch { /* isolate presentation */ } }
  }
  // Native workers can ask concurrently; present one permission, dialog or MCP input at a time.
  const permissionRequests = new Map<string, ControlRequestLine>()
  const settledPermissions = new Set<string>()
  let presentedPermission: string | undefined
  function retirePermission(requestId: string): void {
    permissionRequests.delete(requestId)
    if (presentedPermission === requestId) presentedPermission = undefined
    settledPermissions.add(requestId)
    if (settledPermissions.size > 4096) settledPermissions.delete(settledPermissions.values().next().value!)
  }
  function clearPermissions(): void {
    permissionRequests.clear(); settledPermissions.clear(); presentedPermission = undefined
  }
  function showNextPermission(): void {
    if (presentedPermission || closing || exited || active?.terminal) return
    const next = permissionRequests.entries().next().value
    if (!next) return
    presentedPermission = next[0]
    const current = active ?? activate(consumeAutonomous)
    current.queue.push(next[1])
  }
  const processHandle: QueryHandle = { ...native, async setModel(model) {
    if (closing || exited) throw new ClaudeProtocolError('conversation is closed')
    if (changingModel || active || pending || permissionRequests.size) throw new ClaudeProtocolError('conversation must be idle before changing model')
    retirePrediction()
    changingModel = true
    try {
      await native.setModel(model)
      if (closing || exited) throw new ClaudeProtocolError('conversation closed while changing model')
      modelSelection = model
    } finally { changingModel = false }
  }, respond(requestId, response) {
    if (settledPermissions.has(requestId)) throw new ClaudeProtocolError('native permission request has already settled')
    if (permissionRequests.get(requestId)?.request.subtype === 'request_user_dialog') throw new ClaudeProtocolError('generic dialog requires its own response type')
    if (permissionRequests.get(requestId)?.request.subtype === 'elicitation') throw new ClaudeProtocolError('MCP elicitation requires its own response type')
    native.respond(requestId, response)
    if (permissionRequests.has(requestId)) {
      retirePermission(requestId)
      try { showNextPermission() } catch (error) {
        closing = true; activity.close(); clearPermissions(); native.kill()
        throw error
      }
    }
  }, respondElicitation(requestId, response) {
    const pending = permissionRequests.get(requestId)
    if (closing || exited || presentedPermission !== requestId || pending?.request.subtype !== 'elicitation' || settledPermissions.has(requestId))
      throw new ClaudeProtocolError('MCP elicitation is no longer pending')
    if (response.action === 'accept') {
      if (pending.request.mode === 'url') {
        if (response.content !== undefined) throw new ClaudeProtocolError('URL elicitation cannot contain form content')
      } else {
        const form = parseMcpElicitationForm(pending.request.requested_schema, Array.isArray(pending.request.property_order) ? pending.request.property_order as string[] : undefined)
        if (!validateMcpElicitationForm(form, response.content).valid) throw new ClaudeProtocolError('MCP elicitation form response is invalid')
      }
    }
    native.respondElicitation(requestId, response)
    retirePermission(requestId)
    try { showNextPermission() } catch (error) {
      closing = true; activity.close(); clearPermissions(); native.kill(); throw error
    }
  }, cancelUserDialog(requestId) {
    if (settledPermissions.has(requestId) || permissionRequests.get(requestId)?.request.subtype !== 'request_user_dialog') throw new ClaudeProtocolError('generic dialog is no longer pending')
    native.cancelUserDialog(requestId)
    retirePermission(requestId)
    try { showNextPermission() } catch (error) {
      closing = true; activity.close(); clearPermissions(); native.kill(); throw error
    }
  } }


  function activate(consume: ClaudeTurnConsumer, inputId?: string): ActiveTurn {
    retirePrediction()
    const queue = new ConversationQueue<StreamLine>()
    let resolve!: (result: QueryResult) => void
    let reject!: (error: unknown) => void
    const result = new Promise<QueryResult>((yes, no) => { resolve = yes; reject = no })
    result.catch(() => {})
    const turn = { handle: { ...processHandle, events: queue, result }, inputId, stopped, costBaseline: cumulativeCost, activity }
    let resolveRelease!: () => void
    const released = new Promise<void>(resolve => { resolveRelease = resolve })
    const current: ActiveTurn = { turn, queue, resolve, reject, released, resolveRelease, terminal: false, consumed: Promise.resolve() }
    trace('turn_start')
    active = current
    current.consumed = Promise.resolve().then(() => consume(turn)).catch(error => {
      consumerFailure = error
      closing = true
      native.kill()
      throw error
    })
    current.consumed.catch(() => {})
    return current
  }

  const done = (async () => {
    let failure: unknown
    try {
      for await (const event of native.events) {
        const line = event as Record<string, unknown>
        if (line.type === 'system' && line.subtype === 'apack_print_session_cost') {
          const total = line.total_cost_usd
          if (sessionId && line.session_id === sessionId && typeof total === 'number' && Number.isFinite(total) && total > cumulativeCost) {
            cumulativeCost = total
            try { reportCost?.(sessionId, total) } catch { /* An app observer cannot interrupt the native stream. */ }
          }
          continue
        }
        if (line.type === 'prompt_suggestion') {
          const text = line.suggestion
          if (prediction && !prediction.offered && !closing && !active && !pending && !permissionRequests.size
            && line.session_id === prediction.sessionId && typeof line.uuid === 'string' && line.uuid
            && typeof text === 'string' && text.trim() && text.length <= CLAUDE_UI_TEXT_MAX_LENGTH) {
            prediction.offered = true
            notifyPrediction({ kind: 'offer', signal: prediction.lifetime.signal, text })
          }
          continue
        }
        if (line.type === 'conversation_reset') {
          retirePrediction()
          if (typeof line.new_conversation_id !== 'string' || !line.new_conversation_id.trim()) {
            throw new ClaudeProtocolError('native conversation reset has no identity')
          }
          // Native resets its cost ledger independently of the later session/init identity.
          trace('reset')
          billing.reset(line.new_conversation_id)
          sessionId = undefined
          cumulativeCost = 0
          if (active) active.turn.costBaseline = 0
        }
        if (line.type === 'system' && line.subtype === 'init') {
          if (line.session_id !== sessionId) retirePrediction()
          if (typeof line.session_id === 'string' && line.session_id) { sessionId = line.session_id; billing.reset(sessionId) }
          if (typeof line.cwd === 'string' && line.cwd) sessionCwd = line.cwd
        }
        if (pending && line.type === 'command_lifecycle' && line.command_uuid === pending.inputId && line.state === 'started') {
          if (active) throw new ClaudeProtocolError('native inputs overlapped before the prior turn completed')
          activate(pending.consume, pending.inputId)
          pending = undefined
        }
        if (pending && line.type === 'command_lifecycle' && line.command_uuid === pending.inputId
          && ['cancelled', 'discarded', 'refused'].includes(String(line.state))) {
          if (active) throw new ClaudeProtocolError('pending input ended while another turn was active')
          const rejected = activate(pending.consume, pending.inputId)
          pending = undefined
          const error = new ClaudeProtocolError(`native input ${String(line.state)} before starting`)
          rejected.reject(error)
          rejected.queue.close(error)
          await rejected.consumed
          if (active === rejected) active = undefined
          for (const listener of listeners) { try { listener(event) } catch { /* isolate observers */ } }
          continue
        }
        if (line.type === 'rate_limit_event' && typeof line.session_id === 'string') billing.observe(line.session_id, line.rate_limit_info)
        const nested = activity.receive(event)
        for (const listener of listeners) { try { listener(event) } catch { /* isolate raw observers */ } }
        if (nested) continue
        if (line.type === 'control_request') {
          const parsed = ControlRequestLineSchema.safeParse(event)
          if (!parsed.success) throw new ClaudeProtocolError('malformed native control request')
          const request = parsed.data
          if (request.request.subtype === 'can_use_tool' || request.request.subtype === 'request_user_dialog' || request.request.subtype === 'elicitation') {
            const id = request.request_id
            if (!id) throw new ClaudeProtocolError('native permission request has no identity')
            if (settledPermissions.has(id) || permissionRequests.has(id)) continue
            if (permissionRequests.size >= 4096) throw new ClaudeProtocolError('native permission queue exceeded its limit')
            permissionRequests.set(id, request)
            showNextPermission()
            continue
          }
        }
        if (line.type === 'control_cancel_request') {
          const id = line.request_id
          if (typeof id !== 'string' || !id) throw new ClaudeProtocolError('native permission cancellation has no identity')
          if (permissionRequests.has(id)) {
            const wasPresented = presentedPermission === id
            retirePermission(id)
            if (wasPresented) (active ?? activate(consumeAutonomous)).queue.push(event)
            showNextPermission()
            continue
          }
        }
        // Background handback can drain an idle native result without an assistant turn.
        // Keep its raw observation and cumulative ledger, but do not create a chat placeholder.
        if (!active && line.type === 'result' && line.subtype === 'success' && line.is_error !== true
          && line.num_turns === 0 && line.result === '' && !line.user_message_uuid
          && typeof line.origin === 'object' && line.origin !== null
          && 'kind' in line.origin && line.origin.kind === 'task-notification'
          && 'producer' in line.origin && line.origin.producer === 'session-task') {
          cumulativeCost = Math.max(cumulativeCost, normaliseResult(event as ResultLine).totalCostUsd)
          continue
        }
        if (!active && (line.type === 'assistant' || line.type === 'result'
          || line.type === 'stream_event' || line.type === 'control_request')) activate(consumeAutonomous)
        const current = active
        if (!current) continue
        if (line.type !== 'result') { current.queue.push(event); continue }
        const raw = event as ResultLine
        if (current.turn.inputId && raw.user_message_uuid && raw.user_message_uuid !== current.turn.inputId) {
          throw new ClaudeProtocolError('native result belongs to a different input')
        }
        current.queue.push(event)
        const normalized = normaliseResult(raw)
        cumulativeCost = Math.max(cumulativeCost, normalized.totalCostUsd)
        if (raw.subtype === 'success' && raw.is_error !== true) {
          if (current.turn.inputId && sessionId && sessionId === raw.session_id && !closing && predictionListeners.size) {
            const lifetime = new AbortController()
            prediction = { sessionId, lifetime, offered: false }
            notifyPrediction({ kind: 'result', signal: lifetime.signal })
          }
          current.resolve(normalized)
        }
        else current.reject(new ClaudeResultError(raw.subtype, raw.errors?.length ? raw.errors : raw.result ? [raw.result] : [], raw.session_id))
        trace('turn_end', {outcome:raw.subtype === 'success' && raw.is_error !== true ? 'ok' : 'error'})
        current.terminal = true
        current.queue.close()
        // A released terminal consumer may close this process while replaying a queued input.
        // Waiting for that consumer here would make close wait on itself.
        await Promise.race([current.consumed, current.released])
        if (active === current) active = undefined
        showNextPermission()
      }
    } catch (error) { failure = error; native.kill() }
    finally {
      failure ??= consumerFailure
      exited = true
      closing = true
      while (active || pending) {
        if (!active && pending) { activate(pending.consume, pending.inputId); pending = undefined }
        const current = active
        if (!current) break
        const error = failure ?? new ClaudeProtocolError('conversation exited before the turn completed')
        current.reject(error)
        current.queue.close(error)
        await current.consumed.catch(() => {})
        if (active === current) active = undefined
      }
      trace('exit', {outcome: failure ? 'error' : stopped ? 'cancelled' : 'closed'})
      activity.close()
      clearPermissions()
      retirePrediction()
      predictionListeners.clear()
      listeners.clear()
    }
    if (failure) throw failure
  })()
  done.catch(() => {})

  return {
    handle: processHandle,
    get billing() { return closing || exited ? undefined : billing.value },
    get busy() { return changingModel || active !== undefined || pending !== undefined || permissionRequests.size > 0 },
    get closing() { return closing || exited },
    get sessionId() { return sessionId },
    get sessionCwd() { return sessionCwd },
    get modelSelection() { return modelSelection },
    done,
    start(input, consume) {
      if (closing || exited) throw new ClaudeProtocolError('conversation is closed')
      if (changingModel || active || pending || permissionRequests.size) throw new ClaudeProtocolError('conversation already has an active input or permission request')
      retirePrediction()
      const inputId = native.send(input)
      pending = { consume, inputId }
      return inputId
    },
    ownsTurn(handle) { return active?.turn.handle === handle },
    hasPendingToolApproval(requestId) { return !closing && !exited && presentedPermission === requestId && permissionRequests.get(requestId)?.request.subtype === 'can_use_tool' && !settledPermissions.has(requestId) },
    hasPendingElicitation(requestId) { return !closing && !exited && presentedPermission === requestId && permissionRequests.get(requestId)?.request.subtype === 'elicitation' && !settledPermissions.has(requestId) },
    release(handle) {
      if (active?.turn.handle !== handle) return false
      if (!active.terminal) {
        const error = new ClaudeProtocolError('conversation turn was stopped before completion')
        stopped = true
        active.turn.stopped = true
        closing = true
        active.reject(error)
        active.queue.close(error)
        activity.close()
        clearPermissions()
        native.kill()
      } else { active.queue.close(); active.resolveRelease() }
      active = undefined
      return true
    },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    subscribePrediction(listener) {
      const wasEmpty = predictionListeners.size === 0
      predictionListeners.add(listener)
      if (wasEmpty) void syncPredictionAvailability()
      return () => {
        if (!predictionListeners.delete(listener) || predictionListeners.size) return
        retirePrediction()
        void syncPredictionAvailability()
      }
    },
    async close() {
      retirePrediction()
      closing = true
      await native.close()
      await done
    },
    kill() { retirePrediction(); activity.close(); clearPermissions(); stopped = true; if (active) active.turn.stopped = true; closing = true; native.kill() },
  }
}
