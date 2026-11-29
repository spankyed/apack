import { createApp, h, nextTick } from 'vue'
import ClaudePrintMcp from '#features/threads/fe/chat/ClaudePrintMcp.vue'
import type { ClaudePrintMcpRequest } from '#features/code/common/print-mcp-authentication.ts'

const ask = vi.hoisted(() => vi.fn())
vi.mock('#generated/events.ts', () => ({ ask }))

it('keeps sign-in in the panel, opens the browser on request and retires the same panel on unmount', async () => {
  const authUrl = 'https://example.test/authorize?state=original'
  const callbackUrl = 'http://localhost:4321/callback?state=original&code=owned'
  const openExternal = vi.fn(async () => {})
  vi.stubGlobal('electronAPI', { shell: { openExternal } })
  const prototype = HTMLDialogElement.prototype
  const originalShow = Object.getOwnPropertyDescriptor(prototype, 'showModal')
  const originalClose = Object.getOwnPropertyDescriptor(prototype, 'close')
  prototype.showModal = function () { this.open = true }
  prototype.close = function () { this.open = false }

  ask.mockImplementation(async (_system, request: ClaudePrintMcpRequest) => {
    const servers = [{ name: 'Workbench', status: request.kind === 'complete' ? 'connected' : 'needs-auth' }]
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

    const field = root.querySelector('input[type="url"]') as HTMLInputElement
    field.value = callbackUrl
    field.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    button('Finish sign-in')!.click()
    await vi.waitFor(() => expect(root.textContent).toContain('connected'))
    expect(root.querySelector('input[type="url"]')).toBeNull()
    expect(root.textContent).not.toContain(callbackUrl)
    const complete = ask.mock.calls.find(([, request]) => request.kind === 'complete')?.[1]
    expect(complete).toMatchObject({ type: 'CLAUDE_PRINT_MCP', threadId: 'thread', attemptId: 'attempt', callbackUrl })
  } finally {
    app.unmount()
    root.remove()
    vi.unstubAllGlobals()
    if (originalShow) Object.defineProperty(prototype, 'showModal', originalShow)
    else Reflect.deleteProperty(prototype, 'showModal')
    if (originalClose) Object.defineProperty(prototype, 'close', originalClose)
    else Reflect.deleteProperty(prototype, 'close')
  }
  const requests = ask.mock.calls.map(([, request]) => request)
  expect(requests.map(request => request.kind)).toEqual(['status', 'begin', 'complete', 'close'])
  expect(new Set(requests.map(request => request.panelId)).size).toBe(1)
})
