import * as uiOwners from '#features/code/be/services/claude-code/ui-owner.ts'
import type { ClaudePromptHost } from '#features/code/be/services/claude-code/ui-prompt-host.ts'
import { PassThrough } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { handleClaudeUiView, clearClaudeUiViews, operateClaudeVim, releaseClaudeUiViews, submitClaudeParentCommand, suspendClaudeUiThreadViews } from '#features/threads/be/claude-ui.ts'
import { openConversation, killAllHandles, closeIdleConversation, getConversation } from '#features/code/be/services/claude-code/handle-store.ts'
import { runThreadTeardown } from '#features/threads/be/thread-teardown.ts'
import type { QueryHandle } from '#features/code/be/services/claude-code/query.ts'
import type { OutgoingThreadsEvents } from '#features/threads/be/types.ts'

async function native(threadId = 'thread') {
  const events = new PassThrough({ objectMode: true })
  const ui = { dismissIde:vi.fn(async()=>({handled:true})), scroll: vi.fn(async () => ({ moved: true, offset: 0 })), panes: vi.fn(async () => ({ panes: [], shown_id: null, focused_id: null, focus_requested_id: null })), showPane: vi.fn(async () => ({ shown_id: null })), focusPane: vi.fn(async () => ({ focused_id: null })), closePane: vi.fn(async () => ({ closed: true })), servePrompt: vi.fn((_id: string, _host: ClaudePromptHost) => () => {}), focus: vi.fn(async () => ({ moved: true, element: null as { plugin: string; key: string } | null })), promptAutocomplete: vi.fn(async () => ({ suggestions: [{ text: 'native', label: 'Native row' }], start: 0 })), promptEdit: vi.fn(async () => ({ text: 'native draft', cursor: 12 })), input: vi.fn(async () => ({ handled: true })), select: vi.fn(async () => ({ handled: true })), attach: vi.fn(async () => ({ surfaces: ['desktop'] })), detach: vi.fn(async () => ({ detached: true, surfaces: [] })),
    render: vi.fn(async () => ({ tree: { type: 'Button', props: { label: 'Run', key: 'run' }, press: { plugin: 'fixture', handle: 1 } }, props: {}, hooked: true, rewritten: true })),
    key: vi.fn(async () => ({ handled: true, action_keys: { revision: 'a'.repeat(64), bindings: [], continuations: [], pending: null } })),
    vimState: vi.fn(async (_clientId: string): Promise<{ enabled: true; mode: 'INSERT'; pending: false }> => ({ enabled: true, mode: 'INSERT', pending: false })),
    vimInput: vi.fn(async () => ({ enabled: false as const })),
    prepareParentCommand: vi.fn(async (): Promise<{ kind: 'not_command' }> => ({ kind: 'not_command' })),
    press: vi.fn(async () => ({ handled: true })) }
  const handle = { ui, events, kill: () => events.end(), close: async () => { events.end() } } as unknown as QueryHandle
  const owner = await openConversation(threadId, 'fixture', async () => handle, async () => {})
  return { ui, owner, events }
}
const mountId = randomUUID()
const mount = { type: 'CLAUDE_UI_MOUNT', promptFocused: true, threadId: 'thread', mountId } as const
const reply = () => vi.fn<(event: OutgoingThreadsEvents) => void>()
function action(delivery: ReturnType<typeof reply>): string {
  const event = delivery.mock.calls.at(-1)?.[0]
  if (event?.type !== 'CLAUDE_UI_STATE' || event.state.status !== 'live' || event.state.tree.kind !== 'button') throw new Error('expected live button')
  return event.state.tree.actionId!
}
beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { clearClaudeUiViews(); killAllHandles(); vi.useRealTimers() })

it('scopes state/actions to delivery identity and refuses foreign clients or threads', async () => {
  const { ui } = await native(); const first = reply(), other = reply()
  handleClaudeUiView(mount, 'window-one', first); await vi.advanceTimersByTimeAsync(100)
  const id = action(first)
  handleClaudeUiView({ ...mount, type: 'CLAUDE_UI_PRESS', actionId: id }, 'window-two', other)
  handleClaudeUiView({ ...mount, type: 'CLAUDE_UI_PRESS', threadId: 'foreign-thread', actionId: id }, 'window-one', first)
  expect(ui.press).not.toHaveBeenCalled(); expect(other).not.toHaveBeenCalled()
  handleClaudeUiView({ ...mount, type: 'CLAUDE_UI_PRESS', actionId: id }, 'window-one', first)
  await vi.advanceTimersByTimeAsync(100)
  expect(ui.press).toHaveBeenCalledOnce()
})

it('does not start a process when mounted from history and attaches when a real owner becomes available', async () => {
  const delivery = reply(); handleClaudeUiView(mount, 'window', delivery)
  expect(delivery.mock.calls.at(-1)?.[0]).toMatchObject({ state: { status: 'disconnected' } })
  const { ui } = await native(); await vi.advanceTimersByTimeAsync(1100)
  expect(ui.attach).toHaveBeenCalledOnce(); expect(action(delivery)).toBeTruthy()
  handleClaudeUiView(mount, 'window', delivery); await vi.advanceTimersByTimeAsync(100)
  expect(ui.attach).toHaveBeenCalledOnce()
})

it('expires abandoned views, renews live leases, and clears them on thread teardown', async () => {
  const { ui } = await native(); const first = reply(), second = reply()
  handleClaudeUiView(mount, 'one', first); handleClaudeUiView(mount, 'two', second)
  await vi.advanceTimersByTimeAsync(20000)
  handleClaudeUiView(mount, 'two', second)
  await vi.advanceTimersByTimeAsync(11000)
  expect(ui.detach).toHaveBeenCalledTimes(1)
  expect(first.mock.calls.at(-1)?.[0]).toMatchObject({ state: { status: 'disconnected' } })
  runThreadTeardown('thread'); await vi.advanceTimersByTimeAsync(0)
  expect(ui.detach).toHaveBeenCalledTimes(2)
  expect(second.mock.calls.at(-1)?.[0]).toMatchObject({ state: { status: 'disconnected' } })
})

it('rebinds to a replacement process with fresh authority and removes a mount explicitly', async () => {
  const first = await native(); const delivery = reply()
  handleClaudeUiView(mount, 'window', delivery); await vi.advanceTimersByTimeAsync(100)
  const old = action(delivery); await closeIdleConversation('thread')
  const second = await native(); handleClaudeUiView(mount, 'window', delivery); await vi.advanceTimersByTimeAsync(100)
  expect(action(delivery)).not.toBe(old)
  handleClaudeUiView({ ...mount, type: 'CLAUDE_UI_PRESS', actionId: old }, 'window', delivery)
  expect(second.ui.press).not.toHaveBeenCalled()
  handleClaudeUiView({ ...mount, type: 'CLAUDE_UI_UNMOUNT' }, 'window', delivery)
  await vi.advanceTimersByTimeAsync(0)
  expect(first.ui.detach).toHaveBeenCalledOnce(); expect(second.ui.detach).toHaveBeenCalledOnce()
})

