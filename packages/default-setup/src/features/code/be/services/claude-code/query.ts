import { ClaudeMcpElicitationAnswerSchema, type ClaudeMcpElicitationAnswer } from '#features/code/common/mcp-elicitation.ts'
import { prepareClaudePrintClients } from './print-client-bridge.ts'
import { ClaudeMemoryDialogSchema, ClaudeModelCatalogSchema, type ClaudeMemoryDialog, type ClaudeModelCatalog } from './host-controls.ts'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { ClaudeMcpAppConnection } from './mcp-app-connection.ts'
import type { ClaudeTranscriptMcpApp } from '#features/code/common/print-mcp-authentication.ts'
import { createClaudePromptHosts } from './ui-prompt-host.ts'
import { createClaudeUiControls, type ClaudeUiControls } from './ui-controls.ts'
import { createBackgroundTaskTracker } from './background-tasks.ts'
import { createHookRegistry } from './hooks.ts'
/**
 * High-level streaming conversation API.
 *
 * `query()` spawns `claude -p` in stream-json mode, drives the control loop,
 * and exposes two things to the caller:
 *
 *   - an async iterable of parsed stream events (everything except the
 *     control-request traffic, which is handled internally)
 *   - a `result` promise that resolves with the first normalised result
 *
 * Two modes, picked by whether an initial `prompt` is provided:
 *
 *  1. **Single-turn (default)**: pass `{ prompt }`. The wrapper writes the
 *     turn, immediately EOFs stdin, and the CLI runs once + exits. Drain
 *     `handle.events` in a `for await` and then `await handle.result`.
 *     No cleanup needed — the child unwinds itself.
 *
 *  2. **Multi-turn (opt-in)**: pass `{ keepStdinOpen: true, prompt }` OR
 *     pass no prompt. The wrapper leaves stdin open; the caller drives
 *     follow-up turns via `handle.send(text)` and MUST call `handle.close()`
 *     when done. Forgetting to close hangs the child until process exit.
 *
 * The implementation uses a fan-out: the raw NDJSON stream from the child is
 * consumed once by an internal pump that (a) routes control requests to the
 * control router and (b) pushes everything else into an async queue the
 * public iterable reads from. This is the only way to share a single Readable
 * between "internal logic" and "caller" without races.
 */

import { createLogger } from '@apackdev/sdk/logger'
import { argsFromOptions } from './args.ts'
import { PermissionModeSchema, type PermissionMode } from './types.ts'
import { z } from 'zod'
import { createControlRouter } from './control.ts'
import { createHostControls, ClaudeInitializationSchema, ClaudeContextUsageSchema, ClaudeSettingsSchema, ClaudeInterruptReceiptSchema, ClaudeMcpStatusSchema, ClaudeFileRewindSchema, ClaudePlanSchema } from './host-controls.ts'
import type { ClaudeInitialization, ClaudeContextUsage, ClaudeSettings, ClaudeInterruptReceipt, ClaudeMcpStatus, ClaudeFileRewind, ClaudePlan } from './host-controls.ts'
import {
  ClaudeAbortError,
  type ClaudeCodeError,
  ClaudeExitError,
  ClaudeProtocolError,
  ClaudeResultError,
} from './errors.ts'
import * as runner from './runner.ts'
import type { StreamHandle } from './runner.ts'

const logger = createLogger('claude-code-query')
import type {
  KnownStreamLine,
  ControlRequestLine,
  QueryOptions,
  QueryResult,
  ResultLine,
  StreamLine,
  UserInputMessage,
} from './types.ts'

type ClaudeMcpAuthentication = {
  authUrl?: string
  requiresUserAction: boolean
  callbackExpected: boolean
  state?: string
}
const claudeMcpAuthenticationSchema = z.object({
  authUrl: z.string().max(16_384).optional(),
  requiresUserAction: z.boolean(),
  callbackExpected: z.boolean(),
  state: z.string().max(2048).optional(),
}) satisfies z.ZodType<ClaudeMcpAuthentication>

