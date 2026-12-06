import { serveMcpAppView } from './mcp-app-view.ts'
import { addAbortListener, once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { ClaudeConversation } from '#features/code/be/services/claude-code/conversation.ts'
import type { ClaudeMcpAppConnection } from '#features/code/be/services/claude-code/mcp-app-connection.ts'
import type { ClaudeMcpStatus } from '#features/code/be/services/claude-code/host-controls.ts'
import type { ClaudePrintMcpReply, ClaudePrintMcpRequest, ClaudeTranscriptMcpApp } from '#features/code/common/print-mcp-authentication.ts'

const resourceUri = z.string().startsWith('ui://').max(4096)
const metaSchema = z.object({
  ui: z.object({
    resourceUri: resourceUri.optional(),
    visibility: z.array(z.enum(['model', 'app'])).max(2).optional(),
  }).optional(),
  'ui/resourceUri': resourceUri.optional(),
})
const resourceSchema = z.object({ contents: z.array(z.object({
  uri: resourceUri,
  mimeType: z.string().max(128).optional(),
  text: z.string().max(8_388_608).optional(),
  blob: z.string().max(8_388_608).optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
})).max(16) })
const toolResult = z.object({
  content: z.array(z.unknown()).max(128).optional(),
  structuredContent: z.unknown().optional(),
  isError: z.boolean().optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
})

function uiMetadata(tool: { [key: string]: unknown; name: string }) {
  const parsed = metaSchema.safeParse(tool._meta)
  if (!parsed.success || parsed.data.ui?.visibility?.includes('app') === false) return
  return {
    uri: parsed.data.ui?.resourceUri ?? parsed.data['ui/resourceUri'],
    description: typeof tool.description === 'string' ? tool.description.slice(0, 1024) : undefined,
  }
}

export function projectClaudeMcpServers(result: ClaudeMcpStatus, showApps = false): ClaudePrintMcpReply['servers'] {
  return result.mcpServers.map(({ name, status, tools }) => {
    const apps = showApps && status === 'connected' ? tools?.flatMap(tool => {
      const meta = uiMetadata(tool)
      return meta?.uri ? [{ name: tool.name, description: meta.description }] : []
    }) : undefined
    return { name, status, ...(apps?.length ? { apps } : {}) }
  })
}

export interface ClaudeMcpAppOwner {
  identity: object
  sessionId: string
  getStatus(): Promise<ClaudeMcpStatus>
  connect(serverName: string, signal: AbortSignal, source?: ClaudeTranscriptMcpApp): Promise<ClaudeMcpAppConnection>
}

type AppRequest = Extract<ClaudePrintMcpRequest, { kind: 'openApp' | 'callAppTool' | 'readAppResource' }>
interface OpeningMcpApp {
  id: string
  threadId: string
  client: string
  panelId: string
  lifetime: AbortController
}

interface PrintMcpApp extends OpeningMcpApp {
  owner: object
  sessionId: string
  serverName: string
  toolName: string
  uri: string
  connection: ClaudeMcpAppConnection
  watching?: boolean
  busy?: boolean
}
const apps = new Map<string, OpeningMcpApp | PrintMcpApp>()

export function retireClaudeMcpApp(scope: Partial<Pick<OpeningMcpApp, 'threadId' | 'client' | 'panelId' | 'id'>>, reason = new Error('The MCP App closed')) {
  const matches = (app: OpeningMcpApp) => Object.entries(scope).every(([key, value]) => app[key as keyof typeof scope] === value)
  for (const [id, app] of apps) {
    if (!matches(app)) continue
    apps.delete(id)
    app.lifetime.abort(reason)
  }
}

export async function watchClaudeMcpApp(request: Extract<ClaudePrintMcpRequest, { kind: 'watchApp' }>,
  client: string, signal?: AbortSignal): Promise<ClaudePrintMcpReply> {
  const app = apps.get(request.appId)
  if (!app || !('connection' in app) || app.threadId !== request.threadId || app.client !== client || app.panelId !== request.panelId)
    return { servers: [], appRetirement: 'The MCP App closed' }
  if (app.watching) throw new Error('The MCP App is already being watched')
  app.watching = true
  try {
    await once(app.lifetime.signal, 'abort', { signal })
    const reason = app.lifetime.signal.reason
    return { servers: [], appRetirement: reason instanceof Error ? reason.message : 'The MCP App closed' }
  } finally { app.watching = false }
}

function toolFrom(result: ClaudeMcpStatus, serverName: string, toolName: string) {
  const servers = result.mcpServers.filter(server => server.name === serverName && server.status === 'connected')
  if (servers.length !== 1) return
  const tools = servers[0]?.tools?.filter(tool => tool.name === toolName)
  if (tools?.length !== 1 || !tools[0]) return
  return uiMetadata(tools[0])
}

export async function operateClaudeMcpApp(request: AppRequest, owner: ClaudeMcpAppOwner | ClaudeConversation, client: string,
  ensureOwner: () => void, signal?: AbortSignal): Promise<ClaudePrintMcpReply> {
  const access: ClaudeMcpAppOwner = 'handle' in owner ? {
    identity: owner,
    sessionId: owner.sessionId!,
    getStatus: () => owner.handle.getMcpStatus(),
    async connect(serverName, signal, source) {
      if (source) {
        if (source.serverName !== serverName) throw new Error('The MCP App server changed')
        return owner.handle.openTranscriptMcpAppConnection(source, owner.sessionId!, signal)
      }
      return {
        signal: owner.handle.mcpAppConnectionSignal(serverName),
        read: (uri, signal) => owner.handle.readMcpAppResource(serverName, uri, signal),
        call: (tool, args, signal) => owner.handle.callMcpAppTool(tool, args, signal),
      }
    },
  } : owner
  const { threadId, panelId } = request
  const scope = { threadId, client, panelId }
  if (request.kind === 'openApp') {
    if (request.source && request.source.toolName !== request.toolName) throw new Error('The MCP App tool changed')
    signal?.throwIfAborted()
    retireClaudeMcpApp(scope)
    const lifetime = new AbortController()
    const id = randomUUID()
    const opening: OpeningMcpApp = { ...scope, id, lifetime }
    apps.set(id, opening)
    lifetime.signal.addEventListener('abort', () => apps.delete(id), { once: true })
    const appSignal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
    // Claim first so discovery can only admit the same connection it describes.
    try {
      const connection = await access.connect(request.serverName, appSignal, request.source)
      appSignal.throwIfAborted()
      connection.signal.throwIfAborted()
      const binding = addAbortListener(connection.signal, () => retireClaudeMcpApp({ id }, connection.signal.reason))
      lifetime.signal.addEventListener('abort', () => binding[Symbol.dispose](), { once: true })
      const status = await access.getStatus()
      ensureOwner()
      appSignal.throwIfAborted()
      const uri = toolFrom(status, request.serverName, request.toolName)?.uri
      if (!uri || request.source && (!connection.initial || connection.resourceUri !== uri)) throw new Error('The MCP App is unavailable on this connection')
      const app: PrintMcpApp = {
        ...opening, owner: access.identity, sessionId: access.sessionId, serverName: request.serverName,
        toolName: request.toolName, uri, connection,
      }
      apps.set(id, app)
      const result = resourceSchema.parse(await connection.read(app.uri, appSignal))
      ensureOwner()
      appSignal.throwIfAborted()
      const resource = result.contents.find(item => item.uri === app.uri && item.mimeType === 'text/html;profile=mcp-app')
      const html = resource?.text ?? (resource?.blob ? Buffer.from(resource.blob, 'base64').toString('utf8') : undefined)
      if (!html) throw new Error('Claude returned no HTML view for this MCP App')
      const url = await serveMcpAppView(app.id, html, app.lifetime.signal)
      ensureOwner()
      appSignal.throwIfAborted()
      return { servers: [], app: { id: app.id, name: app.toolName, url, ...(connection.initial ? { initial: connection.initial } : {}) } }
    } catch (error) {
      lifetime.abort()
      throw error
    }
  }

  const app = apps.get(request.appId)
  if (!app || !('connection' in app) || app.owner !== access.identity || app.sessionId !== access.sessionId ||
      app.threadId !== threadId || app.client !== client || app.panelId !== panelId)
    throw new Error('The MCP App connection changed')
  const status = await access.getStatus()
  ensureOwner()
  app.lifetime.signal.throwIfAborted()
  if (toolFrom(status, app.serverName, app.toolName)?.uri !== app.uri) {
    const reason = new Error('The MCP server connection changed')
    retireClaudeMcpApp({ id: app.id }, reason)
    throw reason
  }
  if (app.busy) throw new Error('An MCP App request is still running')
  app.busy = true
  const appSignal = signal ? AbortSignal.any([signal, app.lifetime.signal]) : app.lifetime.signal
  try {
    let appResult: unknown
    if (request.kind === 'readAppResource') {
      const uri = resourceUri.parse(request.uri)
      appResult = resourceSchema.parse(await app.connection.read(uri, appSignal))
    } else {
      if (!/^[a-zA-Z0-9_-]+$/.test(request.toolName) || !toolFrom(status, app.serverName, request.toolName))
        throw new Error('This tool is unavailable to the MCP App')
      const args = z.record(z.string(), z.unknown()).parse(request.arguments)
      if (JSON.stringify(args).length > 262_144) throw new Error('MCP App arguments are too large')
      const normalized = (name: string) => name.replace(/[^a-zA-Z0-9_-]/g, '_')
      const server = normalized(app.serverName)
      if (status.mcpServers.filter(candidate => normalized(candidate.name) === server).length !== 1)
        throw new Error('The native MCP server name is ambiguous')
      appResult = toolResult.parse(await app.connection.call('mcp__' + server + '__' + request.toolName, args, appSignal))
    }
    ensureOwner()
    appSignal.throwIfAborted()
    return { servers: [], appResult }
  } finally {
    app.busy = false
  }
}