it('does not deliver an Agent reply to the attachment that replaced its addressed view', async () => {
  const { owner: base } = await native()
  const target = { ownerId: 'native-owner', sessionId: 'session', taskId: 'agent', revision: 3 }
  const nativeView = { session_id: target.sessionId, agent_id: target.taskId, revision: target.revision }
  const submitAgent = vi.fn(async () => ({ kind: 'input' as const, messageId: 'accepted', previousStatus: 'running' }))
  const first = { ...base, nativeView }
  const replacement = { ...first, handle: { ui: { ...first.handle.ui, submitAgent } } }
  const read = vi.spyOn(uiOwners, 'getClaudeUiOwner').mockReturnValue(first)
  const delivery = reply()
  const mounted = { ...mount, nativeView: target }
  const attachment = () => {
    const event = delivery.mock.calls.at(-1)?.[0]
    if (event?.type !== 'CLAUDE_UI_STATE' || !event.attachmentId) throw Error('expected an attached Agent view')
    return event.attachmentId
  }
  try {
    handleClaudeUiView(mounted, 'window', delivery)
    await vi.advanceTimersByTimeAsync(100)
    const input = { ...mount, type: 'CLAUDE_UI_AGENT_INPUT' as const, attachmentId: attachment(), revision: 1, text: 'Reply from the old view' }
    read.mockReturnValue(replacement)
    handleClaudeUiView(input, 'window', delivery)
    await vi.advanceTimersByTimeAsync(100)
    expect(attachment()).not.toBe(input.attachmentId)
    expect(submitAgent).not.toHaveBeenCalled()

    handleClaudeUiView({ ...input, attachmentId: attachment(), revision: 2, text: 'Reply from the current view' }, 'window', delivery)
    await vi.advanceTimersByTimeAsync(100)
    expect(submitAgent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: 'Reply from the current view' }))
  } finally { read.mockRestore() }
})

it('ignores requests without a return connection and malformed mount identities', async () => {
  const { ui } = await native()
  handleClaudeUiView(mount)
  handleClaudeUiView({ ...mount, mountId: 'bad' }, 'window', reply())
  await vi.advanceTimersByTimeAsync(1000)
  expect(ui.attach).not.toHaveBeenCalled()
})

it('answers native UI updates only to the requesting connection through the actual threads system', async () => {
  vi.useRealTimers()
  const { startApp } = await import('@apackdev/testing/harness')
  const { testRootEvents } = await import('@apackdev/sdk/testing')
  const sent: (string | undefined)[] = []
  const stop = testRootEvents.onSurfaceSend(message => {
    if (message.event.type === 'CLAUDE_UI_STATE') sent.push(message.client)
  })
  try {
    const app = await startApp({ systems: ['threads'] })
    await app.connect()
    await app.send('threads', mount, { sender: 'default-setup/threads', client: 'requested-window' })
    await app.send('threads', { type: 'CLAUDE_UI_FIELD', revision: 1, threadId: mount.threadId, mountId, actionId: randomUUID(), kind: 'change', value: 'foreign' }, { sender: 'default-setup/threads', client: 'requested-window' })
    await app.send('threads', { type: 'CLAUDE_PROMPT_EDIT', threadId: mount.threadId, mountId, attachmentId: randomUUID(), revision: 1, by: 'person', text: 'draft', cursor: 5 }, { sender: 'default-setup/threads', client: 'requested-window' })
    await app.settle()
    expect(sent.length).toBeGreaterThan(0)
    expect(sent.every(client => client === 'requested-window')).toBe(true)
  } finally { stop() }
})

it('does not dispatch retired prompt edits and completion queries through a rebound attachment', async () => {
  const first = await native(), delivery = reply()
  handleClaudeUiView(mount, 'owner-window', delivery)
  await vi.advanceTimersByTimeAsync(100)
  const frame = delivery.mock.calls.at(-1)?.[0]
  if (frame?.type !== 'CLAUDE_UI_STATE' || !frame.attachmentId) throw Error('expected native view')
  const scope = { threadId: mount.threadId, mountId, attachmentId: frame.attachmentId }
  await closeIdleConversation('thread')
  const replacement = await native()
  handleClaudeUiView({ ...scope, type: 'CLAUDE_PROMPT_EDIT', revision: 1, by: 'person', text: 'Retired draft', cursor: 13 }, 'owner-window', delivery)
  handleClaudeUiView({ ...scope, type: 'CLAUDE_PROMPT_AUTOCOMPLETE', revision: 1, text: 'Retired draft', cursor: 13 }, 'owner-window', delivery)
  await vi.advanceTimersByTimeAsync(100)
  expect(replacement.ui.promptEdit).not.toHaveBeenCalled()
  expect(replacement.ui.promptAutocomplete).not.toHaveBeenCalled()
  expect(first.ui.promptEdit).not.toHaveBeenCalled()
  const current = { ...scope, attachmentId: lease(delivery).attachmentId! }
  expect(current.attachmentId).not.toBe(scope.attachmentId)
  handleClaudeUiView({ ...current, type: 'CLAUDE_PROMPT_EDIT', revision: 2, by: 'person', text: 'Fresh draft', cursor: 11 }, 'owner-window', delivery)
  await vi.advanceTimersByTimeAsync(0)
  handleClaudeUiView({ ...current, type: 'CLAUDE_PROMPT_AUTOCOMPLETE', revision: 2, text: 'Fresh draft', cursor: 11 }, 'owner-window', delivery)
  await vi.advanceTimersByTimeAsync(0)
  expect(replacement.ui.promptEdit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: 'Fresh draft' }))
  expect(replacement.ui.promptAutocomplete).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: 'Fresh draft' }))
})

it('returns composer replies only to the connection that owns the mounted native client', async () => {
  const { ui } = await native(), delivery = reply(), foreign = reply()
  handleClaudeUiView(mount, 'owner-window', delivery); await vi.advanceTimersByTimeAsync(50)
  const edit = { type: 'CLAUDE_PROMPT_EDIT' as const, threadId: 'thread', mountId, attachmentId: lease(delivery).attachmentId!, revision: 1, by: 'person' as const, text: 'draft', cursor: 5 }
  handleClaudeUiView(edit, 'foreign-window', foreign)
  expect(ui.promptEdit).not.toHaveBeenCalled()
  handleClaudeUiView(edit, 'owner-window', delivery); await vi.advanceTimersByTimeAsync(0)
  expect(ui.promptEdit).toHaveBeenCalledWith(expect.objectContaining({ text: 'draft', cursor: 5, by: 'person', surface: 'desktop' }))
  expect(delivery).toHaveBeenCalledWith({ type: 'CLAUDE_PROMPT_STATE', threadId: 'thread', mountId, attachmentId: edit.attachmentId, result: { revision: 1, status: 'applied', frame: { text: 'native draft', cursor: 12 } } })
  expect(foreign).not.toHaveBeenCalled()
})