export interface QueryHandle {
  /** Exact native child identity for owned process handoff and cleanup verification. */
  readonly pid: number | undefined
  /** Structured native UI controls; requires initialized ui_surface_v1 capability. */
  readonly ui: ClaudeUiControls
  /** Native commands, models and capabilities, available before a model turn. */
  readonly initialized: Promise<ClaudeInitialization>
  readonly mcpApps: boolean
  /** Explicit dryRun is required: preview and mutation have different effects. */
  rewindFiles(userMessageId: string, options: { dryRun: boolean }): Promise<ClaudeFileRewind>
  /** Resolves with the session id as soon as the CLI emits `system/init`. */
  readonly sessionId: Promise<string>
  /** Every non-control stream line, in order, until the child exits. */
  readonly events: AsyncIterable<StreamLine>
  /** Pending native task state when this result was emitted, independent of later buffered events. */
  hasPendingBackgroundTasks(result: StreamLine): boolean
  /** First normalised result; later multi-turn results arrive through events. */
  readonly result: Promise<QueryResult>
  /** Write a user turn and return its host UUID. Lifecycle/replay events confirm native acceptance; throws when stdin is closed. */
  send(text: string | UserInputMessage): string
  /**
   * Send a control_response back to the CLI for a surfaced control_request.
   * Only meaningful when `surfaceControlRequests: true` — in callback mode
   * the router handles responses internally.
   *
   * For a `can_use_tool` request the CLI parses this against a Zod union, and both branches have a
   * required field: `allow` needs `updatedInput` (an empty object means "run with the original input",
   * but the key must be there) and `deny` needs `message`. Both are optional in the signature below
   * because one `respond` serves every control request, so nothing here enforces it.
   *
   * Sending `{ behavior: 'allow' }` with no `updatedInput` does not fail loudly: the CLI's parse throws,
   * its own try/catch turns that into `{ behavior: 'deny', message: 'Tool permission request failed:
   * ZodError: …' }`, and every approved Write, Bash and Edit comes back as a red error on the
   * tool-activity row having never run. That happened once and took a while to find.
   */
  respond(requestId: string, response: { behavior: 'allow' | 'deny'; message?: string; updatedInput?: unknown }): void
  /** Send an MCP form/URL answer through its distinct correlated native response channel. */
  respondElicitation(requestId: string, response: ClaudeMcpElicitationAnswer): void
  /** Cancel an unsupported generic dialog through its native response channel. */
  cancelUserDialog(requestId: string): void
  /** Cancel the current turn and await its native acknowledgement; optionally cancel queued inputs. */
  interrupt(options?: { cancelQueued?: boolean }): Promise<ClaudeInterruptReceipt>
  /** Cancel one input in this print process's native queue; false means Claude did not remove it. */
  cancelQueuedMessage(messageUuid: string): Promise<boolean>
  /** Request process-wide prediction pause or resume; acknowledgement does not establish native eligibility. */
  setPromptSuggestionsPaused(paused: boolean): Promise<void>
  /** Ask Claude to suggest a title without persisting it or appending a user turn. */
  suggestSessionTitle(description: string): Promise<string | null>
  /** Rename the native session; an explicit ID protects against renaming a different session. */
  renameSession(title: string, sessionId?: string): Promise<void>
  /** Read the current native plan without a model turn. */
  getPlan(): Promise<ClaudePlan>
  /** Read live MCP server and tool status without a model turn. */
  getMcpStatus(): Promise<ClaudeMcpStatus>
  openTranscriptMcpAppConnection(source: ClaudeTranscriptMcpApp, sessionId: string, signal: AbortSignal): Promise<ClaudeMcpAppConnection>
  mcpAppConnectionSignal(serverName: string): AbortSignal
  readMcpAppResource(serverName: string, uri: string, signal?: AbortSignal): Promise<unknown>
  callMcpAppTool(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>
  controlMcpServer(serverName: string, operation: 'reconnect' | 'enable' | 'disable'): Promise<ClaudeMcpStatus>
  beginMcpAuthentication(serverName: string): Promise<ClaudeMcpAuthentication>
  submitMcpOAuthCallback(serverName: string, callbackUrl: string): Promise<void>
  /** Read structured context usage; summary avoids per-category token-count API calls. */
  getContextUsage(): Promise<ClaudeContextUsage>
  /** Read native instructions and effective memory availability without a model turn. */
  getMemoryDialog(): Promise<ClaudeMemoryDialog>
  /** Descriptive native availability; custom IDs may be absent. Does not change selection. */
  getModels(): Promise<ClaudeModelCatalog>
  /** Effective native settings for an explicit same-session terminal handoff. Backend only. */
  getSettings(): Promise<ClaudeSettings>
  /** Acknowledges selection only; effective-model metadata comes from native turns. */
  setModel(model: string): Promise<void>
  /** Change the running CLI policy and return its acknowledged permission mode. */
  setPermissionMode(mode: PermissionMode): Promise<PermissionMode>
  /** Last native acknowledgement, initialized from the native handshake. */
  getPermissionMode(): Promise<PermissionMode | undefined>
  /** Close stdin and wait for the child to exit. */
  close(): Promise<void>
  /** Force-terminate the child process. */
  kill(): void
}

/**
 * Start a streaming Claude Code conversation.
 *
 * Resolves once the child has been spawned — the async iterable and promises
 * on the returned handle drive the rest of the lifecycle.
 */
export async function query(opts: QueryOptions, { promptSuggestions = false, mcpApps = false } = {}): Promise<QueryHandle> {
  const appHostSetting = opts.env?.CLAUDE_CODE_MCP_APPS_HOST ?? process.env.CLAUDE_CODE_MCP_APPS_HOST ?? '1'
  const mcpAppsEnabled = mcpApps && ['1', 'true'].includes(appHostSetting)
  const hooks = createHookRegistry(opts.hooks)
  const args = argsFromOptions(opts)
  let processId: number | undefined
  const bunOptions = opts.env && Object.prototype.hasOwnProperty.call(opts.env, 'BUN_OPTIONS') ? opts.env.BUN_OPTIONS : process.env.BUN_OPTIONS
  const printClients = await prepareClaudePrintClients({ bunOptions, currentPid: () => processId, observeCost: promptSuggestions })
  let stream: StreamHandle
  try {
    stream = await runner.spawnStream(args, {
      cwd: opts.cwd,
      env: { ...opts.env, BUN_OPTIONS: printClients.bunOptions,
        ...(mcpApps && { CLAUDE_CODE_MCP_APPS_HOST: appHostSetting }) },
      signal: opts.signal,
      cliPath: opts.cliPath,
    })
    processId = stream.child.pid
  } catch (error) { await printClients.close(); throw error }
  const closeClients = () => { processId = undefined; return printClients.close() }
  stream.done().then(closeClients, closeClients).catch(() => {})

  const router = createControlRouter({
    onPermissionRequest: opts.onPermissionRequest,
    onControlRequest: request => request.subtype === 'hook_callback' && hooks.callbackIds.has(String(request.callback_id))
      ? hooks.handle(request)
      : opts.onControlRequest ? opts.onControlRequest(request) : Promise.reject(new Error(`Unhandled control request ${request.subtype}`)),
  })

  // ─── Fan-out plumbing ─────────────────────────────────────────────────────

  const eventQueue = new AsyncQueue<StreamLine>()
  const sessionId = deferred<string>()
  const resultPromise = deferred<QueryResult>()

  // Attach no-op catches immediately so Node doesn't treat a rejection that
  // lands before the caller's `await` as an unhandled rejection. The caller's
  // later `await handle.result` / `await handle.sessionId` still observes the
  // error — attaching a handler doesn't consume it for other awaiters.
  sessionId.promise.catch(() => {})
  resultPromise.promise.catch(() => {})

  // Pump: single reader over the child's NDJSON stream. Runs until the
  // generator completes (child exited). It never rejects on its own: the
  // `stream.done()` handler below is the single source of truth for
  // "what happened at child exit".
  let permissionMode: PermissionMode | undefined
  const surfaceControlRequests = opts.surfaceControlRequests ?? false
  const backgroundTasks = createBackgroundTaskTracker()
  const hostControls = createHostControls(value => stream.write(value), stream.child.pid)
  const promptHosts = createClaudePromptHosts(value => stream.write(value), async (clientId, input) => input.decorations?.length && printClients.projection.prompt ? { ...input, decorations: await printClients.projection.prompt(clientId, input.decorations) } : input)
  const pumpPromise = pump(stream, router, eventQueue, sessionId, resultPromise, surfaceControlRequests, hostControls, hooks.callbackIds, backgroundTasks, promptHosts, printClients.readSessionCost)
    .catch(err => {
      hostControls.close(err)
      sessionId.reject(err)
      resultPromise.reject(err)
      eventQueue.fail(err)
    })

  // Verified against pinned 2.1.299/2.1.300 binaries: initialization returns native metadata
  // without a user prompt. Route the response independently from the public event consumer.
  let mcpControlServer: string | undefined
  const mcpAppProcess = new AbortController()
  const mcpAppConnections = new Map<string, AbortController>()
  const retireMcpAppProcess = () => mcpAppProcess.abort(new Error('The Claude conversation closed'))
  void stream.done().then(retireMcpAppProcess, retireMcpAppProcess)

  function retireMcpAppConnection(serverName: string) {
    const connection = mcpAppConnections.get(serverName)
    mcpAppConnections.delete(serverName)
    connection?.abort(new Error('The MCP server connection changed'))
  }
  async function blockedMcpAppServers(signal = mcpAppProcess.signal): Promise<ReadonlySet<string>> {
    if (!mcpAppsEnabled || !(await initialized).capabilities?.includes('mcp_call_result_not_for_model_v1')) return new Set()
    try {
      const blocked = await printClients.mcpTranscript({ operation: 'policy' }, signal)
      return new Set(z.array(z.string().min(1).max(1024)).max(4096).parse(blocked))
    } catch (error) {
      // Unreviewed CLI builds expose the public print controls without a pinned Client socket.
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT' && !signal.aborted) return new Set()
      throw error
    }
  }
  // Cold initialization loads native settings/plugins before it can answer a control request.
  const initialized = hostControls.request({ subtype: 'initialize', hooks: hooks.registrations, ...(promptSuggestions && { promptSuggestions }) }, 30_000)
    .then(value => ClaudeInitializationSchema.parse(value))
  initialized.catch(error => {
    hostControls.close(error)
    try { stream.kill('SIGTERM') }
    catch { logger.debug('Could not terminate Claude CLI after initialization failed') }
  })
  logger.debug('initialize control_request sent')

  // Wire child exit into the result promise. This is the single place that
  // decides "did the query complete successfully?" after the child exits —
  // `finaliseNoResult` classifies the exit state with full stderr context.
  stream.done().then(async ({ exitCode, signal, stderr }) => {
    // Drain pump before deciding final state — avoids racing stdout 'end'
    // (which finishes pump) against child 'close' (which fires stream.done).
    await pumpPromise
    hostControls.close()
    eventQueue.close()

    if (resultPromise.settled) return

    const err = finaliseNoResult(
      { exitCode, signal, stderr },
      args,
      opts.signal,
    )
    sessionId.reject(err)
    resultPromise.reject(err)
  }).catch(err => {
    hostControls.close(err)
    // Defensive: stream.done() itself shouldn't throw, but if it does, route
    // the error into the same rejection channels so nothing is left dangling.
    sessionId.reject(err)
    resultPromise.reject(err)
    eventQueue.fail(err)
  })

  // Push the initial user turn, if any.
  //
  // Stdin lifecycle: stdin stays open through the turn and closes only once the result promise
  // settles — which is when the pump has seen the terminal `result` line. Both halves matter.
  //
  // Closing it earlier, synchronously after `writeUserTurn`, breaks the stdio permission flow,
  // which is bidirectional: the CLI emits `can_use_tool` control_requests on stdout and expects a
  // `control_response` back on stdin. With stdin already EOF'd, either (a) the response-writes
  // silently no-op through the `if (!child.stdin.writable) return` guard in runner.ts and the CLI
  // waits forever for a response, or (b) the CLI detects stdin EOF *before* emitting the
  // control_request and short-circuits to its non-interactive fallback (prose "please approve in
  // your terminal"), never emitting `can_use_tool` at all. Either way the tools sit in a running
  // state with no approval block visible.
  //
  // Not closing it at all deadlocks the other way: `--print` mode keeps waiting for more stdin
  // after emitting its `result` line. Closing on settle gives the CLI stdin EOF alongside a result
  // it has already emitted, and it exits cleanly.
  //
  // `.then(autoClose, autoClose)` is deliberate: we close stdin on both
  // resolve and reject so aborts, parse errors, and child-crash rejections
  // still flush EOF cleanly. `stream.endInput()` is already idempotent
  // (runner.ts guards on `child.stdin.writable`) and wrapped in try/catch
  // as extra belt-and-suspenders for the "child already gone" edge case.
  //
  // Multi-turn callers (`keepStdinOpen: true`) bypass this entirely and
  // own the close lifecycle via `handle.close()`.
  if (opts.prompt !== undefined) {
    try {
      writeUserTurn(stream, opts.prompt)
    } catch (error) {
      hostControls.close(error instanceof Error ? error : new Error(String(error)))
      stream.kill('SIGTERM')
      throw error
    }
    if (!opts.keepStdinOpen && !surfaceControlRequests) {
      const autoClose = () => {
        hostControls.close()
        try { stream.endInput() } catch { /* already closed or child gone */ }
      }
      resultPromise.promise.then(autoClose, autoClose)
    }
  }

  // ─── Public handle ────────────────────────────────────────────────────────

  return {
    pid: stream.child.pid,
    ui: createClaudeUiControls(() => initialized, hostControls, promptHosts, printClients.projection),
    initialized,
    mcpApps: mcpAppsEnabled,
    sessionId: sessionId.promise,
    events: eventQueue,
    hasPendingBackgroundTasks: result => backgroundTasks.hasPendingTasks(result),
    result: resultPromise.promise,

    send(text: string | UserInputMessage): string {
      return writeUserTurn(stream, text)
    },

    respond(requestId: string, response: { behavior: 'allow' | 'deny'; message?: string; updatedInput?: unknown }): void {
      if (!stream.write({
        type: 'control_response',
        response: { subtype: 'success', request_id: requestId, response },
      })) throw new ClaudeProtocolError('could not send control response: stdin is closed')
    },

    respondElicitation(requestId, response): void {
      const id = z.string().min(1).parse(requestId)
      const answer = ClaudeMcpElicitationAnswerSchema.parse(response)
      if (!stream.write({ type: 'control_response', response: { subtype: 'success', request_id: id, response: answer } }))
        throw new ClaudeProtocolError('could not send elicitation response: stdin is closed')
    },

    cancelUserDialog(requestId): void {
      const id = z.string().min(1).parse(requestId)
      if (!stream.write({ type: 'control_response', response: { subtype: 'success', request_id: id, response: { behavior: 'cancelled' } } })) throw new ClaudeProtocolError('could not send dialog cancellation: stdin is closed')
    },

    async interrupt(options: { cancelQueued?: boolean } = {}): Promise<ClaudeInterruptReceipt> {
      const valid = z.object({ cancelQueued: z.boolean().optional() }).strict().parse(options)
      await initialized
      return ClaudeInterruptReceiptSchema.parse(await hostControls.request({
        subtype: 'interrupt',
        ...(valid.cancelQueued === undefined ? {} : { cancel_queued: valid.cancelQueued }),
      }))
    },

    async cancelQueuedMessage(messageUuid: string): Promise<boolean> {
      const message_uuid = z.string().min(1).parse(messageUuid)
      await initialized
      const response = await hostControls.request({ subtype: 'cancel_async_message', message_uuid })
      return z.object({ cancelled: z.boolean() }).parse(response).cancelled
    },

    async setPromptSuggestionsPaused(paused: boolean): Promise<void> {
      const valid = z.boolean().parse(paused)
      await initialized
      await hostControls.request({ subtype: 'set_prompt_suggestions_paused', paused: valid })
    },

    async suggestSessionTitle(description: string): Promise<string | null> {
      const text = z.string().trim().min(1).parse(description)
      await initialized
      const response = await hostControls.request({ subtype: 'generate_session_title', description: text, persist: false })
      return z.object({ title: z.string().nullable() }).parse(response).title
    },

    async renameSession(title: string, sessionId?: string): Promise<void> {
      const validTitle = z.string().trim().min(1).parse(title)
      await initialized
      await hostControls.request({ subtype: 'rename_session', title: validTitle, source: 'host',
        ...(sessionId === undefined ? {} : { session_id: sessionId }) })
    },

    async rewindFiles(userMessageId: string, options: { dryRun: boolean }): Promise<ClaudeFileRewind> {
      const id = z.string().trim().min(1).parse(userMessageId)
      const valid = z.object({ dryRun: z.boolean() }).strict().parse(options)
      await initialized
      return ClaudeFileRewindSchema.parse(await hostControls.request({subtype: 'rewind_files', user_message_id: id, dry_run: valid.dryRun}))
    },

    async getPlan(): Promise<ClaudePlan> {
      await initialized
      return ClaudePlanSchema.parse(await hostControls.request({ subtype: 'get_plan' }))
    },

    async controlMcpServer(serverName, operation): Promise<ClaudeMcpStatus> {
      if (!serverName.trim() || !['reconnect', 'enable', 'disable'].includes(operation)) throw new Error('Invalid MCP control')
      if (mcpControlServer !== undefined) throw new Error('Another MCP control is in progress')
      mcpControlServer = serverName
      if (operation !== 'enable') retireMcpAppConnection(serverName)
      try {
        await initialized
        if (operation !== 'disable' && (await blockedMcpAppServers()).has(serverName))
          throw new Error('This MCP server is blocked by managed settings')
        await hostControls.request(operation === 'reconnect'
          ? { subtype: 'mcp_reconnect', serverName }
          : { subtype: 'mcp_toggle', serverName, enabled: operation === 'enable' })
        return await this.getMcpStatus()
      } finally { mcpControlServer = undefined }
    },

    async beginMcpAuthentication(serverName) {
      const name = z.string().min(1).max(1024).parse(serverName)
      await initialized
      return claudeMcpAuthenticationSchema.parse(await hostControls.request({ subtype: 'mcp_authenticate', serverName: name }))
    },

    async submitMcpOAuthCallback(serverName, callbackUrl) {
      const name = z.string().min(1).max(1024).parse(serverName)
      const url = z.string().min(1).max(16_384).parse(callbackUrl)
      await initialized
      await hostControls.request({ subtype: 'mcp_oauth_callback_url', serverName: name, callbackUrl: url })
    },

    async openTranscriptMcpAppConnection(source, sessionId, signal) {
      const { capabilities } = await initialized
      if (!mcpAppsEnabled || !capabilities?.includes('mcp_call_result_not_for_model_v1'))
        throw new Error('Claude did not admit private MCP App operations')
      const retired = new AbortController()
      const bound = AbortSignal.any([signal, this.mcpAppConnectionSignal(source.serverName), retired.signal])
      const operation = (value: object, signal: AbortSignal) =>
        printClients.mcpTranscript({ ...value, source: { ...source, sessionId } }, signal)
      const claim = z.object({
        resourceUri: z.string().startsWith('ui://').max(4096),
        initial: z.object({
          arguments: z.record(z.string(), z.unknown()),
          result: z.object({ content: z.array(z.unknown()).max(128).optional(),
            structuredContent: z.unknown().optional(), _meta: z.record(z.string(), z.unknown()).optional() }),
        }),
      }).parse(await operation({ operation: 'claim' }, bound))
      void (async () => {
        for (;;) {
          await delay(500, undefined, { signal: bound, ref: false })
          await operation({ operation: 'check' }, bound)
        }
      })().catch(error => retired.abort(error))
      return {
        ...claim,
        signal: bound,
        read: (uri, signal) => operation({ operation: 'read', uri }, AbortSignal.any([bound, signal])),
        call: (tool, args, signal) => operation({ operation: 'call', tool, args }, AbortSignal.any([bound, signal])),
      }
    },

    mcpAppConnectionSignal(serverName) {
      mcpAppProcess.signal.throwIfAborted()
      if (mcpControlServer === serverName) throw new Error('The MCP server connection is changing')
      let connection = mcpAppConnections.get(serverName)
      if (!connection) {
        connection = new AbortController()
        mcpAppConnections.set(serverName, connection)
      }
      return AbortSignal.any([mcpAppProcess.signal, connection.signal])
    },

    async readMcpAppResource(serverName, uri, signal) {
      const { capabilities } = await initialized
      if (!mcpAppsEnabled || !capabilities?.includes('mcp_call_result_not_for_model_v1')) throw new Error('Claude did not admit private MCP App operations')
      return hostControls.request({ subtype: 'mcp_read_resource', serverName, uri }, 10_000, signal)
    },

    async callMcpAppTool(tool, args, signal) {
      const { capabilities } = await initialized
      if (!mcpAppsEnabled || !capabilities?.includes('mcp_call_result_not_for_model_v1')) throw new Error('Claude did not admit private MCP App operations')
      return hostControls.request({ subtype: 'mcp_call', tool, arguments: args, result_not_for_model: true }, 10_000, signal)
    },

    async getMcpStatus(): Promise<ClaudeMcpStatus> {
      await initialized
      const status = ClaudeMcpStatusSchema.parse(await hostControls.request({ subtype: 'mcp_status' }))
      const blocked = await blockedMcpAppServers()
      if (!blocked.size) return status
      return { ...status, mcpServers: status.mcpServers.map(server => blocked.has(server.name)
        ? { ...server, status: 'blocked-policy', tools: undefined } : server) }
    },

    async getContextUsage(): Promise<ClaudeContextUsage> {
      await initialized
      return ClaudeContextUsageSchema.parse(await hostControls.request({ subtype: 'get_context_usage', detail: 'summary' }))
    },

    async getMemoryDialog(): Promise<ClaudeMemoryDialog> {
      await initialized
      return ClaudeMemoryDialogSchema.parse(await hostControls.request({ subtype: 'get_memory_dialog' }))
    },

    async getSettings(): Promise<ClaudeSettings> {
      await initialized
      return ClaudeSettingsSchema.parse(await hostControls.request({ subtype: 'get_settings' }))
    },

    async getModels(): Promise<ClaudeModelCatalog> {
      await initialized
      return ClaudeModelCatalogSchema.parse(await hostControls.request({ subtype: 'list_models' }))
    },

    async setModel(model: string): Promise<void> {
      const selection = z.string().min(1).parse(model)
      await initialized
      await hostControls.request({ subtype: 'set_model', model: selection })
    },

    async setPermissionMode(mode: PermissionMode): Promise<PermissionMode> {
      const validMode = PermissionModeSchema.parse(mode)
      await initialized
      const response = await hostControls.request({ subtype: 'set_permission_mode', mode: validMode })
      permissionMode = z.object({ mode: PermissionModeSchema }).parse(response).mode
      return permissionMode
    },

    async getPermissionMode(): Promise<PermissionMode | undefined> {
      const metadata = await initialized
      if (permissionMode === undefined) {
        const parsed = PermissionModeSchema.safeParse(metadata.current_permission_mode)
        if (parsed.success) permissionMode = parsed.data
      }
      return permissionMode
    },

    /**
     * **Bounded by the child's own progress, never by a clock.**
     *
     * Closing stdin signals end-of-input, but acting on it is the CLI's choice, and a child that spawned
     * anything which inherited its stdio holds the pipe open whether it means to or not. So this used to
     * wait for ever: the caller never returned, and a conversation read as busy for the rest of the app's
     * run.
     *
     * A child that is still working is waited on for as long as it keeps working — a deadline on the clock
     * would refuse a busy machine's child for the load it ran under. One that has gone silent without
     * exiting is terminated instead.
     *
     * A genuine exit failure still throws, as it always did: only the silent-child path is new, and it is
     * the one case where there is nothing left to wait for.
     */
    async close(): Promise<void> {
      retireMcpAppProcess()
      promptHosts.close()
      hostControls.close()
      stream.endInput()
      // Bounded by the child's own progress, not by a clock: a child still writing is waited on for as long
      // as it keeps writing. A child that has gone silent without exiting is terminated, because stdin EOF
      // is not something it has to act on — anything it started that inherited its stdio holds the pipe open,
      // and an unbounded await here is what leaves `closeIdleConversation` hung and the conversation reading
      // as busy for the rest of the app's run.
      const { exited } = await stream.waitForExitWhileWorking()
      // The pump ends when stdout does, which an exited child's closed pipes cause. One terminated for
      // silence may have left those pipes held by something it started, so there is nothing here to wait on.
      if (exited) await pumpPromise
    },

    kill(): void {
      retireMcpAppProcess()
      promptHosts.close()
      hostControls.close()
      stream.kill('SIGTERM')
    },
  }
}

// ─── Internals ───────────────────────────────────────────────────────────────

/** Normalise a caller-supplied turn to the NDJSON user-message shape. */
function writeUserTurn(stream: StreamHandle, turn: string | UserInputMessage): string {
  const message: UserInputMessage = typeof turn === 'string'
    ? { type: 'user', message: { role: 'user', content: turn }, parent_tool_use_id: null }
    : turn
  const uuid = message.uuid ?? randomUUID()
  if (!stream.write({ ...message, uuid })) throw new ClaudeProtocolError('could not send user turn: stdin is closed')
  return uuid
}

/**
 * Drain the child's NDJSON stream, dispatching control requests, forwarding
 * everything else to the event queue, and resolving sessionId / result at
 * the appropriate moments.
 *
 * Uses a discriminator switch on `KnownStreamLine` so narrowing is exhaustive
 * without casts. Any `line.type` value not in the known set falls through to
 * the default branch and is forwarded to the queue as an `UnknownLine` — the
 * CLI can add new types without crashing the pump.
 */
async function pump(
  stream: StreamHandle,
  router: ReturnType<typeof createControlRouter>,
  eventQueue: AsyncQueue<StreamLine>,
  sessionId: Deferred<string>,
  resultPromise: Deferred<QueryResult>,
  surfaceControlRequests: boolean,
  hostControls: ReturnType<typeof createHostControls>,
  hookCallbackIds: ReadonlySet<string>,
  backgroundTasks: ReturnType<typeof createBackgroundTaskTracker>,
  promptHosts: ReturnType<typeof createClaudePromptHosts>,
  readSessionCost: Awaited<ReturnType<typeof prepareClaudePrintClients>>['readSessionCost'],
): Promise<void> {
  const pendingCallbacks = new Set<string>()
  let reading = true
  function dispatchControl(line: ControlRequestLine): void {
    if (pendingCallbacks.has(line.request_id)) return
    pendingCallbacks.add(line.request_id)
    // A user decision can wait indefinitely. Keep reading control responses and cancellation
    // while it waits, and suppress its eventual response if the CLI withdrew it or exited.
    void router.handle(line).then(response => {
      if (reading && pendingCallbacks.delete(line.request_id)) stream.write(response)
    }).catch(error => {
      pendingCallbacks.delete(line.request_id)
      if (!reading) return
      hostControls.close(error)
      sessionId.reject(error)
      resultPromise.reject(error)
      eventQueue.fail(error)
    })
  }
  try {
    for await (const decoded of stream.lines) {
      if (!decoded.ok) {
        // Keep the conversation alive on a single malformed line — emit a
        // protocol error event that callers can observe if they want to.
        eventQueue.push({
          type: '__parse_error',
          raw: decoded.raw,
          error: decoded.error.message,
        } as StreamLine)
        continue
      }

      const raw = decoded.value as Record<string, unknown>
      if (raw.type === 'system' && raw.subtype === 'apack_print_session_cost') {
        const cost = readSessionCost(raw)
        if (cost) eventQueue.push(cost)
        continue
      }
      const line = decoded.value as KnownStreamLine
      backgroundTasks.observe(line)

      switch (line.type) {
        case 'control_request': {
          if (promptHosts.receive(line)) continue
          const req = (line as unknown as { request?: { subtype?: string }; request_id?: string })
          logger.debug('control_request received', {
            subtype: req.request?.subtype,
            request_id: req.request_id,
            surfaced: surfaceControlRequests,
          })
          if (surfaceControlRequests && req.request?.subtype !== 'initialize'
            && !(line.request.subtype === 'hook_callback' && hookCallbackIds.has(String(line.request.callback_id)))) {
            // Push to the event queue so the consumer handles it inline via
            // handle.respond(). The pump does NOT await a callback — the CLI
            // blocks on its own until it receives the control_response, so the
            // consumer's for-await naturally pauses on the next iteration.
            // `initialize` is always handled internally — it's a handshake,
            // not a user-facing permission prompt.
            break // fall through to eventQueue.push below
          }
          // The caller isn't surfacing control requests, so the router answers this one.
          dispatchControl(line)
          continue
        }

        case 'control_cancel_request':
          if (promptHosts.cancel(line.request_id)) continue
          pendingCallbacks.delete(line.request_id)
          if (surfaceControlRequests) break // surface to consumer
          continue

        case 'control_response':
          hostControls.receive(line)
          continue

        case 'keep_alive':
          // Swallowed — not interesting to the public event iterator.
          continue

        case 'system':
          // First `system/init` gives us the session id. Resolve once.
          if (line.subtype === 'init' && line.session_id && !sessionId.settled) {
            sessionId.resolve(line.session_id)
          }
          break

        case 'result':
          handleResult(line, resultPromise)
          break

        default:
          // user / assistant / stream_event / tool_progress / rate_limit_event
          // / tool_use_summary / unknown passthrough. Nothing special to do;
          // fall through to the queue push below.
          break
      }

      eventQueue.push(line)
    }

  } finally {
    promptHosts.close()
    reading = false
    pendingCallbacks.clear()
  }

  // Note: we intentionally do NOT reject the result promise here. The
  // `stream.done()` handler in `query()` is the single source of truth for
  // "stream ended" — it has access to exit code, signal, and stderr, so it
  // can produce a richer error than pump can from inside the read loop.
}

/**
 * Decide what happened when the child exits WITHOUT having emitted a
 * `{type:'result'}` line. Classifies the exit state and produces a typed
 * error suitable for rejecting `sessionId` / `resultPromise`.
 *
 * Exported for tests.
 */
export function finaliseNoResult(
  exitInfo: { exitCode: number; signal: NodeJS.Signals | null; stderr: string },
  args: readonly string[],
  abortSignal: AbortSignal | undefined,
): ClaudeCodeError {
  if (abortSignal?.aborted) {
    return new ClaudeAbortError(abortSignal.reason)
  }
  if (exitInfo.exitCode !== 0) {
    return new ClaudeExitError(exitInfo.exitCode, exitInfo.signal, exitInfo.stderr, args)
  }
  // Clean exit but no result line — legitimate CLI behaviour for some
  // control_request paths (e.g. `end_session`), but still an error from the
  // caller's perspective. Include stderr tail so future occurrences are
  // actually diagnosable.
  const tail = exitInfo.stderr ? exitInfo.stderr.trim().slice(-500) : ''
  return new ClaudeProtocolError(
    `child stream ended without a result line${tail ? `: ${tail}` : ''}`,
  )
}

/**
 * Known `result.subtype` values from the leaked Claude Code source —
 * `src/entrypoints/sdk/coreSchemas.ts`. Anything outside this set is a
 * protocol violation and the caller should know about it rather than
 * silently resolving with empty text.
 */
const KNOWN_RESULT_SUBTYPES = new Set<string>([
  'success',
  'error_during_execution',
  'error_max_turns',
  'error_max_budget_usd',
  'error_max_structured_output_retries',
])

function handleResult(raw: ResultLine, resultPromise: Deferred<QueryResult>): void {
  if (resultPromise.settled) return

  if (!KNOWN_RESULT_SUBTYPES.has(raw.subtype)) {
    resultPromise.reject(
      new ClaudeProtocolError(`unknown result subtype "${raw.subtype}"`),
    )
    return
  }

  if (raw.subtype === 'success' && raw.is_error !== true) {
    resultPromise.resolve(normaliseResult(raw))
    return
  }

  resultPromise.reject(
    new ClaudeResultError(raw.subtype, raw.errors?.length ? raw.errors : raw.result ? [raw.result] : [], raw.session_id),
  )
}

/**
 * Sum per-model costUSD from the CLI's modelUsage map.
 * Falls back to 0 when the field is absent or malformed.
 */
function sumModelUsageCost(modelUsage: Record<string, any> | undefined): number {
  if (!modelUsage || typeof modelUsage !== 'object') return 0
  let total = 0
  for (const entry of Object.values(modelUsage)) {
    if (entry && typeof entry.costUSD === 'number') total += entry.costUSD
  }
  return total
}

export function normaliseResult(raw: ResultLine): QueryResult {
  return {
    sessionId: raw.session_id ?? '',
    text: raw.result ?? '',
    durationMs: raw.duration_ms ?? 0,
    numTurns: raw.num_turns ?? 0,
    totalCostUsd: raw.total_cost_usd || sumModelUsageCost(raw.modelUsage as Record<string, any> | undefined),
    usage: raw.usage as Record<string, unknown> | undefined,
    structuredOutput: raw.structured_output,
    permissionDenials: (raw.permission_denials ?? []) as Array<Record<string, unknown>>,
    raw,
  }
}

// ─── Tiny async primitives ───────────────────────────────────────────────────

/** A promise with externally-callable resolve/reject + a `settled` flag. */
interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
  reject(reason: unknown): void
  readonly settled: boolean
}

