import { createApp, h, nextTick } from 'vue'
import ClaudePrintMcp from '#features/threads/fe/chat/ClaudePrintMcp.vue'
import type { ClaudePrintMcpRequest } from '#features/code/common/print-mcp-authentication.ts'

const ask = vi.hoisted(() => vi.fn())
vi.mock('#generated/events.ts', () => ({ ask }))

it.each(['pasted redirect', 'browser return', 'retired browser attempt', 'lost Claude owner'] as const)('handles %s and retires the panel on unmount', async method => {
  ask.mockClear()
  let browserConnected = false
  let checkingUnavailable = false
  let activeAttempt = ''
  let ownerUnavailable = false
  const retiresAttempt = method === 'retired browser attempt' || method === 'lost Claude owner'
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
    if (request.kind === 'status' && checkingUnavailable) {
      return { ok: false, failure: { message: 'Claude temporarily unavailable' } }
    }
    if (request.kind === 'status' && ownerUnavailable) {
      return { ok: true, value: { servers: [], ownerUnavailable: true } }
    }
    if (request.kind === 'begin') activeAttempt = activeAttempt === 'retired' ? 'fresh-attempt' : 'attempt'
    const connected = request.kind === 'complete' || browserConnected
    const servers = [{ name: 'Workbench', status: connected ? 'connected' : 'needs-auth' }]
    const authentication = connected || !['status', 'begin'].includes(request.kind) || !activeAttempt || activeAttempt === 'retired'
      ? undefined
      : { attemptId: activeAttempt, serverName: 'Workbench', authUrl, callbackExpected: true }
    return { ok: true, value: { servers, authentication } }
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

    if (retiresAttempt) {
      const field = root.querySelector('input[type="url"]') as HTMLInputElement
      field.value = callbackUrl
      field.dispatchEvent(new Event('input', { bubbles: true }))
      await vi.advanceTimersByTimeAsync(1000)
      expect(button('Open sign-in page')).toBeDefined()
      expect(field.value).toBe(callbackUrl)
      checkingUnavailable = true
      await vi.advanceTimersByTimeAsync(1000)
      expect(button('Open sign-in page')).toBeDefined()
      expect(field.value).toBe(callbackUrl)
      checkingUnavailable = false
      activeAttempt = 'retired'
      ownerUnavailable = method === 'lost Claude owner'
      await vi.advanceTimersByTimeAsync(1000)
      const problem = ownerUnavailable ? 'Return to the conversation' : 'Start a new attempt'
      await vi.waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toContain(problem))
      expect(root.querySelector('input[type="url"]')).toBeNull()
      expect(button('Open sign-in page')).toBeUndefined()
      if (ownerUnavailable) {
        expect(button('Sign in')).toBeUndefined()
        expect(button('Close')).toBeDefined()
        ownerUnavailable = false
        button('Check connection')!.click()
        await vi.waitFor(() => expect(button('Sign in')).toBeDefined())
      }
      button('Sign in')!.click()
      await vi.waitFor(() => expect(button('Open sign-in page')).toBeDefined())
      expect(root.querySelector<HTMLInputElement>('input[type="url"]')?.value).toBe('')
    } else if (method === 'browser return') {
      browserConnected = true
      await vi.advanceTimersByTimeAsync(1000)
    } else {
      const field = root.querySelector('input[type="url"]') as HTMLInputElement
      field.value = callbackUrl
      field.dispatchEvent(new Event('input', { bubbles: true }))
      await nextTick()
      button('Finish sign-in')!.click()
    }
    if (!retiresAttempt) {
      await vi.waitFor(() => expect(root.textContent).toContain('connected'))
      expect(root.querySelector('input[type="url"]')).toBeNull()
      expect(root.textContent).not.toContain(callbackUrl)
    }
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
  const signInOperations = {
    'pasted redirect': ['complete'],
    'browser return': ['status'],
    'retired browser attempt': ['status', 'status', 'status', 'begin'],
    'lost Claude owner': ['status', 'status', 'status', 'status', 'begin'],
  }
  expect(requests.map(request => request.kind)).toEqual(['status', 'begin', ...signInOperations[method], 'close'])
  expect(new Set(requests.map(request => request.panelId)).size).toBe(1)
})

it.each(['connected', 'replaced', 'still current'] as const)('scopes a browser launch failure when sign-in is %s', async disposition => {
  let rejectOpening!: (error: Error) => void
  const opening = new Promise<void>((_resolve, reject) => { rejectOpening = reject })
  const openExternal = vi.fn().mockReturnValueOnce(opening).mockResolvedValue(undefined)
  vi.stubGlobal('electronAPI', { shell: { openExternal } })
  const prototype = HTMLDialogElement.prototype
  const originalShow = Object.getOwnPropertyDescriptor(prototype, 'showModal')
  const originalClose = Object.getOwnPropertyDescriptor(prototype, 'close')
  prototype.showModal = function () { this.open = true }
  prototype.close = function () { this.open = false }

  let attemptId = 'original'
  const authorization = () => ({
    attemptId, serverName: 'Workbench', authUrl: 'https://example.test/authorize?state=' + attemptId, callbackExpected: true,
  })
  ask.mockImplementation(async (_system, request: ClaudePrintMcpRequest) => request.kind === 'complete'
    ? { ok: true, value: { servers: [{ name: 'Workbench', status: 'connected' }] } }
    : { ok: true, value: { servers: [], authentication: authorization() } })
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp(ClaudePrintMcp, { threadId: 'thread' })
  const button = (text: string) => Array.from(root.querySelectorAll('button')).find(node => node.textContent?.trim() === text)
  app.mount(root)

  try {
    await vi.waitFor(() => expect(button('Open sign-in page')).toBeDefined())
    button('Open sign-in page')!.click()
    button('Open sign-in page')!.click()
    expect(openExternal).toHaveBeenCalledTimes(1)
    await nextTick()
    expect(button('Open sign-in page')?.disabled).toBe(true)
    if (disposition === 'connected') {
      const field = root.querySelector<HTMLInputElement>('input[type="url"]')!
      field.value = 'http://localhost:4321/callback?state=original&code=owned'
      field.dispatchEvent(new Event('input', { bubbles: true }))
      await nextTick()
      button('Finish sign-in')!.click()
      await vi.waitFor(() => expect(root.textContent).toContain('connected'))
    } else if (disposition === 'replaced') {
      attemptId = 'fresh'
      button('Check connection')!.click()
      // Await the status response before starting the replacement browser launch.
      await vi.waitFor(() => expect(button('Open sign-in page')?.disabled).toBe(false))
      button('Open sign-in page')!.click()
      expect(openExternal).toHaveBeenLastCalledWith('https://example.test/authorize?state=fresh')
    }

    rejectOpening(new Error('Original browser launch failed'))
    await Promise.resolve()
    await Promise.resolve()
    await nextTick()
    if (disposition === 'still current') {
      expect(root.querySelector('[role="alert"]')?.textContent).toBe('Could not open the sign-in page')
      expect(button('Open sign-in page')?.disabled).toBe(false)
      button('Open sign-in page')!.click()
      await nextTick()
      expect(openExternal).toHaveBeenCalledTimes(2)
    }
    expect(root.querySelector('[role="alert"]')).toBeNull()
  } finally {
    app.unmount()
    root.remove()
    vi.unstubAllGlobals()
    if (originalShow) Object.defineProperty(prototype, 'showModal', originalShow)
    else Reflect.deleteProperty(prototype, 'showModal')
    if (originalClose) Object.defineProperty(prototype, 'close', originalClose)
    else Reflect.deleteProperty(prototype, 'close')
  }
})
