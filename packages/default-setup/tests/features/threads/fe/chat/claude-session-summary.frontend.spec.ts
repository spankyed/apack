import { computed, createApp, h, nextTick, ref } from 'vue'
import ClaudeSessionArtifact from '#extensions/artifacts/viewers/claude-session-artifact.vue'
import type { ClaudeTerminalViewSnapshot } from '#features/threads/be/claude-terminal-views.ts'
import type { ClaudeNativeTerminalState } from '#features/code/common/native-terminal.ts'

const currentThread = ref<{ id: string; context: { claudeCode: { sessionId: string; chatState: string; model?: string; turns?: number; nativeContinuation?: { sessionId: string } } } }>()
const terminalViews = ref<Record<string, ClaudeTerminalViewSnapshot & { threadId: string; queueComposer?: boolean }>>({})
vi.mock('#generated/fe.ts', () => ({
  useSurfaceState: (_surface: string, select: (state: Record<string, unknown>) => unknown) => computed(() => select({
    currentThread: currentThread.value,
    nativeTerminalViews: terminalViews.value,
    settings: { chatStates: [{ id: 'success', label: 'Success', color: '#22c55e' }] },
  })),
  openSurface: vi.fn(),
}))
const ask = vi.hoisted(() => vi.fn())
vi.mock('#generated/events.ts', () => ({ ask, sendToSurface: vi.fn(), tell: vi.fn() }))

it('shows a current authenticated terminal disconnect and clears it for a replacement', async () => {
  currentThread.value = { id: 'thread', context: { claudeCode: { sessionId: 'session', chatState: 'success' } } }
  const native: ClaudeNativeTerminalState = {
    sessionId: 'session', ownerId: 'old', status: 'live', nativePid: 42, cwd: '/test', busy: false, tasks: [],
  }
  const view = { threadId: 'thread', opening: false, output: [] }
  terminalViews.value = { main: { ...view, state: native } }
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({ render: () => h(ClaudeSessionArtifact, { artifact: {} as never }) })
  const label = () => root.querySelector('[aria-label="Claude session summary status"]')?.textContent?.trim()
  app.mount(root)
  try {
    expect(label()).toBe('Success')
    terminalViews.value = { main: { ...view, state: { ...native, status: 'error' } }, composer: { ...view, queueComposer: true } }
    await nextTick()
    expect(label()).toBe('Disconnected')

    terminalViews.value = {
      ...terminalViews.value,
      fresh: { ...view, state: { ...native, ownerId: 'new', status: 'starting' } },
    }
    await nextTick()
    expect(label()).toBe('Success')

    const oldError = terminalViews.value.main
    terminalViews.value = { main: { ...oldError, state: { ...native, sessionId: 'retired-session', status: 'error' } } }
    await nextTick()
    expect(label()).toBe('Success')

    terminalViews.value = { main: { ...view, state: { ...native, status: 'error', nativePid: undefined } } }
    await nextTick()
    expect(label()).toBe('Success')

    terminalViews.value = { main: { ...view, state: { ...native, status: 'exited' } } }
    await nextTick()
    expect(label()).toBe('Success')

    terminalViews.value = { main: oldError }
    currentThread.value.context.claudeCode.nativeContinuation = { sessionId: 'session' }
    await nextTick()
    expect(label()).toBe('Success')
  } finally {
    app.unmount()
    root.remove()
  }
})


it('uses the singular label for one native session turn', async () => {
  currentThread.value = { id: 'thread', context: { claudeCode: { sessionId: 'session', chatState: 'success' } } }
  terminalViews.value = {}
  const root = document.createElement('div')
  const app = createApp({ render: () => h(ClaudeSessionArtifact, { artifact: {} as never }) })
  const summary = () => root.querySelector('summary')?.textContent
  app.mount(root)
  try {
    expect(summary()).toContain('0 turns')
    currentThread.value.context.claudeCode.turns = 1
    await nextTick()
    expect(summary()).toMatch(/1 turn(?!s)/)
    currentThread.value.context.claudeCode.turns = 2
    await nextTick()
    expect(summary()).toContain('2 turns')
  } finally {
    app.unmount()
  }
})


it('shows the reported model once Claude provides it during the first turn', async () => {
  currentThread.value = { id: 'thread', context: { claudeCode: { sessionId: 'session', chatState: 'working' } } }
  terminalViews.value = {}
  const root = document.createElement('div')
  const app = createApp({ render: () => h(ClaudeSessionArtifact, { artifact: {} as never }) })
  const summary = () => root.querySelector('summary')?.textContent
  app.mount(root)
  try {
    expect(summary()).not.toContain('Model unavailable')
    expect(summary()).toContain('0 turns')
    expect(summary()).toContain('Details')

    currentThread.value.context.claudeCode.model = 'claude-opus-5-5'
    await nextTick()

    expect(summary()).toContain('claude-opus-5-5')
    expect(summary()).toContain('0 turns')
  } finally {
    app.unmount()
  }
})

it('displays the saved title only for the currently open session', async () => {
  currentThread.value = { id: 'thread', context: { claudeCode: { sessionId: 'old', chatState: 'success' } } }
  let settleOld!: (reply: unknown) => void
  ask.mockReset().mockReturnValueOnce(new Promise(resolve => { settleOld = resolve }))
    .mockResolvedValueOnce({ok:true,value:{title:'Current Claude title'}})
  const root = document.createElement('div')
  const app = createApp({ render: () => h(ClaudeSessionArtifact, { artifact: {} as never }) })
  app.mount(root)
  try {
    const details = root.querySelector('details')!
    const title = () => root.querySelector('[data-claude-session-title]')?.textContent
    details.open = true
    details.dispatchEvent(new Event('toggle'))
    await nextTick()
    expect(ask).toHaveBeenCalledWith('threads',{type:'READ_CLAUDE_SESSION_TITLE',threadId:'thread',sessionId:'old'},expect.anything())
    currentThread.value.context.claudeCode.sessionId = 'current'
    await vi.waitFor(() => expect(title()).toBe('Current Claude title'))
    expect(ask.mock.calls[0][2].signal.aborted).toBe(true)
    settleOld({ok:true,value:{title:'Retired Claude title'}})
    await nextTick()
    expect(title()).toBe('Current Claude title')
  } finally { app.unmount() }
})