it('routes autocomplete only to the requesting mounted window and refuses foreign thread identities', async () => {
  const { ui } = await native(), delivery = reply(), foreign = reply()
  handleClaudeUiView(mount, 'window', delivery); await vi.advanceTimersByTimeAsync(100)
  const request = { ...mount, type: 'CLAUDE_PROMPT_AUTOCOMPLETE' as const, attachmentId: lease(delivery).attachmentId!, revision: 1, text: 'tok', cursor: 3 }
  handleClaudeUiView(request, 'foreign-window', foreign)
  handleClaudeUiView({ ...request, threadId: 'foreign-thread' }, 'window', delivery)
  expect(ui.promptAutocomplete).not.toHaveBeenCalled()
  handleClaudeUiView(request, 'window', delivery); await vi.advanceTimersByTimeAsync(0)
  expect(delivery.mock.calls.at(-1)?.[0]).toMatchObject({ type: 'CLAUDE_PROMPT_COMPLETIONS', mountId, threadId: 'thread', result: { revision: 1, status: 'ready' } })
  expect(foreign).not.toHaveBeenCalled()
})


it('returns focus only to the requesting delivery and drops replies after unmount', async () => {
  const { ui } = await native(), delivery = reply(), foreign = reply()
  handleClaudeUiView(mount, 'window', delivery); await vi.advanceTimersByTimeAsync(100)
  const drawn = delivery.mock.calls.at(-1)?.[0]
  if (drawn?.type !== 'CLAUDE_UI_STATE' || drawn.state.status !== 'live' || drawn.state.tree.kind !== 'button') throw Error('expected button')
  const event = { ...mount, type: 'CLAUDE_UI_FOCUS' as const, attachmentId: lease(delivery).attachmentId!, revision: 1, isHeld: true, by: 'person' as const, focusId: drawn.state.tree.focusId! }
  handleClaudeUiView(event, 'foreign', foreign); expect(ui.focus).not.toHaveBeenCalled()
  handleClaudeUiView(event, 'window', delivery); await vi.advanceTimersByTimeAsync(0)
  expect(delivery.mock.calls.at(-1)?.[0]).toEqual({ type: 'CLAUDE_UI_FOCUS_STATE', threadId: 'thread', mountId, attachmentId: event.attachmentId, result: { revision: 1, moved: true, focusId: null } })
  let resolve!: (value: { moved: boolean; element: null }) => void
  ui.focus.mockImplementationOnce(() => new Promise(yes => { resolve = yes }))
  handleClaudeUiView({ ...event, revision: 2 }, 'window', delivery); await vi.advanceTimersByTimeAsync(0)
  handleClaudeUiView({ ...mount, type: 'CLAUDE_UI_UNMOUNT' }, 'window', delivery)
  const count = delivery.mock.calls.length
  resolve({ moved: true, element: null }); await vi.advanceTimersByTimeAsync(0)
  expect(delivery.mock.calls).toHaveLength(count); expect(foreign).not.toHaveBeenCalled()
})


it('correlates queued native prompt requests to the right view and retires them on unmount', async () => {
  const { ui } = await native(), delivery = reply(), foreign = reply()
  handleClaudeUiView(mount, 'window', delivery); await vi.advanceTimersByTimeAsync(100)
  const host = ui.servePrompt.mock.calls[0]![1], controller = new AbortController(), expires = Date.now() + 3500
  const reading = host.read(controller.signal, expires)
  await vi.advanceTimersByTimeAsync(0)
  const request = delivery.mock.calls.at(-1)?.[0]
  if (request?.type !== 'CLAUDE_PROMPT_HOST_REQUEST') throw Error('expected read request')
  expect(request.request).toMatchObject({ kind: 'read', revision: 0, expiresAt: expires })
  const response = { ...mount, type: 'CLAUDE_PROMPT_HOST_RESPONSE' as const, requestId: request.request.requestId, kind: 'read' as const, box: { text: 'live draft', cursor: 4 } }
  handleClaudeUiView(response, 'foreign', foreign)
  handleClaudeUiView(response, 'window', delivery)
  await expect(reading).resolves.toEqual(response.box)
  const first = host.read(controller.signal, expires), second = host.fill({ mode: 'append', text: ' native' }, controller.signal, expires)
  await vi.advanceTimersByTimeAsync(0)
  const queued = delivery.mock.calls.at(-1)?.[0]
  if (queued?.type !== 'CLAUDE_PROMPT_HOST_REQUEST' || queued.request.kind !== 'read') throw Error('expected queued read')
  handleClaudeUiView({ ...response, requestId: queued.request.requestId }, 'window', delivery)
  await first; await vi.advanceTimersByTimeAsync(0)
  expect(delivery.mock.calls.at(-1)?.[0]).toMatchObject({ type: 'CLAUDE_PROMPT_HOST_REQUEST', request: { kind: 'fill', input: { mode: 'append', text: ' native' } } })
  handleClaudeUiView({ ...mount, type: 'CLAUDE_UI_UNMOUNT' }, 'window', delivery)
  await expect(second).resolves.toBe(false)
  expect(foreign).not.toHaveBeenCalled()
})

it('keeps toast dismissal scoped to the requesting window, thread and current notice id', async () => {
  const { events } = await native(), first = reply(), second = reply(), foreign = reply()
  handleClaudeUiView(mount, 'first', first); handleClaudeUiView(mount, 'second', second); await vi.advanceTimersByTimeAsync(100)
  events.write({ type: 'system', subtype: 'ui_toast', uuid: 'native-toast', session_id: 'native-session', plugin: 'fixture', text: 'Native toast', timeout_ms: 1000 })
  await vi.advanceTimersByTimeAsync(0)
  const toasts = (delivery: ReturnType<typeof reply>) => { const value = delivery.mock.calls.at(-1)?.[0]; return value?.type === 'CLAUDE_UI_STATE' ? value.state.notices?.toasts ?? [] : [] }
  expect(toasts(first)).toHaveLength(1); expect(toasts(second)).toHaveLength(1)
  const event = { ...mount, type: 'CLAUDE_UI_NOTICE' as const, kind: 'dismiss' as const, id: 'native-toast' }
  handleClaudeUiView(event, 'foreign', foreign); handleClaudeUiView({ ...event, threadId: 'foreign-thread' }, 'first', first)
  handleClaudeUiView({ ...event, id: 'foreign-toast' }, 'first', first)
  expect(toasts(first)).toHaveLength(1); expect(foreign).not.toHaveBeenCalled()
  handleClaudeUiView(event, 'first', first)
  expect(toasts(first)).toHaveLength(0); expect(toasts(second)).toHaveLength(1)
})

