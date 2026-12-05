import { createClaudeLifecycleTrace } from './lifecycle-trace.ts'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { ClaudeProtocolError } from './errors.ts'

/** Native catalog entries describe availability; custom model IDs may be absent. */
export const ClaudeModelInfoSchema = z.object({
  value: z.string(), displayName: z.string(), resolvedModel: z.string().optional(),
  description: z.string().optional(), supportsEffort: z.boolean().optional(),
  supportedEffortLevels: z.array(z.string()).optional(),
  supportsAdaptiveThinking: z.boolean().optional(), supportsFastMode: z.boolean().optional(),
  supportsAutoMode: z.boolean().optional(), supportsThinkingOff: z.boolean().optional(),
}).passthrough()
export const ClaudeModelCatalogSchema = z.object({ models: z.array(ClaudeModelInfoSchema) }).passthrough() satisfies z.ZodType<ClaudeModelCatalog>
export type ClaudeModelCatalog = {
  [x: string]: unknown
  models: {
    [x: string]: unknown
    value: string
    displayName: string
    resolvedModel?: string
    description?: string
    supportsEffort?: boolean
    supportedEffortLevels?: string[]
    supportsAdaptiveThinking?: boolean
    supportsFastMode?: boolean
    supportsAutoMode?: boolean
    supportsThinkingOff?: boolean
  }[]
}

/** Metadata returned by the initialize exchange in Claude Code 2.1.299–2.1.301. */
export const ClaudeInitializationSchema = z.object({
  commands: z.array(z.object({ name: z.string(), description: z.string().optional() }).passthrough()),
  agents: z.array(z.object({ name: z.string() }).passthrough()),
  models: z.array(ClaudeModelInfoSchema),
  claude_code_version: z.string().optional(),
  current_permission_mode: z.string().optional(),
  capabilities: z.array(z.string()).optional(),
}).passthrough() satisfies z.ZodType<ClaudeInitialization>
export type ClaudeInitialization = {
  [x: string]: unknown
  commands: {
    [x: string]: unknown
    name: string
    description?: string
  }[]
  agents: {
    [x: string]: unknown
    name: string
  }[]
  models: {
    [x: string]: unknown
    value: string
    displayName: string
    resolvedModel?: string
    description?: string
    supportsEffort?: boolean
    supportedEffortLevels?: string[]
    supportsAdaptiveThinking?: boolean
    supportsFastMode?: boolean
    supportsAutoMode?: boolean
    supportsThinkingOff?: boolean
  }[]
  claude_code_version?: string
  current_permission_mode?: string
  capabilities?: string[]
}

export const ClaudeContextUsageSchema = z.object({
  model: z.string(),
  totalTokens: z.number().nonnegative(),
  maxTokens: z.number().positive(),
  percentage: z.number().nonnegative(),
  memoryFiles: z.array(z.object({
    path: z.string(), type: z.string(), tokens: z.number().nonnegative(),
  }).passthrough()),
  skills: z.object({ skillFrontmatter: z.array(z.object({
    name: z.string(), source: z.string(), tokens: z.number().nonnegative(),
  }).passthrough()) }).passthrough().optional(),
  categories: z.array(z.object({
    name: z.string(),
    tokens: z.number().nonnegative(),
    kind: z.string().optional(),
  }).passthrough()),
}).passthrough() satisfies z.ZodType<ClaudeContextUsage>
export type ClaudeContextUsage = {
  [x: string]: unknown
  model: string
  totalTokens: number
  maxTokens: number
  percentage: number
  memoryFiles: {
    [x: string]: unknown
    path: string
    type: string
    tokens: number
  }[]
  categories: {
    [x: string]: unknown
    name: string
    tokens: number
    kind?: string
  }[]
  skills?: {
    [x: string]: unknown
    skillFrontmatter: {
      [x: string]: unknown
      name: string
      source: string
      tokens: number
    }[]
  }
}

