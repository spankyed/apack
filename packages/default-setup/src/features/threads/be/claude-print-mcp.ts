import { operateClaudeMcpApp, projectClaudeMcpServers, retireClaudeMcpApp, watchClaudeMcpApp } from './claude-print-mcp-apps.ts'
import { randomUUID } from 'node:crypto'
import { services } from '#generated/services.ts'
import type { ClaudeConversation } from '#features/code/be/services/claude-code/conversation.ts'
import type {
  ClaudePrintMcpAuthentication,
  ClaudePrintMcpReply,
  ClaudePrintMcpRequest,
} from '#features/code/common/print-mcp-authentication.ts'

interface ClaudePrintMcpAttempt {
  client: string
  threadId: string
  panelId: string
  sessionId: string
  owner: ClaudeConversation
  id: string
  serverName: string
  authentication?: ClaudePrintMcpAuthentication
  callback?: { redirect: URL; state: string }
  opening: boolean
  completing?: boolean
  cancelling?: boolean
  closed?: boolean
}

const attempts = new Map<string, ClaudePrintMcpAttempt>()

function printOwner(threadId: string): ClaudeConversation | undefined {
  if (services.cli.claudeCode.getNativeTerminal(threadId)) return
  const owner = services.cli.claudeCode.getConversation(threadId)?.owner
  return owner?.sessionId && !owner.closing ? owner : undefined
}

function current(attempt: ClaudePrintMcpAttempt): boolean {
  return printOwner(attempt.threadId) === attempt.owner && attempt.owner.sessionId === attempt.sessionId
}