it('does not retarget an Agent mount to the parent print conversation when its target disappears', async () => {
  const { ui } = await native(); const delivery = reply()
  const selected = { ...mount, nativeView: { ownerId: 'native-owner', sessionId: 'native-session', revision: 2, taskId: 'native-agent' } }
  handleClaudeUiView(selected, 'window', delivery); await vi.advanceTimersByTimeAsync(100)
  expect(ui.attach).not.toHaveBeenCalled()
  handleClaudeUiView(mount, 'window', delivery); await vi.advanceTimersByTimeAsync(100)
  expect(ui.attach).not.toHaveBeenCalled()
  handleClaudeUiView({ ...mount, type: 'CLAUDE_UI_UNMOUNT' }, 'window', delivery)
  handleClaudeUiView({ ...mount, mountId: randomUUID() }, 'window', delivery); await vi.advanceTimersByTimeAsync(100)
  expect(ui.attach).toHaveBeenCalledOnce()
})

it('awaits native detach acknowledgments for this window while preserving other windows', async () => {
  const { ui } = await native(), first = reply(), second = reply()
  handleClaudeUiView(mount, 'selecting-window', first); handleClaudeUiView(mount, 'other-window', second)
  await vi.advanceTimersByTimeAsync(100)
  let finish!: () => void
  ui.detach.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ detached: true, surfaces: [] }) }))
  handleClaudeUiView({ ...mount, type: 'CLAUDE_UI_UNMOUNT' }, 'selecting-window', first)
  let released = false
  const release = releaseClaudeUiViews('selecting-window', 'thread').then(() => { released = true })
  await vi.advanceTimersByTimeAsync(0)
  expect(released).toBe(false); expect(ui.detach).toHaveBeenCalledOnce()
  expect(second.mock.calls.at(-1)?.[0]).toMatchObject({ state: { status: 'live' } })
  finish(); await release; expect(released).toBe(true)
  expect(ui.detach).toHaveBeenCalledOnce()
})

function lease(delivery: ReturnType<typeof reply>) {
  const event = [...delivery.mock.calls].reverse().map(([event]) => event).find(event => event.type === 'CLAUDE_UI_STATE')
  if (event?.type !== 'CLAUDE_UI_STATE') throw Error('expected native lease')
  expect(event.resumeKey).toEqual(expect.any(String))
  return { resumeKey: event.resumeKey, attachmentId: event.attachmentId }
}
it('rejects a Vim reply after the requesting attachment is replaced', async () => {
  const { ui } = await native(), delivery = reply()
  handleClaudeUiView(mount, 'window', delivery)
  await vi.advanceTimersByTimeAsync(100)
  const request = { type: 'CLAUDE_VIM' as const, mountId, threadId: mount.threadId, attachmentId: lease(delivery).attachmentId! }
  const signal = new AbortController().signal
  await expect(operateClaudeVim(request, 'foreign-window', signal)).rejects.toThrow('not attached')
  expect(ui.vimState).not.toHaveBeenCalled()

  const pending = Promise.withResolvers<{ enabled: true; mode: 'INSERT'; pending: false }>()
  ui.vimState.mockReturnValueOnce(pending.promise)
  const stale = expect(operateClaudeVim(request, 'window', signal)).rejects.toThrow('composer changed')
  await vi.advanceTimersByTimeAsync(0)
  expect(ui.vimState).toHaveBeenCalledTimes(1)

  const resume = await suspendClaudeUiThreadViews(mount.threadId)
  resume()
  await vi.advanceTimersByTimeAsync(100)
  const attachmentId = lease(delivery).attachmentId!
  expect(attachmentId).not.toBe(request.attachmentId)
  pending.resolve({ enabled: true, mode: 'INSERT', pending: false })
  await stale
  await expect(operateClaudeVim({ ...request, attachmentId }, 'window', signal)).resolves.toEqual({
    state: { enabled: true, mode: 'INSERT', pending: false },
  })
})

it('refuses a stale main composer Send across reattachment of the same native owner', async () => {
  const { ui } = await native(), delivery = reply()
  handleClaudeUiView(mount, 'window', delivery)
  await vi.advanceTimersByTimeAsync(100)
  const oldAttachment = lease(delivery).attachmentId
  let finishPrepare!: (result: { kind: 'not_command' }) => void
  ui.prepareParentCommand.mockImplementationOnce(() => new Promise(resolve => { finishPrepare = resolve }))
  const held = submitClaudeParentCommand('window', mount.threadId, mountId, oldAttachment, 1, 'Held draft', false)
  const refused = expect(held).rejects.toThrow('Claude composer changed before command execution')
  await vi.advanceTimersByTimeAsync(0)
  expect(ui.prepareParentCommand).toHaveBeenCalledOnce()

  const release = await suspendClaudeUiThreadViews(mount.threadId)
  release()
  await vi.advanceTimersByTimeAsync(100)
  const freshAttachment = lease(delivery).attachmentId
  expect(freshAttachment).toBeTruthy()
  expect(freshAttachment).not.toBe(oldAttachment)

  finishPrepare({ kind: 'not_command' })
  await refused
  await expect(submitClaudeParentCommand('window', mount.threadId, mountId, oldAttachment, 2, '/clear', false))
    .rejects.toThrow('Claude composer changed before command execution')
  expect(ui.prepareParentCommand).toHaveBeenCalledOnce()

  await expect(submitClaudeParentCommand('window', mount.threadId, mountId, freshAttachment, 3, 'Fresh draft', false))
    .resolves.toEqual({ kind: 'not_command' })
  expect(ui.prepareParentCommand).toHaveBeenCalledTimes(2)
})