/** The native host owns instruction visibility, memory sources, and effective toggle eligibility. */
export const ClaudeMemoryDialogSchema = z.object({
  files: z.array(z.object({ kind: z.string(), path: z.string(), label: z.string(), exists: z.boolean() })),
  folders: z.array(z.object({ path: z.string(), label: z.string() })),
  memories: z.array(z.object({ name: z.string(), path: z.string(), type: z.string().nullable() })).optional(),
  auto_memory: z.object({ enabled: z.boolean(), toggleable: z.boolean(), status: z.string() }),
  auto_dream: z.object({ shown: z.boolean(), enabled: z.boolean().optional(), toggleable: z.boolean().optional(), status: z.string(), detail: z.string() }),
}) satisfies z.ZodType<ClaudeMemoryDialog>
export type ClaudeMemoryDialog = {
  files: {
    kind: string
    path: string
    label: string
    exists: boolean
  }[]
  folders: {
    path: string
    label: string
  }[]
  auto_memory: {
    enabled: boolean
    toggleable: boolean
    status: string
  }
  auto_dream: {
    shown: boolean
    enabled?: boolean
    toggleable?: boolean
    status: string
    detail: string
  }
  memories?: {
    name: string
    path: string
    type: string | null
  }[]
}

/** Native acknowledgement distinguishes cancelled inputs from inputs still queued. */
export const ClaudeInterruptReceiptSchema = z.object({
  still_queued: z.array(z.string()),
  cancelled: z.array(z.string()).optional(),
}).passthrough() satisfies z.ZodType<ClaudeInterruptReceipt>
export type ClaudeInterruptReceipt = {
  [x: string]: unknown
  still_queued: string[]
  cancelled?: string[]
}

/** Live MCP server state; preserve future status/configuration fields. */
export const ClaudeMcpStatusSchema = z.object({
  mcpServers: z.array(z.object({
    name: z.string(), status: z.string(),
    serverInfo: z.object({ name: z.string(), version: z.string() }).passthrough().optional(),
    tools: z.array(z.object({ name: z.string() }).passthrough()).optional(),
  }).passthrough()),
}).passthrough() satisfies z.ZodType<ClaudeMcpStatus>
export type ClaudeMcpStatus = {
  [x: string]: unknown
  mcpServers: {
    [x: string]: unknown
    name: string
    status: string
    serverInfo?: {
      [x: string]: unknown
      name: string
      version: string
    }
    tools?: {
      [x: string]: unknown
      name: string
    }[]
  }[]
}

/** Native lookup does not create a plan; paths can be omitted by the native access mode. */
export const ClaudePlanSchema = z.discriminatedUnion('exists', [
  z.object({ exists: z.literal(false) }).passthrough(),
  z.object({ exists: z.literal(true), content: z.string(), path: z.string().optional() }).passthrough(),
]) satisfies z.ZodType<ClaudePlan>
export type ClaudePlan =
  | {
    [x: string]: unknown
    exists: false
  }
  | {
    [x: string]: unknown
    exists: true
    content: string
    path?: string
  }

interface PendingControl {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: ReturnType<typeof setTimeout>
  dispose?(): void
  trace: ReturnType<typeof createClaudeLifecycleTrace>
}

