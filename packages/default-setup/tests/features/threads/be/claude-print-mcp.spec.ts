import { operateClaudePrintMcp, retireClaudePrintMcpWindow } from '#features/threads/be/claude-print-mcp.ts'
import type { ClaudePrintMcpRequest } from '#features/code/common/print-mcp-authentication.ts'

const mock = vi.hoisted(() => {
  // The pack setup imports the controller through its thread system before this spec installs the mock.
  vi.resetModules()
  return {
    getConversation: vi.fn(),
    getNativeTerminal: vi.fn(),
  }
})
vi.mock('#generated/services.ts', () => ({ services: { cli: { claudeCode: mock } } }))

const original = {
  authUrl: 'https://example.test/authorize?state=original&redirect_uri=http%3A%2F%2Flocalhost%3A4321%2Fcallback',
  state: 'original',
  requiresUserAction: true,
  callbackExpected: true,
}
const callback = 'http://localhost:4321/callback?state=original&code=owned-code'

type PanelOperation<T = ClaudePrintMcpRequest> = T extends ClaudePrintMcpRequest ? Omit<T, 'threadId' | 'panelId'> : never

function setup(threadId: string) {
  const owner = {
    sessionId: 'original-session',
    closing: false,
    handle: {
      getMcpStatus: vi.fn(async () => ({ mcpServers: [{ name: 'fixture', status: 'needs-auth' }] })),
      beginMcpAuthentication: vi.fn(async () => original),
      submitMcpOAuthCallback: vi.fn<(_name: string, _callback: string) => Promise<void>>(async () => {}),
      controlMcpServer: vi.fn(async () => ({ mcpServers: [{ name: 'fixture', status: 'connected' }] })),
    },
  }
  mock.getConversation.mockImplementation(key => key === threadId ? { owner } : undefined)
  mock.getNativeTerminal.mockReturnValue(undefined)
  const ask = (operation: PanelOperation, client = 'window-a', panelId = 'panel-a') =>
    operateClaudePrintMcp({ ...operation, threadId, panelId }, client)
  return { ask, owner }
}

it('completes once on the owning panel and reconnects only after the matching native callback', async () => {
  const { ask, owner } = setup('completed')
  const { authentication } = await ask({ kind: 'begin', serverName: 'fixture' })
  expect(authentication?.authUrl).toBe(original.authUrl)
  const operation = { kind: 'complete', attemptId: authentication!.attemptId, callbackUrl: callback } as const
  expect((await ask({ kind: 'status' }, 'window-b')).authentication).toBeUndefined()
  await expect(ask(operation, 'window-b')).rejects.toThrow('expired')
  await expect(ask(operation, 'window-a', 'previous-panel')).rejects.toThrow('expired')
  await expect(ask({ ...operation, callbackUrl: callback.replace('state=original', 'state=retired') })).rejects.toThrow('full redirect URL')
  expect(owner.handle.submitMcpOAuthCallback).not.toHaveBeenCalled()

  await expect(ask(operation)).resolves.toEqual({ servers: [{ name: 'fixture', status: 'connected' }] })
  expect(owner.handle.submitMcpOAuthCallback).toHaveBeenCalledExactlyOnceWith('fixture', callback)
  expect(owner.handle.controlMcpServer).toHaveBeenCalledExactlyOnceWith('fixture', 'reconnect')
  expect(owner.handle.submitMcpOAuthCallback.mock.invocationCallOrder[0]).toBeLessThan(owner.handle.controlMcpServer.mock.invocationCallOrder[0]!)
  await expect(ask(operation)).rejects.toThrow('expired')
})

it('retires an original flow if its panel and window close before native startup finishes', async () => {
  const { ask, owner } = setup('cancel-opening')
  const started = Promise.withResolvers<void>()
  const native = Promise.withResolvers<typeof original>()
  owner.handle.beginMcpAuthentication.mockImplementation(() => {
    started.resolve()
    return native.promise
  })
  owner.handle.submitMcpOAuthCallback.mockRejectedValue(new Error('OAuth error: access_denied -'))
  const completion = expect(ask({ kind: 'begin', serverName: 'fixture' })).rejects.toThrow('has closed')
  await started.promise
  await ask({ kind: 'close' }, 'window-a', 'previous-panel')
  expect(owner.handle.submitMcpOAuthCallback).not.toHaveBeenCalled()
  await ask({ kind: 'close' })
  retireClaudePrintMcpWindow('window-a')
  native.resolve(original)
  await completion
  expect(owner.handle.submitMcpOAuthCallback).toHaveBeenCalledExactlyOnceWith(
    'fixture', 'http://localhost:4321/callback?state=original&error=access_denied',
  )
  expect(owner.handle.controlMcpServer).not.toHaveBeenCalled()
})