it('resumes the same native attachment on a new delivery identity and retires the old identity', async () => {
  const { ui } = await native(), first = reply(), next = reply()
  handleClaudeUiView(mount, 'old-connection', first); await vi.advanceTimersByTimeAsync(100)
  const original = lease(first), id = action(first)
  handleClaudeUiView({ ...mount, resumeKey: original.resumeKey }, 'new-connection', next); await vi.advanceTimersByTimeAsync(100)
  expect(ui.attach).toHaveBeenCalledOnce(); expect(ui.detach).not.toHaveBeenCalled()
  expect(lease(next).attachmentId).toBe(original.attachmentId)
  expect(lease(next).resumeKey).not.toBe(original.resumeKey)
  handleClaudeUiView({ ...mount, type: 'CLAUDE_UI_PRESS', actionId: id }, 'old-connection', first)
  expect(ui.press).not.toHaveBeenCalled()
  handleClaudeUiView({ ...mount, type: 'CLAUDE_UI_PRESS', actionId: id }, 'new-connection', next); await vi.advanceTimersByTimeAsync(50)
  expect(ui.press).toHaveBeenCalledOnce()
  const host = ui.servePrompt.mock.calls[0][1], pending = host.read(new AbortController().signal, Date.now() + 3500)
  await vi.advanceTimersByTimeAsync(0)
  const request = next.mock.calls.at(-1)![0]
  expect(request.type).toBe('CLAUDE_PROMPT_HOST_REQUEST')
  if (request.type !== 'CLAUDE_PROMPT_HOST_REQUEST') throw Error('expected rebound prompt host')
  handleClaudeUiView({ ...mount, type: 'CLAUDE_PROMPT_HOST_RESPONSE', requestId: request.request.requestId, kind: 'read', box: { text: 'new window draft', cursor: 3 } }, 'new-connection', next)
  await expect(pending).resolves.toEqual({ text: 'new window draft', cursor: 3 })
})
it('does not resume an attachment using a guessed key, another scope or a revoked key', async () => {
  const { ui } = await native(), first = reply(), other = reply()
  handleClaudeUiView(mount, 'first', first); await vi.advanceTimersByTimeAsync(100)
  const original = lease(first)
  handleClaudeUiView({ ...mount, resumeKey: randomUUID() }, 'guessed', other)
  expect(other).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'CLAUDE_UI_LEASE_EXPIRED' }))
  handleClaudeUiView({ ...mount, threadId: 'foreign', resumeKey: original.resumeKey }, 'wrong-scope', other)
  expect(ui.attach).toHaveBeenCalledOnce(); expect(ui.detach).not.toHaveBeenCalled()
  handleClaudeUiView({ ...mount, resumeKey: original.resumeKey }, 'resumed', other); await vi.advanceTimersByTimeAsync(100)
  handleClaudeUiView({ ...mount, resumeKey: original.resumeKey }, 'replayed', first)
  expect(first).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'CLAUDE_UI_LEASE_EXPIRED' }))
  expect(ui.attach).toHaveBeenCalledOnce()
})
it('expires a disconnected lease and permits an explicitly fresh attachment without stale action authority', async () => {
  const { ui } = await native(), first = reply(), next = reply()
  handleClaudeUiView(mount, 'expired', first); await vi.advanceTimersByTimeAsync(100)
  const old = lease(first), id = action(first)
  await vi.advanceTimersByTimeAsync(31000)
  handleClaudeUiView({ ...mount, resumeKey: old.resumeKey }, 'new', next)
  expect(next).toHaveBeenLastCalledWith({ type: 'CLAUDE_UI_LEASE_EXPIRED', threadId: mount.threadId, mountId, resumeKey: old.resumeKey })
  handleClaudeUiView(mount, 'new', next); await vi.advanceTimersByTimeAsync(100)
  expect(ui.attach).toHaveBeenCalledTimes(2); expect(lease(next).attachmentId).not.toBe(old.attachmentId)
  handleClaudeUiView({ ...mount, type: 'CLAUDE_UI_PRESS', actionId: id }, 'new', next); await vi.advanceTimersByTimeAsync(50)
  expect(ui.press).not.toHaveBeenCalled()
})

it('delivers a valid pending native edit to the resumed window without rerunning it', async () => {
  const { ui } = await native(), first = reply(), next = reply()
  handleClaudeUiView(mount, 'old', first); await vi.advanceTimersByTimeAsync(100)
  const original = lease(first)
  let finish!: (frame: { text: string; cursor: number }) => void
  ui.promptEdit.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  handleClaudeUiView({ ...mount, type: 'CLAUDE_PROMPT_EDIT', attachmentId: original.attachmentId!, revision: 1, text: 'draft', cursor: 5, by: 'person' }, 'old', first)
  await vi.advanceTimersByTimeAsync(0)
  handleClaudeUiView({ ...mount, resumeKey: original.resumeKey }, 'new', next)
  finish({ text: 'native rewrite', cursor: 14 }); await vi.advanceTimersByTimeAsync(10)
  expect(ui.promptEdit).toHaveBeenCalledOnce()
  expect(first.mock.calls.some(([event]) => event.type === 'CLAUDE_PROMPT_STATE')).toBe(false)
  expect(next).toHaveBeenCalledWith(expect.objectContaining({ type: 'CLAUDE_PROMPT_STATE', attachmentId: original.attachmentId, result: expect.objectContaining({ revision: 1, frame: { text: 'native rewrite', cursor: 14 } }) }))
})
it('releases a reconnecting window with its own lease proof without releasing other windows', async () => {
  const { ui } = await native(), first = reply(), other = reply()
  handleClaudeUiView(mount, 'first', first); handleClaudeUiView(mount, 'other', other); await vi.advanceTimersByTimeAsync(100)
  const original = lease(first)
  handleClaudeUiView({ ...mount, type: 'CLAUDE_UI_UNMOUNT' }, 'reconnected', first)
  expect(ui.detach).not.toHaveBeenCalled()
  handleClaudeUiView({ ...mount, type: 'CLAUDE_UI_UNMOUNT', resumeKey: original.resumeKey }, 'reconnected', first); await vi.advanceTimersByTimeAsync(100)
  expect(ui.detach).toHaveBeenCalledOnce()
  handleClaudeUiView({ ...mount, type: 'CLAUDE_UI_PRESS', actionId: action(other) }, 'other', other); await vi.advanceTimersByTimeAsync(100)
  expect(ui.press).toHaveBeenCalledOnce()
})

it('retires a replaced actor without a reply route only with its scoped lease credential', async () => {
  const { ui } = await native(), first = reply(), other = reply()
  handleClaudeUiView(mount, 'first', first); handleClaudeUiView(mount, 'other', other); await vi.advanceTimersByTimeAsync(100)
  const resumeKey = lease(first).resumeKey
  handleClaudeUiView({ ...mount, type: 'CLAUDE_UI_UNMOUNT' }, 'new')
  handleClaudeUiView({ ...mount, type: 'CLAUDE_UI_UNMOUNT', resumeKey: crypto.randomUUID() }, 'new')
  handleClaudeUiView({ ...mount, type: 'CLAUDE_UI_UNMOUNT', resumeKey, threadId: 'foreign' }, 'new')
  expect(ui.detach).not.toHaveBeenCalled()
  handleClaudeUiView({ ...mount, type: 'CLAUDE_UI_UNMOUNT', resumeKey }, 'new'); await vi.advanceTimersByTimeAsync(100)
  expect(ui.detach).toHaveBeenCalledOnce()
  handleClaudeUiView({ ...mount, type: 'CLAUDE_UI_UNMOUNT', resumeKey }, 'new')
  handleClaudeUiView({ ...mount, type: 'CLAUDE_UI_PRESS', actionId: action(other) }, 'other', other); await vi.advanceTimersByTimeAsync(100)
  expect(ui.detach).toHaveBeenCalledOnce(); expect(ui.press).toHaveBeenCalledOnce()
})


