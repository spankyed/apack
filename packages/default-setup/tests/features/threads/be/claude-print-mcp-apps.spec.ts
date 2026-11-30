import type { ClaudeConversation } from '#features/code/be/services/claude-code/conversation.ts'
import { operateClaudeMcpApp, retireClaudeMcpApp } from '#features/threads/be/claude-print-mcp-apps.ts'

it('isolates the native view and retires a private call with the originating window', async () => {
  const uri = 'ui://release/review'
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
  } finally {
    retireClaudeMcpApp({ id: app.id })
  }
})
