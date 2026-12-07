import type { ClaudeConversation } from '#features/code/be/services/claude-code/conversation.ts'
import { operateClaudeMcpApp, retireClaudeMcpApp, watchClaudeMcpApp } from '#features/threads/be/claude-print-mcp-apps.ts'

it('isolates guests and cancels private calls when the window or connection retires', async () => {
  const uri = 'ui://release/review'
  let connection = new AbortController()
  const owner = {
    sessionId: 'session',
    handle: {
      getMcpStatus: vi.fn(async () => ({ mcpServers: [{
        name: 'release', status: 'connected', tools: [
          { name: 'review', _meta: { ui: { resourceUri: uri } } },
          { name: 'respond', _meta: { ui: { visibility: ['app'] } } },
          { name: 'hidden', _meta: { ui: { visibility: ['model'] } } },
        ],
      }] })),
      mcpAppConnectionSignal: () => connection.signal,
      readMcpAppResource: vi.fn(async () => ({ contents: [{ uri, mimeType: 'text/html;profile=mcp-app',
        text: '<script>window.privateGuest = true</script>' }] })),
      callMcpAppTool: vi.fn((_tool: string, _args: unknown, signal: AbortSignal) =>
        new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))),
    },
  }
  const context = owner as unknown as ClaudeConversation
  const scope = { threadId: 'thread', panelId: 'panel' }
  const check = vi.fn()
  const opened = await operateClaudeMcpApp({ ...scope, kind: 'openApp', serverName: 'release', toolName: 'review' },
    context, 'window-a', check)
  const app = opened.app!
  try {
    const proxy = await fetch(app.url)
    expect(proxy.headers.get('content-security-policy')).toContain("frame-src 'none'")
    expect(await proxy.text()).not.toContain('<script>window.privateGuest')
    const action = { ...scope, kind: 'callAppTool' as const, appId: app.id, toolName: 'respond', arguments: { ready: true } }
    await expect(operateClaudeMcpApp(action, context, 'window-b', check)).rejects.toThrow('changed')
    await expect(operateClaudeMcpApp({ ...action, toolName: 'hidden' }, context, 'window-a', check)).rejects.toThrow('unavailable')
    expect(owner.handle.callMcpAppTool).not.toHaveBeenCalled()
    expect(owner.handle.readMcpAppResource).toHaveBeenCalledExactlyOnceWith('release', uri, expect.any(AbortSignal))

    const working = operateClaudeMcpApp(action, context, 'window-a', check)
    const rejected = expect(working).rejects.toThrow('closed')
    await vi.waitFor(() => expect(owner.handle.callMcpAppTool).toHaveBeenCalledExactlyOnceWith(
      'mcp__release__respond', { ready: true }, expect.any(AbortSignal)))
    retireClaudeMcpApp({ client: 'window-a' })
    await rejected
    await expect(fetch(app.url)).rejects.toThrow()

    const open = () => operateClaudeMcpApp({ ...scope, kind: 'openApp', serverName: 'release', toolName: 'review' },
      context, 'window-a', check)
    const replaced = (await open()).app!
    const watch = { ...scope, kind: 'watchApp' as const, appId: replaced.id }
    await expect(watchClaudeMcpApp(watch, 'window-b')).resolves.toMatchObject({ appRetirement: 'The MCP App closed' })
    const watching = watchClaudeMcpApp(watch, 'window-a')
    const pending = operateClaudeMcpApp({ ...action, appId: replaced.id }, context, 'window-a', check)
    const cancelled = expect(pending).rejects.toThrow('connection changed')
    await vi.waitFor(() => expect(owner.handle.callMcpAppTool).toHaveBeenCalledTimes(2))
    connection.abort(new Error('The MCP server connection changed'))
    await cancelled
    await expect(watching).resolves.toMatchObject({ appRetirement: 'The MCP server connection changed' })
    await expect(fetch(replaced.url)).rejects.toThrow()

    connection = new AbortController()
    const next = (await open()).app!
    try {
      expect(next.id).not.toBe(replaced.id)
      expect((await fetch(next.url)).ok).toBe(true)
    } finally { retireClaudeMcpApp({ id: next.id }) }
  } finally {
    retireClaudeMcpApp({ client: 'window-a' })
  }
})

it('retires a guest that is still discovering tools when its window closes', async () => {
  const uri = 'ui://release/review'
  const connection = new AbortController()
  const discovered = Promise.withResolvers<{
    mcpServers: Array<{ name: string; status: string; tools: Array<{ name: string; _meta: { ui: { resourceUri: string } } }> }>
  }>()
  const owner = {
    sessionId: 'session',
    handle: {
      getMcpStatus: vi.fn(() => discovered.promise),
      mcpAppConnectionSignal: () => connection.signal,
      readMcpAppResource: vi.fn(async () => ({
        contents: [{ uri, mimeType: 'text/html;profile=mcp-app', text: '<p>Release review</p>' }],
      })),
    },
  } as unknown as ClaudeConversation
  const open = { threadId: 'thread', panelId: 'panel', kind: 'openApp' as const, serverName: 'release', toolName: 'review' }

  try {
    const opening = operateClaudeMcpApp(open, owner, 'closed-window', vi.fn())
    await vi.waitFor(() => expect(owner.handle.getMcpStatus).toHaveBeenCalledOnce())
    retireClaudeMcpApp({ client: 'closed-window' })
    discovered.resolve({ mcpServers: [{
      name: 'release', status: 'connected', tools: [{ name: 'review', _meta: { ui: { resourceUri: uri } } }],
    }] })

    await expect(opening).rejects.toThrow('The MCP App closed')
    expect(owner.handle.readMcpAppResource).not.toHaveBeenCalled()
  } finally {
    retireClaudeMcpApp({ client: 'closed-window' })
  }
})