it('does not apply a retired container focus gesture to a replacement native client', async () => {
  const first = await native(), delivery = reply()
  handleClaudeUiView(mount, 'window', delivery)
  await vi.advanceTimersByTimeAsync(100)
  const attachmentId = lease(delivery).attachmentId!
  await closeIdleConversation('thread')
  const next = await native()
  handleClaudeUiView(mount, 'window', delivery)
  await vi.advanceTimersByTimeAsync(100)
  const focus = { ...mount, type: 'CLAUDE_UI_FOCUS' as const, attachmentId, revision: 1,
    isHeld: true, by: 'person' as const, focusId: null }

  handleClaudeUiView(focus, 'window', delivery)
  await vi.advanceTimersByTimeAsync(100)
  expect(next.ui.focus).not.toHaveBeenCalled()
  expect(first.ui.focus).not.toHaveBeenCalled()
  const currentId = lease(delivery).attachmentId!
  expect(currentId).not.toBe(attachmentId)

  handleClaudeUiView({ ...focus, attachmentId: currentId, revision: 2 }, 'window', delivery)
  await vi.advanceTimersByTimeAsync(100)
  expect(next.ui.focus).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ element: null, is_held: true }))
  expect(delivery).toHaveBeenCalledWith(expect.objectContaining({ type: 'CLAUDE_UI_FOCUS_STATE',
    attachmentId: currentId, result: expect.objectContaining({ focusId: null, revision: 2 }) }))
})

it('updates reverse-host eligibility on window focus without replacing the native drawing or attachment', async () => {
  const { ui } = await native(); const delivery = reply()
  handleClaudeUiView(mount, 'window-one', delivery); await vi.advanceTimersByTimeAsync(100)
  const id = action(delivery), host = ui.servePrompt.mock.calls[0][1]
  expect(host.available?.()).toBe(true)
  handleClaudeUiView({ ...mount, promptFocused: false }, 'window-one', delivery)
  await vi.advanceTimersByTimeAsync(100)
  expect(host.available?.()).toBe(false)
  expect(ui.attach).toHaveBeenCalledTimes(2); expect(ui.detach).not.toHaveBeenCalled()
  expect(action(delivery)).toBe(id)
  handleClaudeUiView(mount, 'window-one', delivery); await vi.advanceTimersByTimeAsync(100)
  expect(host.available?.()).toBe(true)
  expect(ui.attach).toHaveBeenCalledTimes(3); expect(ui.servePrompt).toHaveBeenCalledOnce()
  expect(action(delivery)).toBe(id)
})


it('suspends every window on one native thread, fences renewals and restores fresh hosts after the transition', async () => {
  const first = await native(), other = await native('unaffected'), a = reply(), b = reply(), untouched = reply()
  handleClaudeUiView(mount, 'window-one', a)
  handleClaudeUiView({ ...mount, mountId: randomUUID() }, 'window-two', b)
  handleClaudeUiView({ ...mount, threadId: 'unaffected', mountId: randomUUID() }, 'window-three', untouched)
  await vi.advanceTimersByTimeAsync(100)
  const old = action(a), keep = action(untouched), release = await suspendClaudeUiThreadViews('thread')
  expect(first.ui.detach).toHaveBeenCalledTimes(2); expect(other.ui.detach).not.toHaveBeenCalled()
  handleClaudeUiView(mount, 'window-one', a); await vi.advanceTimersByTimeAsync(100)
  expect(first.ui.attach).toHaveBeenCalledTimes(2)
  expect(action(untouched)).toBe(keep)
  release(); await vi.advanceTimersByTimeAsync(100)
  expect(first.ui.attach).toHaveBeenCalledTimes(4); expect(action(a)).not.toBe(old)
  release(); await vi.advanceTimersByTimeAsync(100)
  expect(first.ui.attach).toHaveBeenCalledTimes(4)
})

it('refuses queued renewals after explicit unmount while allowing a fresh view in the same window', async () => {
  const { ui } = await native(), delivery = reply()
  handleClaudeUiView(mount, 'reload-window', delivery); await vi.advanceTimersByTimeAsync(100)
  handleClaudeUiView({ ...mount, type: 'CLAUDE_UI_UNMOUNT' }, 'reload-window', delivery)
  handleClaudeUiView(mount, 'reload-window', delivery); await vi.advanceTimersByTimeAsync(100)
  expect(ui.attach).toHaveBeenCalledTimes(1)
  handleClaudeUiView({ ...mount, mountId: randomUUID() }, 'reload-window', delivery); await vi.advanceTimersByTimeAsync(100)
  expect(ui.attach).toHaveBeenCalledTimes(2)
})

it('does not revive a queued initial mount delivered after its unmount', async () => {
  const { ui } = await native(), delivery = reply()
  handleClaudeUiView({ ...mount, type: 'CLAUDE_UI_UNMOUNT' }, 'transient-view', delivery)
  handleClaudeUiView(mount, 'transient-view', delivery); await vi.advanceTimersByTimeAsync(100)
  expect(ui.attach).not.toHaveBeenCalled()
})


it('routes action keys only through the current connection and mounted thread', async () => {
  const { ui } = await native(), delivery = reply(), foreign = reply()
  handleClaudeUiView(mount, 'owner-window', delivery)
  await vi.advanceTimersByTimeAsync(100)
  const attachmentId = lease(delivery).attachmentId!
  const request = { type: 'CLAUDE_UI_KEY' as const, sequence: 1, threadId: mount.threadId, mountId, attachmentId, revision: 'a'.repeat(64), event: { key: 'u', ctrl: true, alt: true, shift: false, super: false, from_composer: true } }
  handleClaudeUiView(request, 'foreign-window', foreign)
  handleClaudeUiView({ ...request, threadId: 'foreign-thread' }, 'owner-window', delivery)
  await vi.advanceTimersByTimeAsync(0)
  expect(ui.key).not.toHaveBeenCalled()
  handleClaudeUiView(request, 'owner-window', delivery)
  await vi.advanceTimersByTimeAsync(0)
  expect(ui.key).toHaveBeenCalledOnce()
  expect(delivery.mock.calls.at(-1)?.[0]).toMatchObject({ type: 'CLAUDE_UI_KEY_RESULT', sequence: 1, handled: true, mountId, attachmentId })
  expect(ui.key).toHaveBeenCalledWith({ client_id: expect.any(String), revision: request.revision, event: request.event })

  await closeIdleConversation(mount.threadId)
  const replacement = await native()
  handleClaudeUiView({ ...request, sequence: 2 }, 'owner-window', delivery)
  await vi.advanceTimersByTimeAsync(100)
  const replacementId = lease(delivery).attachmentId!
  expect(replacementId).not.toBe(attachmentId)
  expect(replacement.ui.key).not.toHaveBeenCalled()

  handleClaudeUiView({ ...request, sequence: 1, attachmentId: replacementId }, 'owner-window', delivery)
  await vi.advanceTimersByTimeAsync(0)
  expect(replacement.ui.key).toHaveBeenCalledOnce()
  expect(delivery.mock.calls.at(-1)?.[0]).toMatchObject({ type: 'CLAUDE_UI_KEY_RESULT', attachmentId: replacementId })

  handleClaudeUiView({ ...mount, type: 'CLAUDE_UI_UNMOUNT' }, 'owner-window', delivery)
  await vi.advanceTimersByTimeAsync(0)
  handleClaudeUiView(request, 'owner-window', delivery)
  await vi.advanceTimersByTimeAsync(0)
  expect(ui.key).toHaveBeenCalledOnce()
  expect(foreign).not.toHaveBeenCalled()
})