it('refuses the old sign-in after the print session changes', async () => {
  const { ask, owner } = setup('replacement')
  const { authentication } = await ask({ kind: 'begin', serverName: 'fixture' })
  owner.sessionId = 'replacement-session'
  await expect(ask({ kind: 'complete', attemptId: authentication!.attemptId, callbackUrl: callback })).rejects.toThrow('expired')
  await ask({ kind: 'close' })
  expect(owner.handle.submitMcpOAuthCallback).not.toHaveBeenCalled()
  expect(owner.handle.controlMcpServer).not.toHaveBeenCalled()
})

it('retires the pending browser attempt when the print owner exits', async () => {
  const { ask, owner } = setup('owner-exited')
  const { authentication } = await ask({ kind: 'begin', serverName: 'fixture' })
  expect(authentication).toBeDefined()
  owner.closing = true
  await expect(ask({ kind: 'status' })).resolves.toEqual({ servers: [], ownerUnavailable: true })
  await expect(ask({ kind: 'begin', serverName: 'fixture' })).rejects.toThrow('Start a Claude Code conversation')
  owner.closing = false
  await expect(ask({
    kind: 'complete', attemptId: authentication!.attemptId, callbackUrl: callback,
  })).rejects.toThrow('expired')
  expect(owner.handle.submitMcpOAuthCallback).not.toHaveBeenCalled()
  const fresh = await ask({ kind: 'begin', serverName: 'fixture' })
  expect(fresh.authentication?.attemptId).not.toBe(authentication?.attemptId)
  await ask({ kind: 'close' })
})

it('does not issue a reconnect after the window retires during callback exchange', async () => {
  const { ask, owner } = setup('retired-during-exchange')
  const { authentication } = await ask({ kind: 'begin', serverName: 'fixture' })
  const started = Promise.withResolvers<void>()
  const exchanged = Promise.withResolvers<void>()
  owner.handle.submitMcpOAuthCallback.mockImplementation(() => {
    started.resolve()
    return exchanged.promise
  })
  const completion = expect(ask({
    kind: 'complete', attemptId: authentication!.attemptId, callbackUrl: callback,
  })).rejects.toThrow('could not finish')
  await started.promise
  retireClaudePrintMcpWindow('window-a')
  exchanged.resolve()
  await completion
  expect(owner.handle.submitMcpOAuthCallback).toHaveBeenCalledOnce()
  expect(owner.handle.controlMcpServer).not.toHaveBeenCalled()
})

it.each(['closing', 'replaced'] as const)('withholds a delayed status reply from a %s sign-in panel', async lifecycle => {
  const { ask, owner } = setup('delayed-status-' + lifecycle)
  const old = await ask({ kind: 'begin', serverName: 'fixture' })
  expect(old.authentication).toBeDefined()

  const statusRequested = Promise.withResolvers<void>()
  const nativeStatus = Promise.withResolvers<Awaited<ReturnType<typeof owner.handle.getMcpStatus>>>()
  owner.handle.getMcpStatus.mockImplementationOnce(() => {
    statusRequested.resolve()
    return nativeStatus.promise
  })
  const delayed = ask({ kind: 'status' })
  await statusRequested.promise

  const cancellationRequested = Promise.withResolvers<void>()
  const cancellation = Promise.withResolvers<void>()
  owner.handle.submitMcpOAuthCallback.mockImplementation(() => {
    cancellationRequested.resolve()
    return cancellation.promise
  })
  const closing = ask({ kind: 'close' })
  await cancellationRequested.promise

  const servers = [{ name: 'fixture', status: 'needs-auth' }]
  try {
    let replacement: Awaited<ReturnType<typeof ask>> | undefined
    if (lifecycle === 'replaced') {
      cancellation.resolve()
      await closing
      replacement = await ask({ kind: 'begin', serverName: 'fixture' }, 'window-b', 'panel-b')
    }

    nativeStatus.resolve({ mcpServers: servers })
    await expect(delayed).resolves.toEqual({ servers, authentication: undefined })
    if (replacement) {
      expect(replacement.authentication?.attemptId).not.toBe(old.authentication?.attemptId)
      await expect(ask({ kind: 'status' }, 'window-b', 'panel-b')).resolves.toEqual({
        servers, authentication: replacement.authentication,
      })
    }
    expect(owner.handle.submitMcpOAuthCallback).toHaveBeenCalledOnce()
  } finally {
    nativeStatus.resolve({ mcpServers: servers })
    cancellation.resolve()
    await closing
  }
})
