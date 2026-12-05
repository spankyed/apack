import { randomUUID } from 'node:crypto'
import { createClaudeDraftVim } from '#features/threads/be/claude-draft-vim.ts'

const query = vi.fn()
const { operate, release } = createClaudeDraftVim(query)

function editor(enabled = true) {
  return {
    kill: vi.fn(),
    ui: {
      attach: vi.fn(async () => ({ surfaces: ['desktop'] })),
      vimState: vi.fn(async () => enabled ? { enabled: true, mode: 'INSERT', pending: false } : { enabled: false }),
    },
  }
}

beforeEach(() => query.mockReset())
afterEach(() => release())

it('uses a print handle without a session or turn and closes a disabled editor', async () => {
  const disabled = editor(false)
  query.mockResolvedValueOnce(disabled)
  const request = { draftId: randomUUID(), operation: 'edit' as const }
  await expect(operate(request, 'window', new AbortController().signal)).resolves.toEqual({ state: { enabled: false } })
  expect(query).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    cwd: undefined, noSessionPersistence: true, keepStdinOpen: true,
    tools: [], strictMcpConfig: true, settings: '{"disableAllHooks":true}',
  }))
  expect(query.mock.calls[0]![0]).not.toHaveProperty('prompt')
  expect(query.mock.calls[0]![0]).not.toHaveProperty('sessionId')
  expect(query.mock.calls[0]![0].signal.aborted).toBe(true)
})

it('refuses a late result from a replaced project and keeps a different window independent', async () => {
  const held = Promise.withResolvers<ReturnType<typeof editor>>()
  query.mockReturnValueOnce(held.promise).mockResolvedValueOnce(editor()).mockResolvedValueOnce(editor())
  const first = { draftId: randomUUID(), cwd: '/first', operation: 'edit' as const }
  const next = { draftId: randomUUID(), cwd: '/next', operation: 'edit' as const }
  const signal = new AbortController().signal
  const stale = expect(operate(first, 'window', signal)).rejects.toThrow()
  const ready = { state: { enabled: true, mode: 'INSERT', pending: false } }
  await expect(operate(next, 'window', signal)).resolves.toEqual(ready)
  await expect(operate(first, 'other-window', signal)).resolves.toEqual(ready)
  const old = editor()
  held.resolve(old)
  await stale
  expect(old.kill).toHaveBeenCalledOnce()
  expect(query.mock.calls.map(([options]) => options.signal.aborted)).toEqual([true, false, false])
  await operate({ ...first, operation: 'release' }, 'window', signal)
  expect(query.mock.calls[1]![0].signal.aborted).toBe(false)
  await operate({ ...next, operation: 'release' }, 'window', signal)
  expect(query.mock.calls[1]![0].signal.aborted).toBe(true)
  expect(query.mock.calls[2]![0].signal.aborted).toBe(false)
})

it('uses the worker profile and discards a reply when its worker is replaced', async () => {
  const handle = editor()
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof handle.ui.vimState>>>()
  handle.ui.vimState.mockReturnValueOnce(pending.promise)
  query.mockResolvedValueOnce(handle)
  let live = true
  const action = operate({ draftId: randomUUID(), cwd: '/worker', operation: 'edit' }, 'window',
    new AbortController().signal, { env: { CLAUDE_CONFIG_DIR: '/profile' }, current: () => live })
  const refused = expect(action).rejects.toThrow('Claude draft editor changed')
  await vi.waitFor(() => expect(handle.ui.vimState).toHaveBeenCalledOnce())
  live = false
  pending.resolve({ enabled: true, mode: 'INSERT', pending: false })
  await refused
  expect(query.mock.calls[0]![0]).toMatchObject({
    cwd: '/worker', env: { CLAUDE_CONFIG_DIR: '/profile', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
  })
  expect(query.mock.calls[0]![0].signal.aborted).toBe(true)
})