it('does not retarget a child desktop lease during heartbeats or connection resumption',async()=>{
 const {ui}=await native(),owner=getConversation('thread')!.owner
 const read=vi.spyOn(uiOwners,'getClaudeUiOwner').mockImplementation(()=>owner)
 const backgroundView={ownerId:'child-owner',parentSessionId:'parent',sessionId:'child',jobSessionId:'child',jobId:'11111111',pid:119,processStart:'start'}
 const child={...mount,backgroundView},delivery=reply(),replacement=reply()
 try{
  handleClaudeUiView(child,'child-window',delivery);await vi.advanceTimersByTimeAsync(100)
  const id=action(delivery),state=delivery.mock.calls.at(-1)![0]
  if(state.type!=='CLAUDE_UI_STATE')throw Error('Missing child lease')
  const changed={...child,backgroundView:{...backgroundView,pid:120,processStart:'replacement'}}
  handleClaudeUiView(changed,'child-window',replacement)
  handleClaudeUiView({...changed,resumeKey:state.resumeKey},'new-connection',replacement)
  expect(replacement).not.toHaveBeenCalled();expect(ui.attach).toHaveBeenCalledOnce()
  handleClaudeUiView({...mount,type:'CLAUDE_UI_PRESS',actionId:id},'child-window',delivery)
  await vi.advanceTimersByTimeAsync(100);expect(ui.press).toHaveBeenCalledOnce()
  handleClaudeUiView({...child,mountId:randomUUID(),nativeView:{ownerId:'parent-owner',sessionId:'parent',taskId:'agent',revision:1}},'invalid-mixed-owner',replacement)
  expect(ui.attach).toHaveBeenCalledOnce()
 }finally{read.mockRestore()}
})

it('routes background Vim to the addressed worker and retires replies when its window opens the terminal', async () => {
  const parent = await native('thread')
  const worker = await native('worker-thread')
  const target = { ownerId: 'child-owner', parentSessionId: 'parent', sessionId: 'child',
    jobSessionId: 'child', jobId: '11111111', pid: 119, processStart: 'start' }
  const read = vi.spyOn(uiOwners, 'getClaudeUiOwner').mockImplementation((_thread, _agent, background) =>
    background ? worker.owner : parent.owner)
  const delivery = reply(), peer = reply()
  let terminalWindow: string | undefined
  const terminalOwns = (client: string) => client === terminalWindow
  try {
    handleClaudeUiView({ ...mount, backgroundView: target }, 'window', delivery, terminalOwns)
    handleClaudeUiView({ ...mount, backgroundView: target }, 'peer', peer, terminalOwns)
    await vi.advanceTimersByTimeAsync(100)
    const request = { type: 'CLAUDE_VIM' as const, mountId, threadId: mount.threadId, attachmentId: lease(delivery).attachmentId! }
    const signal = new AbortController().signal
    const held = Promise.withResolvers<{ enabled: true; mode: 'INSERT'; pending: false }>()
    worker.ui.vimState.mockReturnValueOnce(held.promise)
    const refused = expect(operateClaudeVim(request, 'window', signal, terminalOwns)).rejects.toThrow('composer changed')
    await vi.advanceTimersByTimeAsync(0)
    expect(worker.ui.vimState).toHaveBeenCalledOnce()
    expect(parent.ui.vimState).not.toHaveBeenCalled()
    terminalWindow = 'window'
    held.resolve({enabled: true, mode: 'INSERT', pending: false})
    await refused
    await expect(operateClaudeVim(request, 'window', signal, terminalOwns)).rejects.toThrow('owned by the native terminal')
    await expect(operateClaudeVim({ ...request, attachmentId: lease(peer).attachmentId! }, 'peer', signal, terminalOwns))
      .resolves.toEqual({ state: { enabled: true, mode: 'INSERT', pending: false } })
    expect(worker.ui.vimState).toHaveBeenCalledTimes(2)
  } finally { read.mockRestore() }
})

it('blocks child decision events only in the window that owns the background terminal', async () => {
  const { owner: base } = await native()
  const token = randomUUID(), reject = vi.fn(async () => {})
  const row = { messageId: 'child-question', id: 'native-question', revision: randomUUID(), sessionId: 'child', requestId: 'tool' }
  const question = { ownerId: 'child-owner', row: () => row, hold: vi.fn(async () => {}), reject,
    render: vi.fn(async () => ({ tree: { type: 'engine' }, question: { token, shownInput: { questions: [] }, presentation: {} } })) }
  const owner = { ...base, question } as unknown as import('#features/code/be/services/claude-code/ui-mount.ts').ClaudeUiOwner
  const read = vi.spyOn(uiOwners, 'getClaudeUiOwner').mockReturnValue(owner)
  const backgroundView = { ownerId: 'child-owner', parentSessionId: 'parent', sessionId: 'child',
    jobSessionId: 'child', jobId: '11111111', pid: 119, processStart: 'start' }
  const first = reply(), second = reply()
  const ownsBackgroundTerminal = (client: string) => client === 'terminal-window'
  try {
    handleClaudeUiView({ ...mount, backgroundView }, 'terminal-window', first, ownsBackgroundTerminal)
    handleClaudeUiView({ ...mount, backgroundView }, 'other-window', second, ownsBackgroundTerminal)
    await vi.advanceTimersByTimeAsync(100)
    const event = { type: 'CLAUDE_UI_QUESTION_REJECT' as const, threadId: mount.threadId, mountId,
      messageId: row.messageId, token }
    handleClaudeUiView(event, 'terminal-window', first, ownsBackgroundTerminal)
    await vi.advanceTimersByTimeAsync(0)
    expect(reject).not.toHaveBeenCalled()
    handleClaudeUiView(event, 'other-window', second, ownsBackgroundTerminal)
    await vi.advanceTimersByTimeAsync(0)
    expect(reject).toHaveBeenCalledExactlyOnceWith({ ...row, renderToken: token, draftStarted: false })
  } finally { read.mockRestore() }
})

