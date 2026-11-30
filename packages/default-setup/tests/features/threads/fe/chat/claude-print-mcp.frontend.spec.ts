import { createApp, h, nextTick } from 'vue'
import ClaudePrintMcp from '#features/threads/fe/chat/ClaudePrintMcp.vue'
import type { ClaudePrintMcpRequest } from '#features/code/common/print-mcp-authentication.ts'

const ask = vi.hoisted(() => vi.fn())
vi.mock('#generated/events.ts', () => ({ ask }))

it.each(['pasted redirect', 'browser return'] as const)('finishes sign-in by %s and retires the panel on unmount', async method => {
  ask.mockClear()
  let browserConnected = false
  const authUrl = 'https://example.test/authorize?state=original'
  const callbackUrl = 'http://localhost:4321/callback?state=original&code=owned'
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const openExternal = vi.fn(async () => {})
  vi.stubGlobal('electronAPI', { shell: { openExternal } })
  const prototype = HTMLDialogElement.prototype
  const originalShow = Object.getOwnPropertyDescriptor(prototype, 'showModal')
  const originalClose = Object.getOwnPropertyDescriptor(prototype, 'close')
  prototype.showModal = function () { this.open = true }
  prototype.close = function () { this.open = false }

  ask.mockImplementation(async (_system, request: ClaudePrintMcpRequest) => {
    const connected = request.kind === 'complete' || browserConnected
    const servers = [{ name: 'Workbench', status: connected ? 'connected' : 'needs-auth' }]
    return { ok: true, value: {
      servers,
      ...(request.kind === 'begin' ? { authentication: {
        attemptId: 'attempt', serverName: 'Workbench', authUrl, callbackExpected: true,
      }} : {}),
    }}
  })
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({ render: () => h(ClaudePrintMcp, { threadId: 'thread' }) })
  const button = (text: string) => Array.from(root.querySelectorAll('button')).find(node => node.textContent?.trim() === text)
  app.mount(root)
  try {
    await vi.waitFor(() => expect(button('Sign in')).toBeDefined())
    button('Sign in')!.click()
    await vi.waitFor(() => expect(button('Open sign-in page')).toBeDefined())
    expect(openExternal).not.toHaveBeenCalled()
    button('Open sign-in page')!.click()
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(authUrl)

    if (method === 'browser return') {
      browserConnected = true
      await vi.advanceTimersByTimeAsync(1000)
    } else {
      const field = root.querySelector('input[type="url"]') as HTMLInputElement
      field.value = callbackUrl
      field.dispatchEvent(new Event('input', { bubbles: true }))
      await nextTick()
      button('Finish sign-in')!.click()
    }
    await vi.waitFor(() => expect(root.textContent).toContain('connected'))
    expect(root.querySelector('input[type="url"]')).toBeNull()
    expect(root.textContent).not.toContain(callbackUrl)
    const complete = ask.mock.calls.find(([, request]) => request.kind === 'complete')?.[1]
    if (method === 'pasted redirect') {
      expect(complete).toMatchObject({ type: 'CLAUDE_PRINT_MCP', threadId: 'thread', attemptId: 'attempt', callbackUrl })
    } else {
      expect(complete).toBeUndefined()
    }
  } finally {
    app.unmount()
    vi.useRealTimers()
    root.remove()
    vi.unstubAllGlobals()
    if (originalShow) Object.defineProperty(prototype, 'showModal', originalShow)
    else Reflect.deleteProperty(prototype, 'showModal')
    if (originalClose) Object.defineProperty(prototype, 'close', originalClose)
    else Reflect.deleteProperty(prototype, 'close')
  }
  const requests = ask.mock.calls.map(([, request]) => request)
  expect(requests.map(request => request.kind)).toEqual(['status', 'begin', method === 'pasted redirect' ? 'complete' : 'status', 'close'])
  expect(new Set(requests.map(request => request.panelId)).size).toBe(1)
})