function deferred<T>(): Deferred<T> {
  let resolveFn!: (v: T) => void
  let rejectFn!: (r: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolveFn = res; rejectFn = rej })
  const box = {
    promise,
    settled: false,
    resolve(value: T) {
      if (box.settled) return
      box.settled = true
      resolveFn(value)
    },
    reject(reason: unknown) {
      if (box.settled) return
      box.settled = true
      rejectFn(reason)
    },
  }
  return box
}

/**
 * Single-producer, single-consumer async queue usable as AsyncIterable.
 *
 * Backed by a ring of resolved values + a waiters queue. Producers call
 * `push` / `close` / `fail`. Consumers iterate once via `for await`.
 */
class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly values: T[] = []
  private readonly waiters: Array<(r: IteratorResult<T>) => void> = []
  private closed = false
  private failure: unknown = null

  push(value: T): void {
    if (this.closed) return
    const waiter = this.waiters.shift()
    if (waiter) waiter({ value, done: false })
    else this.values.push(value)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    while (this.waiters.length) {
      this.waiters.shift()!({ value: undefined as unknown as T, done: true })
    }
  }

  fail(err: unknown): void {
    if (!this.failure) this.failure = err
    this.close()
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.failure) return Promise.reject(this.failure)
        if (this.values.length) {
          return Promise.resolve({ value: this.values.shift()!, done: false })
        }
        if (this.closed) return Promise.resolve({ value: undefined as unknown as T, done: true })
        return new Promise<IteratorResult<T>>(resolve => this.waiters.push(resolve))
      },
      return: () => Promise.resolve({ value: undefined as unknown as T, done: true }),
    }
  }
}