it('recovers a failed attachment through a fresh view without replacing its conversation or reviving the failed lease', async () => {
 const {ui}=await native(),delivery=reply(),conversation=getConversation('thread')
 ui.attach.mockRejectedValueOnce(new Error('Native UI request timed out'))
 handleClaudeUiView(mount,'window',delivery);await vi.advanceTimersByTimeAsync(100)
 expect(delivery.mock.calls.at(-1)?.[0]).toMatchObject({state:{status:'error',message:'Native UI request timed out'}})
 const oldHost=ui.servePrompt.mock.calls[0][1], retiredAttachment=lease(delivery).attachmentId!
 handleClaudeUiView(mount,'window',delivery);await vi.advanceTimersByTimeAsync(100)
 expect(ui.attach).toHaveBeenCalledOnce()
 handleClaudeUiView({...mount,type:'CLAUDE_UI_UNMOUNT'},'window',delivery)
 const fresh={...mount,mountId:randomUUID()};handleClaudeUiView(fresh,'window',delivery);await vi.advanceTimersByTimeAsync(100)
 expect(ui.attach).toHaveBeenCalledTimes(2);expect(ui.detach).toHaveBeenCalledOnce()
 expect(getConversation('thread')).toBe(conversation);expect(action(delivery)).toBeTruthy()
 expect(oldHost.available?.()).toBe(false);expect(ui.servePrompt.mock.calls[1][1].available?.()).toBe(true)
 handleClaudeUiView(mount,'window',delivery)
 handleClaudeUiView({...mount,type:'CLAUDE_PROMPT_EDIT',attachmentId:retiredAttachment,revision:99,text:'Retired draft',cursor:13,by:'person'},'window',delivery)
 await vi.advanceTimersByTimeAsync(100)
 expect(ui.attach).toHaveBeenCalledTimes(2);expect(ui.promptEdit).not.toHaveBeenCalled()
})


it('routes native IDE dismissal through the existing UUID action boundary to its current owner only',async()=>{
  const {ui}=await native(),delivery=reply()
  ui.render.mockResolvedValue({...await ui.render(),_apack_ide:{text:'[⧉ 1 line selected] ',revision:'a'.repeat(64)}} as Awaited<ReturnType<typeof ui.render>>)
  handleClaudeUiView(mount,'window',delivery);await vi.advanceTimersByTimeAsync(100)
  const event=delivery.mock.calls.at(-1)![0]
  if(event.type!=='CLAUDE_UI_STATE'||!event.state.ide)throw Error('Expected IDE presentation')
  const actionId=event.state.ide.actionId
  handleClaudeUiView({...mount,type:'CLAUDE_UI_PRESS',actionId},'foreign-window',delivery)
  await vi.advanceTimersByTimeAsync(0);expect(ui.dismissIde).not.toHaveBeenCalled()
  handleClaudeUiView({...mount,type:'CLAUDE_UI_PRESS',actionId},'window',delivery)
  await vi.advanceTimersByTimeAsync(0)
  expect(ui.dismissIde).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({revision:'a'.repeat(64)}))
  handleClaudeUiView({...mount,type:'CLAUDE_UI_PRESS',actionId},'window',delivery)
  await vi.advanceTimersByTimeAsync(0);expect(ui.dismissIde).toHaveBeenCalledOnce()
})
it('routes main question rejection only through its current addressed drawing',async()=>{
 await native();const base=getConversation('thread')!.owner,delivery=reply(),token=randomUUID(),reject=vi.fn(async()=>{})
 let row={messageId:'question-message',id:'native-question',revision:randomUUID(),sessionId:randomUUID(),requestId:'native-tool-request'}
 const question={ownerId:'native-owner',row:()=>row,hold:vi.fn(async()=>{}),reject,render:vi.fn(async()=>({tree:{type:'Box',children:[{type:'engine'}]},props:{},rewritten:false,hooked:false,question:{token,dialogId:row.id,revision:row.revision,shownInput:{questions:[]},presentation:{}}}))}
 const owner={...base,question} as unknown as import('#features/code/be/services/claude-code/ui-mount.ts').ClaudeUiOwner
 const read=vi.spyOn(uiOwners,'getClaudeUiOwner').mockReturnValue(owner)
 try{
  handleClaudeUiView(mount,'main-window',delivery);await vi.advanceTimersByTimeAsync(100)
  const event={...mount,type:'CLAUDE_UI_QUESTION_REJECT' as const,messageId:row.messageId,token}
  handleClaudeUiView(event,'foreign-window',reply());handleClaudeUiView({...event,token:randomUUID()},'main-window',delivery)
  await vi.advanceTimersByTimeAsync(0);expect(reject).not.toHaveBeenCalled()
  handleClaudeUiView(event,'main-window',delivery);await vi.advanceTimersByTimeAsync(0)
  expect(reject).toHaveBeenCalledExactlyOnceWith({...row,renderToken:token,draftStarted:false})
  handleClaudeUiView(event,'main-window',delivery);await vi.advanceTimersByTimeAsync(0);expect(reject).toHaveBeenCalledOnce()
 }finally{read.mockRestore()}
})

it('mounts a background Agent by its native short id and immutable selection revision', async () => {
  const {ui, owner} = await native()
  const agent = {taskId: 'a31569196b259239a', revision: 2, selectionId: randomUUID()}
  const nativeView = {session_id: 'child', agent_id: agent.taskId, revision: agent.revision}
  const read = vi.spyOn(uiOwners, 'getClaudeUiOwner').mockReturnValue({...owner, nativeView})
  const backgroundView = {ownerId: 'owner', parentSessionId: 'parent', sessionId: 'child', jobSessionId: 'job-session',
    jobId: 'job', pid: 119, processStart: 'start', agent}
  const delivery = reply()
  try {
    const request = {...mount, backgroundView}
    handleClaudeUiView(request, 'window', delivery)
    await vi.advanceTimersByTimeAsync(100)
    expect(read).toHaveBeenCalledWith(mount.threadId, undefined, backgroundView)
    expect(ui.attach).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({native_view: nativeView}))
    expect(ui.servePrompt).not.toHaveBeenCalled()
    handleClaudeUiView({...request, backgroundView: {...backgroundView, agent: {...agent, revision: 3}}}, 'window', delivery)
    await vi.advanceTimersByTimeAsync(100)
    expect(ui.attach).toHaveBeenCalledOnce()
  } finally { read.mockRestore() }
})