function readWebUrl(value: string): URL {
  if (typeof value !== 'string' || value.length > 16_384) throw new Error('Invalid Claude sign-in URL')
  let url: URL
  try { url = new URL(value) } catch { throw new Error('Invalid Claude sign-in URL') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid Claude sign-in URL')
  return url
}

function forget(attempt: ClaudePrintMcpAttempt) {
  if (attempts.get(attempt.threadId) === attempt) attempts.delete(attempt.threadId)
}

async function close(attempt: ClaudePrintMcpAttempt) {
  attempt.closed = true
  if (attempt.opening || attempt.completing || attempt.cancelling) return
  attempt.cancelling = true
  try {
    if (!attempt.callback || !current(attempt)) return
    const url = new URL(attempt.callback.redirect)
    url.searchParams.set('state', attempt.callback.state)
    url.searchParams.set('error', 'access_denied')
    try { await attempt.owner.handle.submitMcpOAuthCallback(attempt.serverName, url.href) }
    catch (error) {
      // Claude resolves its native flow on the OAuth denial and returns the original refusal.
      if (!(error instanceof Error) || !/^(?:OAuth error: access_denied\b|No active OAuth flow\b)/.test(error.message)) {
        throw new Error('Claude could not close this sign-in. Check the connection before trying again.')
      }
    }
  } finally { forget(attempt) }
}

async function serverStatus(owner: ClaudeConversation, result?: Awaited<ReturnType<ClaudeConversation['handle']['getMcpStatus']>>): Promise<ClaudePrintMcpReply['servers']> {
  const status = result ?? await owner.handle.getMcpStatus()
  const initialization = await owner.handle.initialized
  return projectClaudeMcpServers(status, owner.handle.mcpApps && initialization?.capabilities?.includes('mcp_call_result_not_for_model_v1'))
}

export function retireClaudePrintMcpWindow(client: string): void {
  retireClaudeMcpApp({ client })
  for (const attempt of attempts.values()) {
    if (attempt.client === client) void close(attempt).catch(() => {})
  }
}

export function retireClaudePrintMcpThread(threadId: string): void {
  retireClaudeMcpApp({ threadId })
  const attempt = attempts.get(threadId)
  if (attempt) void close(attempt).catch(() => {})
}

export async function operateClaudePrintMcp(
  request: ClaudePrintMcpRequest,
  client: string | undefined,
  signal?: AbortSignal,
): Promise<ClaudePrintMcpReply> {
  if (!client) throw new Error('Claude MCP sign-in requires a requesting window')
  signal?.throwIfAborted()
  const { threadId, panelId } = request
  let attempt = attempts.get(threadId)
  if (attempt && !current(attempt)) {
    forget(attempt)
    attempt = undefined
  }
  if (request.kind === 'closeApp' || request.kind === 'close') {
    const scope = { client, threadId, panelId }
    if (request.kind === 'closeApp') {
      retireClaudeMcpApp({ ...scope, id: request.appId })
      return { servers: [] }
    }
    retireClaudeMcpApp(scope)
    if (attempt?.client === client && attempt.panelId === request.panelId) await close(attempt)
    return { servers: [] }
  }

  if (request.kind === 'watchApp') return watchClaudeMcpApp(request, client, signal)

  if (request.terminal) {
    const owner = services.cli.claudeCode.getNativeTerminal(threadId)
    if (!owner?.openMcpAppConnection || !owner.getMcpAppStatus || owner.state.view?.kind !== 'main')
      throw new Error('Return to the native main conversation to open MCP Apps')
    const { sessionId } = owner.state
    const ensureOwner = () => {
      signal?.throwIfAborted()
      if (services.cli.claudeCode.getNativeTerminal(threadId) !== owner ||
          owner.state.sessionId !== sessionId || owner.state.view?.kind !== 'main')
        throw new Error('The native MCP App conversation changed')
    }
    if (request.kind === 'openApp' || request.kind === 'callAppTool' || request.kind === 'readAppResource')
      return operateClaudeMcpApp(request, {
        identity: owner, sessionId,
        getStatus: owner.getMcpAppStatus.bind(owner),
        connect: owner.openMcpAppConnection.bind(owner),
      }, client, ensureOwner, signal)
    if (request.kind === 'reconnect') await owner.controlMcpServer(request.serverName, 'reconnect')
    else if (request.kind !== 'status') throw new Error('Open the native MCP manager to sign in')
    ensureOwner()
    const status = await owner.getMcpAppStatus()
    ensureOwner()
    return { servers: projectClaudeMcpServers(status, true).filter(server => server.apps?.length) }
  }

  const owner = printOwner(threadId)
  const sessionId = owner?.sessionId
  if (!owner || !sessionId) {
    if (request.kind === 'status') return { servers: [], ownerUnavailable: true }
    throw new Error('Start a Claude Code conversation to see its MCP connections')
  }
  const ensureOwner = () => {
    signal?.throwIfAborted()
    if (printOwner(threadId) !== owner || owner.sessionId !== sessionId) throw new Error('The Claude conversation changed')
  }
  if (request.kind === 'openApp' || request.kind === 'callAppTool' || request.kind === 'readAppResource')
    return operateClaudeMcpApp(request, owner, client, ensureOwner, signal)
  if (request.kind === 'reconnect') {
    const result = await owner.handle.controlMcpServer(request.serverName, 'reconnect')
    ensureOwner()
    const servers = await serverStatus(owner, result)
    ensureOwner()
    return { servers }
  }
  if (request.kind === 'status') {
    const servers = await serverStatus(owner)
    ensureOwner()
    if (attempt && (attempt.closed || attempts.get(threadId) !== attempt)) attempt = undefined
    if (attempt && servers.some(server => server.name === attempt?.serverName && server.status === 'connected')) {
      forget(attempt)
      attempt = undefined
    }
    return { servers, authentication: attempt?.client === client && attempt.panelId === panelId ? attempt.authentication : undefined }
  }
  if (request.kind === 'begin') {
    if (attempt) throw new Error('A Claude MCP sign-in is already open for this conversation')
    const started: ClaudePrintMcpAttempt = { client, threadId, panelId, sessionId, owner, id: randomUUID(), serverName: request.serverName, opening: true }
    attempts.set(threadId, started)
    try {
      const servers = await serverStatus(owner)
      ensureOwner()
      if (!servers.some(server => server.name === request.serverName && server.status === 'needs-auth')) {
        throw new Error('This Claude MCP server is no longer waiting for sign-in')
      }
      if (started.closed) throw new Error('This Claude MCP sign-in has closed')
      let result: Awaited<ReturnType<typeof owner.handle.beginMcpAuthentication>>
      try { result = await owner.handle.beginMcpAuthentication(request.serverName) }
      catch { throw new Error('Claude could not start sign-in for this MCP server') }
      started.opening = false
      if (!result.requiresUserAction) {
        forget(started)
        const servers = await serverStatus(owner)
        ensureOwner()
        return { servers }
      }
      const auth = readWebUrl(result.authUrl ?? '')
      if (result.callbackExpected) {
        const state = result.state
        if (!state || state !== auth.searchParams.get('state')) throw new Error('Claude returned an incomplete sign-in request')
        started.callback = { redirect: readWebUrl(auth.searchParams.get('redirect_uri') ?? ''), state }
      }
      ensureOwner()
      if (started.closed) throw new Error('This Claude MCP sign-in has closed')
      started.authentication = { attemptId: started.id, serverName: started.serverName, authUrl: auth.href, callbackExpected: result.callbackExpected }
      return { servers, authentication: started.authentication }
    } catch (error) {
      started.opening = false
      await close(started).catch(() => {})
      throw error
    }
  }

  if (request.kind !== 'complete' || !attempt || attempt.client !== client || attempt.panelId !== panelId || attempt.id !== request.attemptId
      || attempt.closed || attempt.completing || !attempt.callback) throw new Error('This Claude MCP sign-in has expired')
  const url = readWebUrl(request.callbackUrl)
  if (url.origin !== attempt.callback.redirect.origin || url.pathname !== attempt.callback.redirect.pathname
      || url.searchParams.get('state') !== attempt.callback.state
      || (!url.searchParams.has('code') && !url.searchParams.has('error'))) {
    throw new Error('Paste the full redirect URL from this sign-in attempt')
  }
  attempt.completing = true
  try {
    await owner.handle.submitMcpOAuthCallback(attempt.serverName, url.href)
    ensureOwner()
    if (attempt.closed) throw new Error('This Claude MCP sign-in has closed')
    // Manual callback acknowledgement commits credentials. Claude requires explicit reconnection.
    const result = await owner.handle.controlMcpServer(attempt.serverName, 'reconnect')
    ensureOwner()
    const initialization = await owner.handle.initialized
    ensureOwner()
    return { servers: projectClaudeMcpServers(result, owner.handle.mcpApps && initialization?.capabilities?.includes('mcp_call_result_not_for_model_v1')) }
  } catch {
    ensureOwner()
    const servers = await serverStatus(owner)
    ensureOwner()
    if (servers.some(server => server.name === attempt?.serverName && server.status === 'connected')) return { servers }
    throw new Error('Claude could not finish this sign-in. Start a new attempt to try again.')
  } finally { forget(attempt) }
}