/** Host-to-CLI requests are independent of CLI-to-host tool permission requests. */
export function createHostControls(write: (value: unknown) => boolean, pid?: number) {
  const pending = new Map<string, PendingControl>()
  let closed: Error | undefined

  function finish(id: string, response: { value: unknown } | { error: Error }): void {
    const waiter = pending.get(id)
    if (!waiter) return
    pending.delete(id)
    waiter.trace('control_end', {outcome:'error' in response ? 'error' : 'ok'})
    waiter.trace('exit', {outcome:'error' in response ? 'error' : 'ok'})
    clearTimeout(waiter.timer)
    waiter.dispose?.()
    if ('error' in response) waiter.reject(response.error)
    else waiter.resolve(response.value)
  }

  return {
    request(request: Record<string, unknown> & { subtype: string }, timeoutMs = 10_000, signal?: AbortSignal): Promise<unknown> {
      if (signal?.aborted) return Promise.reject(signal.reason)
      if (closed) return Promise.reject(closed)
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
        return Promise.reject(new ClaudeProtocolError('control timeout must be a positive integer'))
      }
      if (pending.size >= 128) return Promise.reject(new ClaudeProtocolError('too many pending control requests'))
      const id = randomUUID()
      const trace = createClaudeLifecycleTrace('control', undefined, pid)
      trace('control_start')
      return new Promise((resolve, reject) => {
        const cancelNative = (error: Error) => {
          if (!pending.has(id)) return
          finish(id, { error })
          try { write({ type: 'control_cancel_request', request_id: id }) }
          catch { /* The native channel can already be closed during retirement. */ }
        }
        const timer = setTimeout(() => {
          trace('control_end', { outcome: 'timeout' })
          trace('exit', { outcome: 'timeout' })
          const error = new ClaudeProtocolError('control request ' + request.subtype + ' timed out after ' + timeoutMs + 'ms')
          if (signal) cancelNative(error)
          else finish(id, { error })
        }, timeoutMs)
        timer.unref()
        const cancel = () => cancelNative(signal?.reason instanceof Error
          ? signal.reason : new ClaudeProtocolError('control request cancelled'))
        pending.set(id, { resolve, reject, timer, trace,
          dispose: signal ? () => signal.removeEventListener('abort', cancel) : undefined })
        signal?.addEventListener('abort', cancel, { once: true })
        try {
          if (!write({ type: 'control_request', request_id: id, request })) {
            finish(id, { error: new ClaudeProtocolError(`could not send control request ${request.subtype}`) })
          }
        } catch (error) {
          finish(id, { error: error instanceof Error ? error : new Error(String(error)) })
        }
      })
    },

    receive(value: unknown): void {
      const parsed = z.object({ response: z.object({
        request_id: z.string(), subtype: z.enum(['success', 'error']),
        response: z.unknown().optional(), error: z.string().optional(),
      }) }).safeParse(value)
      if (!parsed.success) return
      const response = parsed.data.response
      finish(response.request_id, response.subtype === 'error'
        ? { error: new ClaudeProtocolError(response.error ?? 'control request rejected') }
        : { value: response.response })
    },

    close(error: Error = new ClaudeProtocolError('control channel closed')): void {
      closed ??= error
      for (const id of pending.keys()) finish(id, { error: closed })
    },
  }
}

/** Native rewind verdict; a successful control response may still reject the checkpoint. */
export const ClaudeFileRewindSchema = z.object({
  canRewind: z.boolean(), error: z.string().optional(), filesChanged: z.array(z.string()).optional(),
  insertions: z.number().optional(), deletions: z.number().optional(), skippedLinks: z.number().optional(),
}).passthrough() satisfies z.ZodType<ClaudeFileRewind>
export type ClaudeFileRewind = {
  [x: string]: unknown
  canRewind: boolean
  error?: string
  filesChanged?: string[]
  insertions?: number
  deletions?: number
  skippedLinks?: number
}

/** Native merged settings and source attribution; backend-only, never log or publish the values. */
export const ClaudeSettingsSchema = z.object({
  effective: z.record(z.string(), z.unknown()),
  sources: z.array(z.object({ source: z.string(), settings: z.record(z.string(), z.unknown()) }).passthrough()),
  applied: z.record(z.string(), z.unknown()).optional(),
}).passthrough() satisfies z.ZodType<ClaudeSettings>
export type ClaudeSettings = {
  [x: string]: unknown
  effective: Record<string, unknown>
  sources: {
    [x: string]: unknown
    source: string
    settings: Record<string, unknown>
  }[]
  applied?: Record<string, unknown>
}
