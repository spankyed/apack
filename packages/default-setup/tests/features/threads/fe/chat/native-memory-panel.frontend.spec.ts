import { createApp, h, nextTick, reactive, type App } from 'vue'
import type { ClaudeMemoryDialog } from '#features/code/be/services/claude-code/host-controls.ts'
import NativeMemoryPanel from '#features/threads/fe/chat/NativeMemoryPanel.vue'

const { ask } = vi.hoisted(() => ({ ask: vi.fn() }))
vi.mock('#generated/events.ts', () => ({ ask }))
vi.mock('#generated/fe.ts', () => ({ openSurface: vi.fn() }))

const target = { threadId: 'thread', mountId: 'mount', attachmentId: 'attachment', ownerId: 'owner', sessionId: 'session' }
let app: App | undefined

beforeEach(() => {
  ask.mockReset()
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
})
afterEach(async () => {
  app?.unmount()
  await nextTick()
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

async function fixture(autoDream: ClaudeMemoryDialog['auto_dream']) {
  const state = reactive({ target, managedSettingsRevision: 1 })
  const dialog: ClaudeMemoryDialog = {
    files: [], folders: [],
    auto_memory: { enabled: true, toggleable: true, status: 'on' },
    auto_dream: autoDream,
  }
  ask.mockResolvedValueOnce({ ok: true, value: { dialog } })
  const root = document.createElement('div')
  document.body.append(root)
  app = createApp({ render: () => h(NativeMemoryPanel, { ...state }) })
  app.mount(root)
  await vi.waitFor(() => expect(document.body.textContent).toContain('Instruction files'))
  return { state, dialog }
}

const toggle = (label: 'on' | 'off') =>
  document.querySelector<HTMLButtonElement>(`[aria-label="Turn Auto-dream ${label}"]`)

it('writes only Auto-dream through the addressed native owner and renders its acknowledged status', async () => {
  const { dialog } = await fixture({ shown: true, enabled: false, toggleable: true, status: 'off', detail: 'Native status detail' })
  expect(document.body.textContent).toContain('Native status detail')
  ask.mockResolvedValueOnce({
    ok: true, value: { dialog: { ...dialog, auto_dream: { ...dialog.auto_dream, enabled: true, status: 'on' } } },
  })
  toggle('on')!.click()
  await vi.waitFor(() => expect(toggle('off')).not.toBeNull())
  expect(ask).toHaveBeenNthCalledWith(2, 'threads', {
    ...target, type: 'CLAUDE_MEMORY', action: { kind: 'setAutoDream', enabled: true },
  }, expect.objectContaining({ signal: expect.any(AbortSignal) }))
  expect(document.querySelector('[aria-label="Turn Auto-memory off"]')).not.toBeNull()
})

it('withdraws an actionable Auto-dream toggle when refreshed managed policy locks it', async () => {
  const { state, dialog } = await fixture({ shown: true, enabled: false, toggleable: true, status: 'off', detail: '' })
  ask.mockResolvedValueOnce({
    ok: true, value: { dialog: { ...dialog, auto_dream: { ...dialog.auto_dream, toggleable: false, status: 'off · managed' } } },
  })
  state.managedSettingsRevision++
  await vi.waitFor(() => expect(toggle('on')?.disabled).toBe(true))
  toggle('on')!.click()
  expect(ask).toHaveBeenCalledTimes(2)
  expect(document.body.textContent).toContain('off · managed')
})

it.each(['Auto-memory', 'Auto-dream'] as const)(
  'discards a late %s acknowledgement after managed policy changes',
  async (preference) => {
    const { state, dialog } = await fixture({ shown: true, enabled: false, toggleable: true, status: 'off', detail: '' })
    const memory = preference === 'Auto-memory'
    const field = memory ? 'auto_memory' : 'auto_dream'
    const changed = `Turn ${preference} ${memory ? 'on' : 'off'}`
    const original = `Turn ${preference} ${memory ? 'off' : 'on'}`
    const button = (label: string) => document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)
    const write = Promise.withResolvers<{ ok: true; value: { dialog: ClaudeMemoryDialog } }>()
    const refresh = Promise.withResolvers<{ ok: true; value: { dialog: ClaudeMemoryDialog } }>()
    ask.mockReturnValueOnce(write.promise).mockReturnValueOnce(refresh.promise)

    button(original)!.click()
    state.managedSettingsRevision++
    await nextTick()
    write.resolve({
      ok: true, value: { dialog: { ...dialog, [field]: { ...dialog[field], enabled: !memory, status: 'superseded' } } },
    })
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(3))
    expect(ask.mock.calls[2]![1].action).toEqual({ kind: 'read' })
    expect(button(changed)).toBeNull()
    expect(button(original)?.disabled).toBe(true)
    expect(document.body.textContent).not.toContain('superseded')

    refresh.resolve({
      ok: true, value: { dialog: { ...dialog, [field]: { ...dialog[field], toggleable: false, status: 'Managed preference' } } },
    })
    await vi.waitFor(() => expect(document.body.textContent).toContain('Managed preference'))
    expect(button(original)?.disabled).toBe(true)
  },
)

it('keeps Auto-dream hidden when the native catalog does not admit it', async () => {
  await fixture({ shown: false, status: 'off', detail: '' })
  expect(document.body.textContent).not.toContain('Auto-dream')
  expect(toggle('on')).toBeNull()
})
