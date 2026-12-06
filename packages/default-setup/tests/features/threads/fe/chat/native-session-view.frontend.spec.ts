import type { ClaudeNativeAgentUiTarget } from '#features/code/common/native-terminal.ts'
import type { ClaudeNativeNotice } from '#features/code/common/native-notice.ts'
import { createApp, h, ref, nextTick, type App } from 'vue'
import type { ClaudeTerminalViewSnapshot } from '#features/threads/be/claude-terminal-views.ts'
import ClaudeNativeSession from '#features/threads/fe/chat/ClaudeNativeSession.vue'
const actor = vi.hoisted(() => ({ send: vi.fn(), getSnapshot: () => ({ status: 'active' }) }))
const imageHandoff = vi.hoisted(() => vi.fn())
const drawing = vi.hoisted(() => ({ focus: vi.fn() }))
const links = vi.hoisted(() => ({ open: vi.fn() }))
const settingsStatus = ref<'ready' | 'disconnected'>('ready')
const activeSurface = ref({ id: 'default-setup/threads' })
const state = ref({ context: { nativeTerminalViews: {} as Record<string, ClaudeTerminalViewSnapshot> } })
vi.mock('@apackdev/sdk/fe', async () => { const { computed } = await import('vue'); return ({ useSettingsStatus: () => settingsStatus, useState: () => ({ state: computed(() => ({ data: state.value.context })), send: actor.send }),  useSurface: () => actor, useShell: () => ({ activeSurface }), openLink: links.open }) })
vi.mock('#extensions/terminal/pool.ts', () => ({ mountNativeTerminal: () => ({ detach: vi.fn(), focus: drawing.focus,setInputBlocked:vi.fn(),setCopyOnSelect:vi.fn(), fit: () => ({ columns: 100, rows: 30 }), write: vi.fn() }) }))
vi.mock('#features/threads/fe/chat/NativeBackgroundComposer.vue', async () => {
  const { h } = await import('vue')
  return { default: { props: ['target', 'stageMedia'], setup(props) {
    return () => h('button', { onClick: () => {
      void props.stageMedia(props.target, 'Release notes', [{name:'swatch.png',url:'media://thread/swatch.png'}])
        .then(() => imageHandoff('staged'), (error: Error) => imageHandoff(error.message))
    } }, 'Stage test draft')
  } } }
})
let app: App | undefined
beforeEach(() => { settingsStatus.value = 'ready'; actor.send.mockClear(); imageHandoff.mockClear(); links.open.mockClear(); drawing.focus.mockClear(); activeSurface.value = { id: 'default-setup/threads' }; state.value = { context: { nativeTerminalViews: {} } }; vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} }) })
afterEach(() => { app?.unmount(); document.body.replaceChildren(); vi.unstubAllGlobals() })
async function fixture(continuation?:import('#features/code/be/services/claude-code/terminal-session.ts').ClaudeNativeContinuation, canPresentIdleComposerNotice?: () => boolean, activate = true) {
  const active = vi.fn(), root = document.createElement('div'); document.body.append(root)
  const flags = ref({ busy: false, inputPending: false, mcpInputPending: false, focusedAgent: undefined as ClaudeNativeAgentUiTarget | undefined })
  app = createApp({ render: () => h(ClaudeNativeSession, { threadId: 'thread', continuation, canPresentIdleComposerNotice, ...flags.value, onActive: active }) }); app.mount(root)
  const mount = actor.send.mock.calls.find(([event]) => event.type === 'CLAUDE_TERMINAL_MOUNT')![0]
  const snapshot: ClaudeTerminalViewSnapshot = { opening: false, output: [], state: { ownerId: 'owner', sessionId: 'session', cwd: '/fixture', status: 'live', busy: false, tasks: [{ id: 'agent-a', name: 'Worker', status: 'running' }], view: { kind: 'agent', revision: 2, registryId: 'registry-a', taskId: 'agent-a' } } }
  function publish(value: ClaudeTerminalViewSnapshot) { state.value = { context: { nativeTerminalViews: { [mount.mountId]: { ...value, threadId: 'thread' } as ClaudeTerminalViewSnapshot } } } }
  publish(snapshot); await nextTick()
  if (activate) {
    Array.from(root.querySelectorAll('button')).find(button => button.getAttribute('aria-label') === 'Use native interface' || button.textContent?.includes('Use native interface'))!.click(); await nextTick()
  }
  const back = Array.from(root.querySelectorAll('button')).find(button => button.textContent?.includes('Back to conversation'))!
  return { root, active, snapshot, publish, back, mount, flags }
}
it('keeps the native terminal visible until the exact main-view receipt is acknowledged', async () => {
  const f = await fixture(); expect(f.root.textContent).toContain('Viewing Agent · Worker')
  f.back.click(); await nextTick()
  const request = actor.send.mock.calls.at(-1)![0]
  expect(request).toMatchObject({ operation: 'background', taskId: 'agent-a', ownerId: 'owner', revision: 1, fromAgent: { taskId: 'agent-a', revision: 2 } })
  expect(f.active).toHaveBeenLastCalledWith(true)
  const main = { ...f.snapshot.state!, view: { kind: 'main' as const, revision: 3 } }
  f.publish({ ...f.snapshot, state: main, task: { ownerId: 'owner', sessionId: 'session', taskId: 'agent-a', revision: 2, operation: 'background', status: 'done', view: { taskId: null } } }); await nextTick()
  expect(f.active).toHaveBeenLastCalledWith(true)
  f.publish({ ...f.snapshot, state: main, task: { ownerId: 'owner', sessionId: 'session', taskId: 'agent-a', revision: 1, operation: 'background', status: 'done', view: { taskId: null } } }); await nextTick()
  expect(f.active).toHaveBeenLastCalledWith(false)
})
it('returns from a manually opened native interface to the Agent selected by this window', async () => {
  const f = await fixture(undefined, undefined, false)
  f.flags.value.focusedAgent = { ownerId: 'owner', sessionId: 'session', taskId: 'agent-a', revision: 2 }
  await nextTick()
  const open = [...f.root.querySelectorAll('button')].find(button => button.textContent?.includes('Use native interface'))!
  open.click()
  await nextTick()
  expect(actor.send.mock.calls.map(([event]) => event)).toContainEqual(expect.objectContaining({
    type: 'CLAUDE_TERMINAL_OPEN',
    expectedOwner: { ownerId: 'owner', sessionId: 'session', agent: { taskId: 'agent-a', revision: 2 } },
  }))
  const back = [...f.root.querySelectorAll('button')].find(button => button.textContent?.includes('Back to Agent'))!
  expect(back).toBeTruthy()
  back.click()
  await nextTick()
  expect(f.active).toHaveBeenLastCalledWith(false)
  expect(actor.send.mock.calls.filter(([event]) => event.type === 'CLAUDE_TERMINAL_TASK')).toHaveLength(0)
})

it('retains the native terminal and reports a rejected return instead of exposing the parent composer', async () => {
  const f = await fixture(); f.back.click(); await nextTick()
  f.publish({ ...f.snapshot, task: { ownerId: 'owner', sessionId: 'session', taskId: 'agent-a', revision: 1, operation: 'background', status: 'error', problem: 'A different native Agent is selected' } }); await nextTick()
  expect(f.active).toHaveBeenLastCalledWith(true)
  expect(f.root.querySelector('[role="alert"]')?.textContent).toBe('A different native Agent is selected')
})

const journalHandoff = { sessionId: 'session', continuedInSessionId: 'child-session', timestamp: '2026-12-05T00:00:00.000Z' }

it.each([false, true])('returns from a linked handoff while the terminal is still live (request pending %s)', async pending => {
  const f = await fixture()
  actor.send.mockClear()
  if (pending) { f.back.click(); await nextTick() }
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, continuation: journalHandoff, view: undefined } }); await nextTick()
  if (!pending) { f.back.click(); await nextTick() }
  expect(f.active).toHaveBeenLastCalledWith(false)
  expect(f.root.querySelector('[role="alert"]')).toBeNull()
  expect(actor.send.mock.calls.filter(([event]) => event.type === 'CLAUDE_TERMINAL_TASK')).toHaveLength(pending ? 1 : 0)
  expect(actor.send.mock.calls.some(([event]) => event.type === 'CLAUDE_TERMINAL_CLOSE')).toBe(false)
})

it('does not complete a pending return from the handoff of a replacement owner', async () => {
  const f = await fixture()
  f.back.click(); await nextTick()
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, ownerId: 'replacement', continuation: journalHandoff } }); await nextTick()
  expect(f.active).toHaveBeenLastCalledWith(true)
  expect(f.root.querySelector('[role="alert"]')?.textContent).toBe('Native owner changed')
})

it('allows leaving an exited native owner even if a task receipt was still pending', async () => {
  const f = await fixture()
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, status: 'exited' }, task: { ownerId: 'owner', sessionId: 'session', taskId: 'agent-a', revision: 1, operation: 'input', status: 'pending' } }); await nextTick()
  expect(f.back.disabled).toBe(false); f.back.click(); await nextTick()
  expect(f.active).toHaveBeenLastCalledWith(false)
})

it('shows the original billing notice in ordinary chat and sends its exact decision identity', async () => {
  const f = await fixture()
  const notice = { id: 'notice', revision: 'revision', sessionId: 'session', kind: 'auto_mode_server_fallback' as const, title: '<script>Original notice</script>', paragraphs: ['Original gateway explanation'], helpUrl: 'https://code.claude.com/docs/en/auto-mode-classifier-billing' }
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, status: 'exited' } }); await nextTick(); f.back.click(); await nextTick()
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, notice } }); await nextTick()
  const card = f.root.querySelector('[aria-label="Claude auto mode notice"]')!
  expect(card.textContent).toContain(notice.title); expect(card.querySelector('script')).toBeNull()
  const button = [...card.querySelectorAll('button')].find(button => button.textContent === 'Continue in auto mode')!
  button.click()
  expect(actor.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'CLAUDE_TERMINAL_NOTICE', ownerId: 'owner', notice: { id: 'notice', revision: 'revision', sessionId: 'session', decision: 'continue' } }))
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, notice }, noticeAnswer: { id: 'notice', revision: 'revision', status: 'pending' } }); await nextTick()
  expect([...card.querySelectorAll('button')].every(button => button.disabled)).toBe(true)
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, notice }, noticeAnswer: { id: 'notice', revision: 'revision', status: 'error', problem: 'Native notice changed' } }); await nextTick()
  expect(card.querySelector('[role="alert"]')?.textContent).toBe('Native notice changed')
  ;[...card.querySelectorAll('button')].find(button => button.textContent === 'Cancel')!.click()
  expect(actor.send.mock.calls.at(-1)![0].notice.decision).toBe('interrupt')
})

it('keeps IDE onboarding nonblocking and addresses both Continue and Escape to the same native offer', async () => {
  const f = await fixture()
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, status: 'exited' } }); await nextTick()
  f.back.click(); await nextTick()
  const draft = document.createElement('textarea')
  draft.value = 'A draft in progress'
  f.root.prepend(draft)
  draft.focus()
  const notice = {
    id: 'ide-welcome', revision: 'welcome-revision', sessionId: 'session', kind: 'ide_onboarding',
    title: 'Welcome to Claude Code for VS Code', paragraphs: ['installed extension v2.1.302'],
    choices: [{ value: 'ide_welcome_dismiss', label: 'Continue' }],
  } satisfies ClaudeNativeNotice
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, notice } }); await nextTick()
  expect(document.activeElement).toBe(draft)
  const welcome = f.root.querySelector('[aria-label="Claude IDE welcome"]')!
  expect(welcome.querySelector('h3')?.textContent).toBe(notice.title)
  expect(welcome.textContent).toContain(notice.paragraphs[0])
  const button = welcome.querySelector('button')!
  button.focus()
  button.click()
  const expected = { type: 'CLAUDE_TERMINAL_NOTICE', ownerId: 'owner', notice: {
    id: notice.id, revision: notice.revision, sessionId: notice.sessionId, decision: 'ide_welcome_dismiss',
  } }
  expect(actor.send).toHaveBeenLastCalledWith(expect.objectContaining(expected))
  const beforeEscape = actor.send.mock.calls.length
  button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  expect(actor.send).toHaveBeenCalledTimes(beforeEscape + 1)
  expect(actor.send).toHaveBeenLastCalledWith(expect.objectContaining(expected))
  f.publish(f.snapshot); await nextTick()
  expect(welcome.isConnected).toBe(false)
  expect(draft.value).toBe('A draft in progress')
  await nextTick()
  expect(document.activeElement).toBe(draft)
})

it('withdraws Remote Control while composing and routes Escape to the original Dismiss choice', async () => {
  const draftEmpty = ref(false)
  const f = await fixture(undefined, () => draftEmpty.value)
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, status: 'exited' } }); await nextTick()
  f.back.click(); await nextTick()
  const notice = {
    id: 'remote', revision: 'revision', sessionId: 'session', kind: 'remote_callout', title: 'Remote Control',
    paragraphs: ['Original disclosure'], disabled: false,
    choices: [
      { value: 'remote_enable', label: 'Enable Remote Control', description: 'Original connection text' },
      { value: 'remote_dismiss', label: 'Never mind', description: 'Original dismissal text' },
    ],
  } satisfies ClaudeNativeNotice
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, notice } }); await nextTick()
  const panel = () => f.root.querySelector('[data-native-notice="remote_callout"]')
  expect(panel()).toBeNull()
  draftEmpty.value = true
  await nextTick()
  const enable = panel()!.querySelector<HTMLButtonElement>('[data-native-choice="remote_enable"]')!
  expect(panel()!.textContent).toContain('Original connection text')
  draftEmpty.value = false
  const before = actor.send.mock.calls.length
  enable.click()
  expect(actor.send.mock.calls.length).toBe(before)
  await nextTick()
  expect(panel()).toBeNull()
  draftEmpty.value = true
  await nextTick()
  panel()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  expect(actor.send).toHaveBeenLastCalledWith(expect.objectContaining({ notice: { id: 'remote', revision: 'revision', sessionId: 'session', decision: 'remote_dismiss' } }))
})

it('exposes a scoped cancel action before owner state exists and keeps retry disabled while cleanup is pending', async () => {
 const f=await fixture(),openingId=crypto.randomUUID();
 f.publish({opening:true,openingId,output:[]});await nextTick();expect(f.active).toHaveBeenLastCalledWith(false);
 const cancel=[...f.root.querySelectorAll('button')].find(button=>button.textContent==='Cancel startup')!;
 expect(cancel).toBeTruthy();cancel.click();await nextTick();expect(actor.send).toHaveBeenLastCalledWith(expect.objectContaining({type:'CLAUDE_TERMINAL_CANCEL_OPEN',openingId}));
 f.publish({opening:true,openingId,cancelling:true,output:[]});await nextTick();expect(cancel.disabled).toBe(true);expect(f.root.textContent).toContain('Cancelling native startup…');
 f.publish({opening:false,output:[],problem:'Native startup cancelled'});await nextTick();
 const retry=[...f.root.querySelectorAll('button')].find(button=>button.textContent?.includes('Use native interface'))!;expect(retry.disabled).toBe(false);expect(f.active).toHaveBeenLastCalledWith(false);
});


it('explains unexpected failure beside reopen in ordinary conversation, while preserving specific native problems', async () => {
  const f = await fixture()
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, status: 'error', tasks: [] } }); await nextTick()
  f.back.click(); await nextTick()
  expect(f.active).toHaveBeenLastCalledWith(false)
  expect(f.root.querySelector('[role="status"]')?.textContent).toBe('Claude Code disconnected unexpectedly. Reopen the native interface to continue this session.')
  const reopen = [...f.root.querySelectorAll('button')].find(button => button.textContent?.includes('Use native interface'))!
  expect(reopen.disabled).toBe(false)
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, status: 'error', problem: 'Original native failure detail' } }); await nextTick()
  expect(f.root.querySelector('[role="status"]')?.textContent).toBe('Original native failure detail')
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, status: 'exited' } }); await nextTick()
  expect(f.root.querySelector('[role="status"]')).toBeNull()
})

it('shows all native LSP choices in ordinary chat, retires the card and sends no on Escape', async () => {
  const f = await fixture()
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, status: 'exited' } }); await nextTick(); f.back.click(); await nextTick()
  const notice = { id: 'lsp', revision: 'revision', sessionId: 'session', kind: 'lsp_recommendation' as const, pluginName: 'Review', marketplaceName: 'Owned', fileExtension: '.review', title: 'LSP plugin recommendation', paragraphs: ['Plugin: <b>Review</b>'], choices: (['yes', 'no', 'never', 'disable'] as const).map(value => ({ value, label: value })) }
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, notice } }); await nextTick()
  const card = f.root.querySelector('[aria-label="Claude LSP recommendation"]')!
  expect(card.querySelector('b')).toBeNull()
  expect([...card.querySelectorAll('.native-notice__actions button')].map(button => button.textContent)).toEqual(['yes', 'no', 'never', 'disable'])
  const about = [...card.querySelectorAll('button')].find(button => button.textContent === 'About this plugin')!
  about.click(); await nextTick()
  await vi.waitFor(() => expect(document.body.querySelector('[aria-label="LSP plugin details"]')).not.toBeNull())
  const details = document.body.querySelector('[aria-label="LSP plugin details"]')!
  expect(details.getAttribute('aria-labelledby')).toBe(about.id)
  expect(details.textContent).toContain('<b>Review</b>'); expect(details.querySelector('b')).toBeNull()
  details.querySelector<HTMLButtonElement>('button[aria-label="Close plugin details"]')!.click(); await nextTick()
  expect(actor.send.mock.calls.filter(([event]) => event.type === 'CLAUDE_TERMINAL_NOTICE')).toHaveLength(0)
  for (const button of [...card.querySelectorAll('button')].filter(button => button !== about)) {
    button.click()
    expect(actor.send.mock.calls.at(-1)![0].notice).toEqual({ id: 'lsp', revision: 'revision', sessionId: 'session', decision: button.textContent })
  }
  card.querySelector('button')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  expect(actor.send.mock.calls.at(-1)![0].notice.decision).toBe('no')
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, notice: undefined } }); await nextTick()
  expect(f.root.querySelector('[aria-label="Claude LSP recommendation"]')).toBeNull()
})


it('shows original shell plugin choices in chat and uses defer for Escape without an LSP-only action', async () => {
  const f = await fixture()
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, status: 'exited' } }); await nextTick(); f.back.click(); await nextTick()
  const notice = { id: 'hint', revision: 'revision', sessionId: 'session', kind: 'plugin_hint' as const, pluginName: 'Review', marketplaceName: 'Official', sourceCommand: '/usr/bin/printf', title: 'Plugin recommendation', paragraphs: ['The command suggests installing a plugin.'], choices: (['yes', 'no', 'disable'] as const).map(value => ({ value, label: value })) }
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, notice } }); await nextTick()
  const card = f.root.querySelector('[aria-label="Claude plugin recommendation"]')!
  expect(card.textContent).toContain('Review · Official')
  const buttons = [...card.querySelectorAll<HTMLButtonElement>('.native-notice__actions button')]
  expect(buttons.map(button => button.textContent)).toEqual(['yes', 'no', 'disable'])
  for (const button of buttons) {
    button.click()
    expect(actor.send.mock.calls.at(-1)![0].notice).toEqual({ id: 'hint', revision: 'revision', sessionId: 'session', decision: button.textContent })
  }
  buttons[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  expect(actor.send.mock.calls.at(-1)![0].notice.decision).toBe('no')
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, notice: undefined } }); await nextTick()
  expect(f.root.querySelector('[aria-label="Claude plugin recommendation"]')).toBeNull()
})

it('shows native refusal text and exact retry/edit/cancel decisions without plugin details', async () => {
  const f = await fixture()
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, status: 'exited' } }); await nextTick(); f.back.click(); await nextTick()
  const notice = { id: 'refusal', revision: 'revision', sessionId: 'session', kind: 'refusal_fallback_prompt' as const, originalModel: 'Opus 5', fallbackModel: 'Opus 4.8', title: 'Session paused', paragraphs: ['Original <b>refusal</b> explanation'], choices: [{ value: 'retry_fallback' as const, label: 'Retry on Opus 4.8' }, { value: 'edit_prompt' as const, label: 'Edit prompt' }] }
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, notice } }); await nextTick()
  const card = f.root.querySelector('[aria-label="Claude model fallback"]')!
  expect(f.root.querySelector('.native-header')).toBeNull()
  expect(card.textContent).toContain('Original <b>refusal</b> explanation'); expect(card.querySelector('b')).toBeNull()
  expect(card.textContent).not.toContain('About this plugin')
  const buttons = [...card.querySelectorAll<HTMLButtonElement>('.native-notice__actions button')]
  expect(buttons.map(button => button.textContent)).toEqual(['Retry on Opus 4.8', 'Edit prompt', 'Cancel'])
  for (const [index, decision] of ['retry_fallback', 'edit_prompt', 'cancelled'].entries()) {
    buttons[index]!.click()
    expect(actor.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'CLAUDE_TERMINAL_NOTICE', notice: { id: notice.id, revision: notice.revision, sessionId: notice.sessionId, decision } }))
  }
  card.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  expect(actor.send).toHaveBeenLastCalledWith(expect.objectContaining({ notice: expect.objectContaining({ decision: 'cancelled' }) }))
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, notice }, noticeAnswer: { id: notice.id, status: 'pending', revision: notice.revision } }); await nextTick()
  expect(buttons.every(button => button.disabled)).toBe(true)
})

it('keeps a goal proposal nonblocking, routes native decisions and returns focus to the draft', async () => {
  const f = await fixture()
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, status: 'exited' } }); await nextTick(); f.back.click(); await nextTick()
  const draft = document.createElement('textarea')
  draft.value = 'A draft in progress'
  f.root.prepend(draft)
  draft.focus()
  draft.setSelectionRange(2, 7)
  const notice = { id: 'goal', revision: 'goal-revision', sessionId: 'session', kind: 'goal_proposal' as const, title: 'Claude proposes a goal', paragraphs: ['Finish this review', 'Claude continues with the current work while you decide.', 'Approving replaces the current goal: old goal'], choices: [{ value: 'goal_decline' as const, label: 'Not now' }, { value: 'goal_accept' as const, label: 'Set this goal' }] }
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, busy: true, notice } }); await nextTick()
  expect(document.activeElement).toBe(draft)
  const card = f.root.querySelector('[aria-label="Claude goal proposal"]')!
  expect(card.textContent).toContain('continues with the current work')
  expect(card.textContent).toContain('replaces the current goal')
  expect(f.active).toHaveBeenLastCalledWith(false)
  expect([...card.querySelectorAll('button')].map(button => button.textContent)).toEqual(['Not now', 'Set this goal'])
  const [decline, accept] = card.querySelectorAll<HTMLButtonElement>('button')
  decline!.focus()
  expect(document.activeElement).toBe(decline)
  decline!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  expect(actor.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'CLAUDE_TERMINAL_NOTICE', notice: { id: 'goal', revision: 'goal-revision', sessionId: 'session', decision: 'goal_decline' } }))
  accept!.click()
  expect(actor.send.mock.calls.at(-1)![0].notice.decision).toBe('goal_accept')
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, notice: undefined } }); await nextTick()
  expect(f.root.querySelector('[aria-label="Claude goal proposal"]')).toBeNull()
  await nextTick()
  expect(document.activeElement).toBe(draft)
  expect(draft.value).toBe('A draft in progress')
  expect([draft.selectionStart, draft.selectionEnd]).toEqual([2, 7])
})

it('shows native autocompact sizes and routes step/keep/dismiss without writing settings', async () => {
  const composerIdle = ref(false)
  const f = await fixture(undefined, () => composerIdle.value)
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, status: 'exited' } }); await nextTick(); f.back.click(); await nextTick()
  const notice = { id: 'offer', revision: 'offer-revision', sessionId: 'session', kind: 'autocompact_offer' as const, title: 'Autocompact sooner?', paragraphs: ['Original summary tradeoff', 'Will summarize on your next message'], selectedTokens: 400000, canPrevious: false, canNext: true, choices: [{ value: 'compact_keep' as const, label: 'Keep auto' }, { value: 'compact_accept' as const, label: 'Autocompact at 400k tokens' }] }
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, notice } }); await nextTick()
  expect(f.root.querySelector('[data-native-notice="autocompact_offer"]')).toBeNull()
  composerIdle.value = true
  await nextTick()
  const card = f.root.querySelector('[aria-label="Claude autocompact offer"]')!
  expect(card.textContent).toContain('Will summarize on your next message')
  expect(card.querySelector('[aria-label="Selected token limit"]')?.textContent).toContain('400,000')
  const buttons = [...card.querySelectorAll<HTMLButtonElement>('button')]
  expect(buttons.find(button => button.textContent === 'Smaller')!.disabled).toBe(true)
  buttons.find(button => button.textContent === 'Larger')!.click()
  expect(actor.send.mock.calls.at(-1)![0].notice.decision).toBe('compact_next')
  buttons.find(button => button.textContent === 'Keep auto')!.click()
  expect(actor.send.mock.calls.at(-1)![0].notice.decision).toBe('compact_keep')
  composerIdle.value = false
  const beforeHiddenClick = actor.send.mock.calls.length
  buttons.find(button => button.textContent === 'Keep auto')!.click()
  expect(actor.send.mock.calls.length).toBe(beforeHiddenClick)
  await nextTick()
  expect(card.isConnected).toBe(false)
  composerIdle.value = true
  await nextTick()
  const restored = f.root.querySelector('[data-native-notice="autocompact_offer"]')!
  restored.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  expect(actor.send.mock.calls.at(-1)![0].notice).toEqual({ id: 'offer', revision: 'offer-revision', sessionId: 'session', decision: 'compact_dismiss' })
})

it('refuses an old rendered managed-policy click when the owner already has a replacement review', async () => {
  const f = await fixture()
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, status: 'exited' } }); await nextTick(); f.back.click(); await nextTick()
  const notice = { id: 'policy', revision: 'old', sessionId: 'session', kind: 'managed_settings_security' as const, title: 'Managed settings require approval', paragraphs: ['Original policy', 'Changes', 'Advice', 'Risk'], paragraphsAnsi: ['Original policy', 'Changes', 'Advice', 'Risk'], preferredChoice: 'policy_reject' as const, choices: [{ value: 'policy_reject' as const, label: 'No, exit Claude Code' }, { value: 'policy_approve' as const, label: 'Yes, I trust these settings' }] }
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, notice } }); await nextTick()
  const button = document.querySelector<HTMLButtonElement>('[data-policy-decision="policy_approve"]')!
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, notice: { ...notice, revision: 'new' } } })
  const before = actor.send.mock.calls.length; button.click(); expect(actor.send.mock.calls.length).toBe(before)
  await nextTick(); document.querySelector<HTMLButtonElement>('[data-policy-decision="policy_approve"]')!.click()
  expect(actor.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'CLAUDE_TERMINAL_NOTICE', notice: { id: 'policy', revision: 'new', sessionId: 'session', decision: 'policy_approve' } }))
})

it('keeps managed-policy review available while the native console is selected', async () => {
  const f = await fixture()
  const notice = { id: 'policy', revision: 'current', sessionId: 'session', kind: 'managed_settings_security' as const, title: 'Managed settings require approval', paragraphs: ['Introduction', 'Changes', 'Advice', 'Risk'], paragraphsAnsi: ['Introduction', 'Changes', 'Advice', 'Risk'], preferredChoice: 'policy_reject' as const, choices: [{ value: 'policy_reject' as const, label: 'No, exit Claude Code' }, { value: 'policy_approve' as const, label: 'Yes, I trust these settings' }] }
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, notice } }); await nextTick()
  expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('Managed settings require approval')
  expect(f.active).toHaveBeenLastCalledWith(true)
})

it.each([true, false])('distinguishes a verified managed-policy exit from another code-one failure: %s', async nativeConfirmation => {
  const f = await fixture()
  const notice = { id: 'policy', revision: 'current', sessionId: 'session', kind: 'managed_settings_security' as const, title: 'Managed settings require approval', paragraphs: ['Introduction', 'Changes', 'Advice', 'Risk'], paragraphsAnsi: ['Introduction', 'Changes', 'Advice', 'Risk'], preferredChoice: 'policy_reject' as const, choices: [{ value: 'policy_reject' as const, label: 'No, exit Claude Code' }, { value: 'policy_approve' as const, label: 'Yes, I trust these settings' }] }
  f.publish({ ...f.snapshot, output: [{ sequence: 1, text: 'Managed settings were not approved; exiting without applying them.' }], state: { ...f.snapshot.state!, notice } }); await nextTick()
  document.querySelector<HTMLButtonElement>('[data-policy-decision="policy_reject"]')!.click()
  f.publish({ ...f.snapshot, output: [{ sequence: 1, text: 'Managed settings were not approved; exiting without applying them.' }, { sequence: 2, text: nativeConfirmation ? '\x1b[31mManaged settings were not approved;\nexiting without applying them.\x1b[0m' : 'Unrelated native failure' }], state: { ...f.snapshot.state!, status: 'error', exitCode: 1 } }); await nextTick()
  f.back.click(); await nextTick()
  expect(f.root.textContent).toContain(nativeConfirmation ? 'Claude Code closed because you declined the managed settings.' : 'Claude Code disconnected unexpectedly.')
  const replacement = { ...f.snapshot.state!, ownerId: 'replacement', status: 'error' as const, exitCode: 1 }
  f.publish({ ...f.snapshot, output: [{ sequence: 2, text: 'Managed settings were not approved; exiting without applying them.' }], state: replacement }); await nextTick()
  expect(f.root.textContent).toContain('Claude Code disconnected unexpectedly.')
})


it('keeps sandbox decisions tied to the displayed host and withdraws unavailable persistence', async () => {
  const f=await fixture()
  f.publish({...f.snapshot,state:{...f.snapshot.state!,status:'exited'}});await nextTick();f.back.click();await nextTick()
  const notice={id:'network',revision:'network-revision',sessionId:'session',kind:'sandbox_network_access' as const,title:'Network request outside of sandbox',paragraphs:['╌╌╌╌╌╌\nHost: <script>review.example</script>\n------','Allow this connection?'],choices:[{value:'sandbox_allow' as const,label:'Yes'},{value:'sandbox_remember' as const,label:'Remember original rule'},{value:'sandbox_deny' as const,label:'No'}]}
  f.publish({...f.snapshot,state:{...f.snapshot.state!,notice}});await nextTick()
  const card=f.root.querySelector('[aria-label="Claude sandbox network request"]')!;expect(card.querySelector('script')).toBeNull();expect(card.textContent).toContain('Host: <script>review.example</script>');expect(card.textContent).toContain('Allow this connection?');expect(card.textContent).not.toMatch(/╌{4}|-{4}/u)
  const [stale, remember]=card.querySelectorAll<HTMLButtonElement>('button')
  const count=actor.send.mock.calls.length
  const limited={...notice,choices:[notice.choices[0]!,notice.choices[2]!]}
  f.publish({...f.snapshot,state:{...f.snapshot.state!,notice:limited}})
  remember!.click();expect(actor.send.mock.calls.length).toBe(count);await nextTick()
  f.publish({...f.snapshot,state:{...f.snapshot.state!,notice:{...limited,revision:'replacement'}}})
  stale!.click();expect(actor.send.mock.calls.length).toBe(count);await nextTick()
  expect(card.querySelectorAll('button')).toHaveLength(2);card.querySelector<HTMLButtonElement>('button')!.click()
  expect(actor.send).toHaveBeenLastCalledWith(expect.objectContaining({type:'CLAUDE_TERMINAL_NOTICE',notice:{id:notice.id,revision:'replacement',sessionId:'session',decision:'sandbox_allow'}}))
  card.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));expect(actor.send.mock.calls.at(-1)![0].notice.decision).toBe('sandbox_cancel')
  const retiredButton=card.querySelector<HTMLButtonElement>('button')!
  Array.from(f.root.querySelectorAll('button')).find(button => button.textContent?.includes('Use native interface'))!.click()
  const afterOpen=actor.send.mock.calls.length
  retiredButton.click();expect(actor.send.mock.calls.length).toBe(afterOpen)
  await nextTick();expect(f.root.querySelector('[aria-label="Claude sandbox network request"]')).toBeNull()
})


const identity={id:'notice',revision:'old-revision',sessionId:'session',title:'Original native notice',paragraphs:['Original explanation']}
const ownedNoticeCases: { notice: ClaudeNativeNotice; button: string; decision: string }[] = [
 {notice:{...identity,kind:'chrome_install_upsell',preferredChoice:'chrome_not_now',choices:[{value:'chrome_install',label:'Install extension'},{value:'chrome_not_now',label:'Not now'},{value:'chrome_never',label:'Don’t ask again'}]},button:'Not now',decision:'chrome_not_now'},
 {notice:{...identity,kind:'chrome_install_setup',phase:'connected',installPageOpened:true,choices:[{value:'chrome_continue',label:'Continue with browser tools'},{value:'chrome_skip',label:'Continue without browser tools'}]},button:'Continue with browser tools',decision:'chrome_continue'},
 {notice:{...identity,kind:'auto_mode_server_fallback',helpUrl:'https://example.test/help'},button:'Continue in auto mode',decision:'continue'},
 {notice:{...identity,kind:'refusal_fallback_prompt',originalModel:'Original',fallbackModel:'Fallback',choices:[{value:'retry_fallback',label:'Retry'},{value:'edit_prompt',label:'Edit'}]},button:'Retry',decision:'retry_fallback'},
 {notice:{...identity,kind:'peer_inbound_approval',message:'First line\n<em>Second line</em>',choices:[{value:'peer_deny',label:'Deny'},{value:'peer_deliver',label:'Deliver this message to Claude'}]},button:'Deliver this message to Claude',decision:'peer_deliver'},
 {notice:{...identity,kind:'goal_proposal',choices:[{value:'goal_decline',label:'Not now'},{value:'goal_accept',label:'Set this goal'}]},button:'Set this goal',decision:'goal_accept'},
 {notice:{...identity,kind:'autocompact_offer',selectedTokens:400000,canPrevious:false,canNext:true,choices:[{value:'compact_keep',label:'Keep auto'},{value:'compact_accept',label:'Compact sooner'}]},button:'Larger',decision:'compact_next'},
 {notice:{...identity,kind:'plugin_hint',pluginName:'review',marketplaceName:'local',sourceCommand:'review',choices:[{value:'yes',label:'Install'},{value:'no',label:'Not now'},{value:'disable',label:'Disable'}]},button:'Install',decision:'yes'},
 {notice:{...identity,kind:'lsp_recommendation',pluginName:'review',marketplaceName:'local',fileExtension:'ts',choices:[{value:'yes',label:'Install'},{value:'no',label:'Not now'},{value:'never',label:'Never'},{value:'disable',label:'Disable'}]},button:'Install',decision:'yes'},
 {notice:{...identity,kind:'resume_return',choices:[{value:'resume_compact',label:'Resume from summary'},{value:'resume_continue',label:'Resume full session as-is'},{value:'resume_never',label:"Don't ask me again"}]},button:'Resume from summary',decision:'resume_compact'},
 {notice:{...identity,kind:'newer_model_offer',choices:[{value:'newer_keep',label:'Keep current model'},{value:'newer_accept',label:'Resume on newer model'}]},button:'Resume on newer model',decision:'newer_accept'},
 {notice:{...identity,kind:'cost_threshold',helpUrl:'https://code.claude.com/docs/en/costs',choices:[{value:'cost_acknowledge',label:'Got it'}]},button:'Got it',decision:'cost_acknowledge'},
 {notice:{...identity,kind:'cold_resume_quota',trigger:'idle',preferredChoice:'quota_new_conversation',choices:[{value:'quota_resume',label:'Resume'},{value:'quota_new_conversation',label:'Start a new conversation',description:'Original pointer disclosure'}]},button:'Resume',decision:'quota_resume'},
 {notice:{...identity,kind:'effort_medium_nudge',model:'claude-opus-5-5',warning:'Original effort warning',preferredChoice:'effort_decline',choices:[{value:'effort_decline',label:'Keep high'},{value:'effort_accept',label:'Use medium'}]},button:'Use medium',decision:'effort_accept'},
 {notice:{...identity,kind:'auto_default_nudge',preferredChoice:'auto_nudge_decline',choices:[{value:'auto_nudge_accept',label:'Make default'},{value:'auto_nudge_decline',label:'Keep current mode'}]},button:'Keep current mode',decision:'auto_nudge_decline'},
 {notice:{...identity,kind:'auto_mode_setup_review',choices:[{value:'auto_review_accept',label:'Save setup'},{value:'auto_review_decline',label:'Discard'}]},button:'Save setup',decision:'auto_review_accept'},
 {notice:{...identity,kind:'auto_mode_flagged_allow',phase:'review',rules:[],selectedValues:[],preferredChoice:'auto_rules_all',choices:[{value:'auto_rules_all',label:'Remove them all'},{value:'auto_rules_pick',label:'Pick which to remove'},{value:'auto_rules_leave',label:'Leave them'}]},button:'Pick which to remove',decision:'auto_rules_pick'},
 {notice:{...identity,kind:'auto_mode_flagged_allow',phase:'pick',rules:[{value:'Bash(*)',label:'Original Bash(*)'}],selectedValues:[],choices:[{value:'auto_rules_submit',label:'Remove selected'}]},button:'Remove selected',decision:'auto_rules_submit'},
 {notice:{...identity,kind:'computer_use_approval',phase:'apps',preferredChoice:'computer_deny',choices:[{value:'computer_deny',label:'Deny'},{value:'computer_allow',label:'Allow for this session (1 app)'}]},button:'Deny',decision:'computer_deny'},
 {notice:{...identity,kind:'computer_use_approval',phase:'os_permissions',choices:[{value:'computer_accessibility',label:'Open Accessibility'},{value:'computer_retry',label:'Try again'}]},button:'Open Accessibility',decision:'computer_accessibility'},
 {notice:{...identity,kind:'permission_browser',toolName:'mcp__claude-in-chrome__navigate',requestId:'browser-tool',choices:[{value:'browser_allow',label:'Allow'},{value:'browser_domain',label:'Allow domain for this session'},{value:'browser_deny',label:'Deny'}]},button:'Allow',decision:'browser_allow'},
]
it.each(ownedNoticeCases)('does not retarget a displayed $notice.kind click or Escape to a replacement',async({notice,button,decision})=>{
 const f=await fixture(undefined, () => true);f.publish({...f.snapshot,state:{...f.snapshot.state!,status:'exited'}});await nextTick();f.back.click();await nextTick()
 f.publish({...f.snapshot,state:{...f.snapshot.state!,notice}});await nextTick()
 const card=f.root.querySelector('[data-native-notice]')!,stale=[...card.querySelectorAll<HTMLButtonElement>('button')].find(node=>node.textContent===button)!
 expect(stale).toBeTruthy()
 f.publish({...f.snapshot,state:{...f.snapshot.state!,notice:{...notice,revision:'replacement'}}})
 const count=actor.send.mock.calls.length;stale.click();card.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));expect(actor.send.mock.calls.length).toBe(count)
 await nextTick()
 const fresh=[...f.root.querySelectorAll<HTMLButtonElement>('[data-native-notice] button')].find(node=>node.textContent===button)!
 fresh.click();expect(actor.send).toHaveBeenLastCalledWith(expect.objectContaining({ownerId:'owner',notice:{id:notice.id,revision:'replacement',sessionId:notice.sessionId,decision}}))
})
it('does not transfer notice consent between owners with an unchanged replayed notice',async()=>{
 const f=await fixture(),notice=ownedNoticeCases.find(row=>row.notice.kind==='auto_mode_server_fallback')!.notice
 f.publish({...f.snapshot,state:{...f.snapshot.state!,status:'exited'}});await nextTick();f.back.click();await nextTick();f.publish({...f.snapshot,state:{...f.snapshot.state!,notice}});await nextTick()
 const card=f.root.querySelector('[data-native-notice]')!,stale=[...card.querySelectorAll<HTMLButtonElement>('button')].find(node=>node.textContent==='Continue in auto mode')!
 f.publish({...f.snapshot,state:{...f.snapshot.state!,ownerId:'replacement-owner',notice}})
 const count=actor.send.mock.calls.length;stale.click();expect(actor.send.mock.calls.length).toBe(count)
})

it('keeps keyboard focus when the same autocompact dialog publishes a fresh size revision',async()=>{
 const f=await fixture(undefined, () => true),notice=ownedNoticeCases.find(row=>row.notice.kind==='autocompact_offer')!.notice
 f.publish({...f.snapshot,state:{...f.snapshot.state!,status:'exited'}});await nextTick();f.back.click();await nextTick();f.publish({...f.snapshot,state:{...f.snapshot.state!,notice}});await nextTick()
 const larger=[...f.root.querySelectorAll<HTMLButtonElement>('[data-native-notice] button')].find(button=>button.textContent==='Larger')!;larger.focus();expect(document.activeElement).toBe(larger)
 f.publish({...f.snapshot,state:{...f.snapshot.state!,notice:{...notice,revision:'fresh-size'}}});await nextTick()
 expect(document.activeElement).toBe(larger);expect(larger.isConnected).toBe(true)
 larger.click();expect(actor.send.mock.calls.at(-1)![0].notice).toEqual({id:notice.id,revision:'fresh-size',sessionId:notice.sessionId,decision:'compact_next'})
})

it('keeps left-arrow decisions bound to the rendered native owner and revision', async () => {
  const root = document.createElement('div'); document.body.append(root)
  app = createApp({ render: () => h(ClaudeNativeSession, { threadId: 'thread', busy: false }) }); app.mount(root)
  const mount = actor.send.mock.calls.find(([event]) => event.type === 'CLAUDE_TERMINAL_MOUNT')![0]
  const notice: ClaudeNativeNotice = { kind: 'left_arrow_confirm', id: 'dialog', revision: 'revision', sessionId: 'session', title: 'Background this session?', paragraphs: ['The original running reviewer restarts.'], preferredChoice: 'background_confirm', choices: [{ value: 'background_stay', label: 'Stay' }, { value: 'background_confirm', label: 'Background anyway' }] }
  const publish = (ownerId: string, revision = 'revision') => { state.value = { context: { nativeTerminalViews: { [mount.mountId]: { opening: false, output: [], state: { ownerId, sessionId: 'session', cwd: '/fixture', status: 'live', busy: false, tasks: [], view: { kind: 'main', revision: 1 }, notice: { ...notice, revision } } } } } } }
  publish('owner-a'); await nextTick()
  const oldButton = Array.from(root.querySelectorAll('button')).find(button => button.textContent === 'Background anyway')!
  await vi.waitFor(() => expect(document.activeElement).toBe(oldButton))
  publish('owner-b'); await nextTick(); actor.send.mockClear(); oldButton.click()
  expect(actor.send).not.toHaveBeenCalled()
  const oldRevisionButton = Array.from(root.querySelectorAll('button')).find(button => button.textContent === 'Background anyway')!
  publish('owner-b', 'new-revision'); await nextTick(); oldRevisionButton.click(); expect(actor.send).not.toHaveBeenCalled()
  const dialog = root.querySelector('[role="dialog"]')!; dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  expect(actor.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'CLAUDE_TERMINAL_NOTICE', ownerId: 'owner-b', notice: { id: 'dialog', revision: 'new-revision', sessionId: 'session', decision: 'background_stay' } }))
})

it('keeps the parent interface action in the background card bound to this mounted owner',async()=>{
 const f=await fixture({sessionId:'session',continuedInSessionId:'child',timestamp:'2026-10-30T16:30:00Z'})
 f.publish({...f.snapshot,state:{...f.snapshot.state!,status:'exited'}});await nextTick();f.back.click();await nextTick()
 expect(f.root.querySelector('.native-console')).toBeNull()
 const open=f.root.querySelector<HTMLButtonElement>('[aria-label="Background Claude session"] [aria-label="Use native interface"]')!
 expect(open).not.toBeNull();expect(f.root.querySelectorAll('[aria-label="Use native interface"]')).toHaveLength(1)
 f.publish({...f.snapshot,state:{...f.snapshot.state!,view:{kind:'main',revision:3}}});await nextTick();open.click();await nextTick()
 expect(actor.send).toHaveBeenLastCalledWith({type:'CLAUDE_TERMINAL_OPEN',threadId:'thread',mountId:f.mount.mountId})
 Array.from(f.root.querySelectorAll('button')).find(button=>button.textContent==='Stop session')!.click()
 expect(actor.send).toHaveBeenLastCalledWith({type:'CLAUDE_TERMINAL_CLOSE',threadId:'thread',mountId:f.mount.mountId,ownerId:'owner'})
})

it('retains parent startup cancellation and refusal feedback beside background controls',async()=>{
 const f=await fixture({sessionId:'session',continuedInSessionId:'child',timestamp:'2026-10-30T16:30:00Z'}),openingId=crypto.randomUUID()
 f.publish({opening:true,openingId,output:[]});await nextTick()
 expect(f.root.querySelector('.native-console')).toBeNull();expect(f.root.textContent).toContain('Opening native interface…')
 Array.from(f.root.querySelectorAll('button')).find(button=>button.textContent==='Cancel startup')!.click()
 expect(actor.send).toHaveBeenLastCalledWith({type:'CLAUDE_TERMINAL_CANCEL_OPEN',threadId:'thread',mountId:f.mount.mountId,openingId})
 f.publish({opening:false,output:[],problem:'Original parent startup refusal'});await nextTick()
 expect(f.root.querySelector('.native-launch__actions')?.textContent).toContain('Original parent startup refusal')
 expect(f.root.querySelector('.native-console')).toBeNull()
})

it.each(['escape', 'button'])('dismisses the current resume offer through its captured native owner using %s', async method => {
 const f=await fixture(),notice=ownedNoticeCases.find(row=>row.notice.kind==='resume_return')!.notice
 f.publish({...f.snapshot,state:{...f.snapshot.state!,status:'exited'}});await nextTick();f.back.click();await nextTick()
 f.root.querySelector<HTMLButtonElement>('button')!.focus()
 f.publish({...f.snapshot,state:{...f.snapshot.state!,notice}});await nextTick();actor.send.mockClear()
 const card=f.root.querySelector('[data-native-notice="resume_return"]')!
 await vi.waitFor(()=>expect(document.activeElement).toBe(card.querySelector('button')))
 if(method==='escape')card.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))
 else [...card.querySelectorAll<HTMLButtonElement>('button')].find(button=>button.textContent==='Not now')!.click()
 expect(actor.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ownerId:'owner',notice:{id:notice.id,revision:notice.revision,sessionId:notice.sessionId,decision:'resume_dismiss'}}))
})

it('cycles only the original resume choices with unmodified arrows', async () => {
 const f = await fixture()
 const notice = ownedNoticeCases.find(row => row.notice.kind === 'resume_return')!.notice
 f.publish({...f.snapshot, state:{...f.snapshot.state!,status:'exited'}})
 await nextTick(); f.back.click(); await nextTick()
 f.root.querySelector<HTMLButtonElement>('button')!.focus()
 f.publish({...f.snapshot, state:{...f.snapshot.state!,notice}})
 await nextTick()
 const card = f.root.querySelector('[data-native-notice="resume_return"]')!
 const choices = [...card.querySelectorAll<HTMLButtonElement>('button[data-native-choice]')]
 const [summary, continueSession, never] = choices
 await nextTick()
 expect(document.activeElement).toBe(summary)
 actor.send.mockClear()
 const arrow = (key: string, modifiers: KeyboardEventInit = {}) => document.activeElement!.dispatchEvent(
  new KeyboardEvent('keydown', {key, bubbles:true, cancelable:true, ...modifiers}),
 )
 expect(arrow('ArrowUp')).toBe(false)
 expect(document.activeElement).toBe(never)
 expect(arrow('ArrowDown')).toBe(false)
 expect(document.activeElement).toBe(summary)
 expect(arrow('ArrowDown', {shiftKey:true})).toBe(true)
 expect(document.activeElement).toBe(summary)
 expect(arrow('ArrowDown')).toBe(false)
 expect(document.activeElement).toBe(continueSession)
 expect(actor.send).not.toHaveBeenCalled()
 continueSession!.click()
 expect(actor.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
  ownerId:'owner',notice:{id:notice.id,revision:notice.revision,sessionId:notice.sessionId,decision:'resume_continue'},
 }))
})

it.each([false, true])('restores resume-offer focus only while its owner remains current (replacement=%s)', async replacement => {
 const f=await fixture(),notice=ownedNoticeCases.find(row=>row.notice.kind==='resume_return')!.notice
 f.publish({...f.snapshot,state:{...f.snapshot.state!,status:'exited'}});await nextTick();f.back.click();await nextTick()
 const previous=document.createElement('input');f.root.append(previous);previous.focus()
 f.publish({...f.snapshot,state:{...f.snapshot.state!,notice}});await nextTick()
 await vi.waitFor(()=>expect(document.activeElement).toBe(f.root.querySelector('[data-native-notice="resume_return"] button')))
 f.publish({...f.snapshot,state:{...f.snapshot.state!,notice:undefined,...(replacement?{ownerId:'new-owner'}:{})}})
 await nextTick();await nextTick()
 if(replacement)expect(document.activeElement).not.toBe(previous)
 else expect(document.activeElement).toBe(previous)
})

it.each(['escape', 'button'])('dismisses a newer-model offer with captured native ownership using %s', async method => {
 const f=await fixture(),notice=ownedNoticeCases.find(row=>row.notice.kind==='newer_model_offer')!.notice
 f.publish({...f.snapshot,state:{...f.snapshot.state!,status:'exited'}});await nextTick();f.back.click();await nextTick()
 f.root.querySelector<HTMLButtonElement>('button')!.focus()
 f.publish({...f.snapshot,state:{...f.snapshot.state!,notice}});await nextTick();actor.send.mockClear()
 const card=f.root.querySelector('[data-native-notice="newer_model_offer"]')!
 await vi.waitFor(()=>expect(document.activeElement?.textContent).toBe('Keep current model'))
 if(method==='escape')card.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))
 else [...card.querySelectorAll<HTMLButtonElement>('button')].find(button=>button.textContent==='Not now')!.click()
 expect(actor.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ownerId:'owner',notice:{id:notice.id,revision:notice.revision,sessionId:notice.sessionId,decision:'newer_dismiss'}}))
})

it.each(['idle','resume','none'])('keeps native quota focus semantics for %s',async mode=>{
 const f=await fixture(),base=ownedNoticeCases.find(row=>row.notice.kind==='cold_resume_quota')!.notice
 if(base.kind!=='cold_resume_quota')throw Error('Quota fixture kind')
 const notice={...base,trigger:mode==='idle'?'idle' as const:'resume' as const,preferredChoice:mode==='none'?undefined:base.preferredChoice}
 f.publish({...f.snapshot,state:{...f.snapshot.state!,status:'exited'}});await nextTick();f.back.click();await nextTick()
 const previous=document.createElement('input');f.root.append(previous);previous.focus()
 f.publish({...f.snapshot,state:{...f.snapshot.state!,notice}});await nextTick();await nextTick()
 const card=f.root.querySelector('[data-native-notice="cold_resume_quota"]')!
 expect(card.textContent).toContain('Original pointer disclosure')
 if(mode==='resume')await vi.waitFor(()=>expect(document.activeElement?.getAttribute('data-native-choice')).toBe('quota_new_conversation'))
 else expect(document.activeElement).toBe(previous)
 actor.send.mockClear();card.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))
 expect(actor.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ownerId:'owner',notice:{id:notice.id,revision:notice.revision,sessionId:notice.sessionId,decision:'quota_dismiss'}}))
})

it('shows an inline model offer without taking focus, inventing buttons or answering Escape', async () => {
  const f = await fixture()
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, status: 'exited' } }); await nextTick(); f.back.click(); await nextTick()
  const input = document.createElement('input'); input.value = 'Retained draft'; document.body.append(input); input.focus()
  const notice = { id: 'newer-model-offer', revision: 'source-one', sessionId: 'session', kind: 'newer_model_inline' as const, title: '', paragraphs: ['New model · ctrl+y <script>'], ansi: 'New model · \u001b[35mctrl+y\u001b[0m <script>' }
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, view: { kind: 'main', revision: 3 }, notice } }); await nextTick()
  const inline = f.root.querySelector('[aria-label="Claude model offer"]')!
  expect(inline.textContent).toContain('ctrl+y <script>'); expect(inline.querySelector('script')).toBeNull()
  expect(inline.querySelector('button')).toBeNull(); expect(inline.getAttribute('role')).toBe('status')
  expect(document.activeElement).toBe(input); expect(input.value).toBe('Retained draft')
  inline.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  expect(actor.send.mock.calls.filter(([event]) => event.type === 'CLAUDE_TERMINAL_NOTICE')).toHaveLength(0)
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, notice: undefined } }); await nextTick()
  expect(f.root.querySelector('[aria-label="Claude model offer"]')).toBeNull(); expect(document.activeElement).toBe(input)
})


it('waits for Stop acknowledgement before returning and never backgrounds the retiring owner', async () => {
  const f = await fixture()
  const stop = [...f.root.querySelectorAll('button')].find(button => button.textContent === 'Stop session')!
  actor.send.mockClear(); stop.click(); await nextTick()
  expect(stop.disabled).toBe(true); expect(stop.textContent).toBe('Stopping…'); expect(f.back.disabled).toBe(true)
  stop.click(); f.back.click(); await nextTick()
  expect(actor.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: 'CLAUDE_TERMINAL_CLOSE', ownerId: 'owner' }))
  f.publish({ ...f.snapshot, stop: { ownerId: 'owner', revision: 1, status: 'done' } }); await nextTick(); expect(f.back.disabled).toBe(true)
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, status: 'exited' } }); await nextTick()
  expect(f.back.disabled).toBe(false); f.back.click(); await nextTick()
  expect(f.active).toHaveBeenLastCalledWith(false)
  expect(actor.send.mock.calls.some(([event]) => event.type === 'CLAUDE_TERMINAL_TASK')).toBe(false)
})

it('allows retry and return after the original Stop reports an error', async () => {
  const f = await fixture()
  const stop = [...f.root.querySelectorAll('button')].find(button => button.textContent === 'Stop session')!
  stop.click(); await nextTick()
  f.publish({ ...f.snapshot, stop: { ownerId: 'owner', revision: 1, status: 'error' }, problem: 'Native session could not stop' }); await nextTick()
  expect(stop.disabled).toBe(false); expect(stop.textContent).toBe('Stop session'); expect(f.back.disabled).toBe(false)
  stop.click(); await nextTick(); expect(stop.disabled).toBe(true)
  f.publish({ ...f.snapshot, stop: { ownerId: 'owner', revision: 2, status: 'error' }, problem: 'Native session could not stop' }); await nextTick()
  expect(stop.disabled).toBe(false); expect(f.back.disabled).toBe(false)
})

it('retires Stop intent when another native owner replaces it', async () => {
  const f = await fixture()
  const stop = [...f.root.querySelectorAll('button')].find(button => button.textContent === 'Stop session')!
  stop.click(); await nextTick()
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, ownerId: 'replacement' } }); await nextTick()
  expect(stop.disabled).toBe(false); expect(f.back.disabled).toBe(false)
  actor.send.mockClear(); stop.click(); await nextTick()
  expect(actor.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: 'CLAUDE_TERMINAL_CLOSE', ownerId: 'replacement' }))
})

it('renders the original browser request literally and retains exact Cancel, pending and policy-withdrawn choices',async()=>{
 const f=await fixture(),base=ownedNoticeCases.find(row=>row.notice.kind==='permission_browser')!.notice
 if(base.kind!=='permission_browser')throw Error('Missing browser fixture')
 f.publish({...f.snapshot,state:{...f.snapshot.state!,status:'exited'}});await nextTick();f.back.click();await nextTick()
 const notice={...base,title:'Chrome request <script>',paragraphs:['[withheld URL]','Original grant notice']}
 f.publish({...f.snapshot,state:{...f.snapshot.state!,notice}});await nextTick()
 const card=f.root.querySelector('[aria-label="Claude browser permission"]')!;expect(card.querySelector('script')).toBeNull();expect(card.textContent).toContain(notice.title);expect(card.textContent).toContain('[withheld URL]')
 card.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));expect(actor.send.mock.calls.at(-1)![0].notice).toEqual({id:notice.id,revision:notice.revision,sessionId:notice.sessionId,decision:'browser_cancel'})
 f.publish({...f.snapshot,state:{...f.snapshot.state!,notice},noticeAnswer:{id:notice.id,revision:notice.revision,status:'pending'}});await nextTick();expect([...card.querySelectorAll('button')].every(button=>button.disabled)).toBe(true)
 f.publish({...f.snapshot,state:{...f.snapshot.state!,notice:{...notice,revision:'policy-replacement',choices:notice.choices.filter(choice=>choice.value!=='browser_domain')}}});await nextTick();expect(card.textContent).not.toContain('Allow domain for this session')
 card.querySelector<HTMLButtonElement>('button')!.click();expect(actor.send.mock.calls.at(-1)![0].notice.revision).toBe('policy-replacement')
})

it('shows native Chrome setup descriptions and withdraws phase-specific actions without retargeting them',async()=>{
 const f=await fixture(),base=ownedNoticeCases.find(row=>row.notice.kind==='chrome_install_setup')!.notice
 if(base.kind!=='chrome_install_setup')throw Error('Missing Chrome setup fixture')
 f.publish({...f.snapshot,state:{...f.snapshot.state!,status:'exited'}});await nextTick();f.back.click();await nextTick()
 f.publish({...f.snapshot,state:{...f.snapshot.state!,notice:{...base,title:'Original connection status',paragraphs:['Native phase explanation'],choices:base.choices.map(choice=>({...choice,description:'Original browser setup description'}))}}});await nextTick()
 const panel=f.root.querySelector('[aria-label="Claude browser setup"]')!;expect(panel.textContent).toContain('Original browser setup description')
 const old=panel.querySelector<HTMLButtonElement>('[data-native-choice="chrome_continue"]')!
 f.publish({...f.snapshot,state:{...f.snapshot.state!,notice:{...base,revision:'failed-phase',phase:'failed',choices:[{value:'chrome_skip',label:'Continue without browser tools'}]}}})
 const count=actor.send.mock.calls.length;old.click();expect(actor.send.mock.calls.length).toBe(count);await nextTick()
 expect(f.root.querySelector('[data-native-choice="chrome_continue"]')).toBeNull()
 f.root.querySelector('[aria-label="Claude browser setup"]')!.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))
 expect(actor.send).toHaveBeenLastCalledWith(expect.objectContaining({notice:expect.objectContaining({revision:'failed-phase',decision:'chrome_cancel'})}))
})

it('preserves native computer consent warnings, deny focus and OS phase ownership',async()=>{
 const focus=vi.spyOn(document,'hasFocus').mockReturnValue(true)
 try{
  const f=await fixture(),base=ownedNoticeCases.find(row=>row.notice.kind==='computer_use_approval'&&row.notice.phase==='apps')!.notice
  if(base.kind!=='computer_use_approval')throw Error('Missing computer consent fixture')
  f.publish({...f.snapshot,state:{...f.snapshot.state!,status:'exited'}});await nextTick();f.back.click();await nextTick()
  const notice={...base,title:'Computer consent <script>',paragraphs:['Hidden apps are not included.','Clipboard access requested.']}
  f.publish({...f.snapshot,state:{...f.snapshot.state!,notice}});await nextTick();await nextTick()
  const card=f.root.querySelector<HTMLElement>('[aria-label="Claude computer permission"]')!;expect(card.getAttribute('role')).toBe('dialog');expect(card.querySelector('script')).toBeNull();expect(card.textContent).toContain('Hidden apps are not included.');expect(document.activeElement?.textContent).toBe('Deny')
  const stale=[...card.querySelectorAll<HTMLButtonElement>('button')].find(button=>button.textContent==='Allow for this session (1 app)')!
  f.publish({...f.snapshot,state:{...f.snapshot.state!,notice},noticeAnswer:{id:notice.id,revision:notice.revision,status:'pending'}});await nextTick();expect([...card.querySelectorAll('button')].every(button=>button.disabled)).toBe(true)
  const os={...notice,revision:'os-phase',phase:'os_permissions' as const,preferredChoice:undefined,choices:[{value:'computer_retry' as const,label:'Try again'}]}
  f.publish({...f.snapshot,state:{...f.snapshot.state!,notice:os}})
  actor.send.mockClear();stale.click();expect(actor.send).not.toHaveBeenCalled();await nextTick();expect(card.textContent).not.toContain('Allow for this session');expect(card.textContent).toContain('Try again')
  card.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));expect(actor.send.mock.calls.at(-1)![0].notice).toEqual({id:os.id,revision:'os-phase',sessionId:os.sessionId,decision:'computer_cancel'})
 }finally{focus.mockRestore()}
})

it('keeps native rule selection, phase focus and original return focus without stale checkbox consent',async()=>{
 const focus=vi.spyOn(document,'hasFocus').mockReturnValue(true)
 try{
  const f=await fixture(),base=ownedNoticeCases.find(row=>row.notice.kind==='auto_mode_flagged_allow'&&row.notice.phase==='review')!.notice
  if(base.kind!=='auto_mode_flagged_allow')throw Error('Missing native rule review')
  f.publish({...f.snapshot,state:{...f.snapshot.state!,status:'exited'}});await nextTick();f.back.click();await nextTick()
  const previous=document.createElement('input');f.root.append(previous);previous.focus()
  f.publish({...f.snapshot,state:{...f.snapshot.state!,notice:base}});await nextTick();await nextTick()
  const card=f.root.querySelector<HTMLElement>('[aria-label="Claude auto-mode review"]')!;expect(document.activeElement?.textContent).toBe('Remove them all')
  const pick={...base,revision:'picker',phase:'pick' as const,preferredChoice:undefined,rules:[{value:'Bash(*)',label:'Bash(*) <script>'},{value:'Read(**)',label:'Read(**)'}],selectedValues:['Read(**)'],choices:[{value:'auto_rules_submit' as const,label:'Remove selected'}]}
  f.publish({...f.snapshot,state:{...f.snapshot.state!,notice:pick}});await nextTick();await nextTick()
  const inputs=[...card.querySelectorAll<HTMLInputElement>('input[type=checkbox]')];expect(inputs.map(input=>input.checked)).toEqual([false,true]);expect(document.activeElement).toBe(inputs[0]);expect(card.querySelector('script')).toBeNull()
  actor.send.mockClear();inputs[0]!.click();expect(actor.send).toHaveBeenLastCalledWith(expect.objectContaining({ownerId:'owner',notice:{id:pick.id,revision:'picker',sessionId:pick.sessionId,decision:'auto_rules_select',selectedValues:['Read(**)','Bash(*)']}}))
  f.publish({...f.snapshot,state:{...f.snapshot.state!,notice:pick},noticeAnswer:{id:pick.id,revision:pick.revision,status:'pending'}});await nextTick();expect(card.querySelector<HTMLFieldSetElement>('fieldset')!.disabled).toBe(true);expect(card.querySelector('[role=status]')?.textContent).toBe('Waiting for Claude…');expect([...card.querySelectorAll('button')].every(button=>button.disabled)).toBe(true)
  f.publish({...f.snapshot,state:{...f.snapshot.state!,notice:pick},noticeAnswer:{id:pick.id,revision:pick.revision,status:'error',problem:'Native UI request timed out'}});await nextTick();expect(card.querySelector('[role=alert]')?.textContent).toBe('Claude has not responded yet. You can retry or open the native interface.');
  f.publish({...f.snapshot,state:{...f.snapshot.state!,notice:{...pick,revision:'fresh-selection',selectedValues:['Bash(*)']}}});actor.send.mockClear();inputs[1]!.dispatchEvent(new Event('change',{bubbles:true}));expect(actor.send).not.toHaveBeenCalled();await nextTick();expect([...card.querySelectorAll<HTMLInputElement>('input')].map(input=>input.checked)).toEqual([true,false])
  card.querySelector<HTMLButtonElement>('button')!.focus();f.publish({...f.snapshot,state:{...f.snapshot.state!,notice:undefined}});await nextTick();await nextTick();expect(document.activeElement).toBe(previous)
 }finally{focus.mockRestore()}
})

it('keeps original effort warning/default focus, grace errors and native decline on Escape',async()=>{
 const focus=vi.spyOn(document,'hasFocus').mockReturnValue(true)
 try{
  const f=await fixture(),base=ownedNoticeCases.find(row=>row.notice.kind==='effort_medium_nudge')!.notice
  if(base.kind!=='effort_medium_nudge')throw Error('Missing effort preference fixture')
  f.publish({...f.snapshot,state:{...f.snapshot.state!,status:'exited'}});await nextTick();f.back.click();await nextTick();f.publish({...f.snapshot,state:{...f.snapshot.state!,notice:base}});await nextTick();await nextTick()
  const card=f.root.querySelector<HTMLElement>('[aria-label="Claude effort preference"]')!;expect(card.querySelector('[role=note]')?.textContent).toBe(base.warning);expect(document.activeElement?.textContent).toBe('Keep high')
  f.publish({...f.snapshot,state:{...f.snapshot.state!,notice:base},noticeAnswer:{id:base.id,revision:base.revision,status:'pending'}});await nextTick();expect(card.querySelector('[role=status]')?.textContent).toBe('Waiting for Claude…');expect([...card.querySelectorAll('button')].every(button=>button.disabled)).toBe(true)
  f.publish({...f.snapshot,state:{...f.snapshot.state!,notice:base},noticeAnswer:{id:base.id,revision:base.revision,status:'error',problem:'Native effort preference is not ready for input'}});await nextTick();expect(card.querySelector('[role=alert]')?.textContent).toContain('not ready for input');card.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));expect(actor.send.mock.calls.at(-1)![0].notice).toEqual({id:base.id,revision:base.revision,sessionId:base.sessionId,decision:'effort_decline'})
 }finally{focus.mockRestore()}
})

it('shows native effort failure/success literally without making the outcome actionable',async()=>{
 const f=await fixture();f.publish({...f.snapshot,state:{...f.snapshot.state!,status:'exited'}});await nextTick();f.back.click();await nextTick()
 const notice={...identity,kind:'effort_preference_result' as const,severity:'warning' as const,paragraphs:['Nothing changed <script>']}
 f.publish({...f.snapshot,state:{...f.snapshot.state!,notice}});await nextTick();const result=f.root.querySelector('[aria-label="Claude effort result"]')!;expect(result.getAttribute('role')).toBe('alert');expect(result.textContent).toContain('Nothing changed <script>');expect(result.querySelector('button,script')).toBeNull();expect(f.root.querySelector('[data-native-notice]')).toBeNull()
 f.publish({...f.snapshot,state:{...f.snapshot.state!,notice:{...notice,severity:'feedback',paragraphs:['Original effort saved']}}});await nextTick();expect(result.getAttribute('role')).toBe('status');expect(result.textContent).toBe('Original effort saved')
 f.publish({...f.snapshot,state:{...f.snapshot.state!,notice:undefined}});await nextTick();expect(f.root.querySelector('[aria-label="Claude effort result"]')).toBeNull()
})

it('mounts credit consent as a distinct composer form and fences stale rendered choices',async()=>{
 const f=await fixture()
 f.publish({...f.snapshot,state:{...f.snapshot.state!,status:'exited'}});await nextTick();f.back.click();await nextTick()
 const notice:Extract<ClaudeNativeNotice,{kind:'fable_overage_consent_prompt'}>={id:'credit-dialog',revision:crypto.randomUUID(),sessionId:crypto.randomUUID(),kind:'fable_overage_consent_prompt',title:'Usage credits',paragraphs:[],snapshot:{revision:'a'.repeat(64),rows:[],editor:{kind:'choice',revision:'a'.repeat(64),title:'Original usage credits',disabled:false,options:[{value:'confirm',label:'Original choice',disabled:false}]}}}
 f.publish({...f.snapshot,state:{...f.snapshot.state!,notice}});await nextTick();await nextTick()
 const card=f.root.querySelector('[aria-label="Claude Code usage credits"]')!;expect(card).not.toBeNull();expect(card.textContent).not.toContain('0 settings')
 const old=[...card.querySelectorAll('button')].find(button=>button.textContent==='Original choice')!
 const editor=notice.snapshot.editor;if(editor?.kind!=='choice')throw Error('wrong fixture')
 f.publish({...f.snapshot,state:{...f.snapshot.state!,notice:{...notice,snapshot:{...notice.snapshot,revision:'b'.repeat(64),editor:{...editor,revision:'b'.repeat(64),options:[{value:'confirm',label:'New native stage',disabled:false}]}}}}})
 actor.send.mockClear();old.click();expect(actor.send).not.toHaveBeenCalled();await nextTick();await nextTick()
 actor.send.mockClear();const current=[...f.root.querySelectorAll('button')].find(button=>button.textContent==='New native stage')!;current.click()
 expect(actor.send).toHaveBeenLastCalledWith(expect.objectContaining({ownerId:'owner',notice:expect.objectContaining({decision:'credit',credit:expect.objectContaining({operation:expect.objectContaining({revision:'b'.repeat(64),command:{action:'select',value:'confirm'}})})})}))
 f.publish({...f.snapshot,state:{...f.snapshot.state!,notice:{id:'fable-consent-result',revision:crypto.randomUUID(),sessionId:notice.sessionId,kind:'credit_consent_result',severity:'feedback',links:[],title:'Usage credits',paragraphs:['Original native credit feedback']}}});await nextTick()
 expect(f.root.querySelector('[aria-label="Claude usage credit result"]')?.textContent).toContain('Original native credit feedback');expect(f.root.querySelector('[aria-label="Claude Code usage credits"]')).toBeNull()
})

it('keeps external credit feedback exact and opens its native URL through normal app navigation',async()=>{
 const f=await fixture();f.publish({...f.snapshot,state:{...f.snapshot.state!,status:'exited'}});await nextTick();f.back.click();await nextTick();const url='https://claude.ai/settings/usage?from=cc_cli_limit_message',text='Visit '+url+' to turn on credits. <img src=x>';f.publish({...f.snapshot,state:{...f.snapshot.state!,notice:{id:'fable-consent-result',revision:crypto.randomUUID(),sessionId:crypto.randomUUID(),kind:'credit_consent_result',severity:'feedback',title:'Usage credits',paragraphs:[text],links:[url]}}});await nextTick();const result=f.root.querySelector('[aria-label="Claude usage credit result"]')!;expect(result.textContent).toBe(text);expect(result.querySelector('img')).toBeNull();const link=result.querySelector('a')!;expect(link.getAttribute('href')).toBe(url);actor.send.mockClear();link.dispatchEvent(new MouseEvent('click',{button:0,bubbles:true,cancelable:true}));link.dispatchEvent(new MouseEvent('auxclick',{button:1,bubbles:true,cancelable:true}));expect(links.open).toHaveBeenCalledTimes(2);expect(links.open).toHaveBeenLastCalledWith(url);expect(actor.send).not.toHaveBeenCalled()
})

it.each(['live', 'exited'] as const)('reveals another surface without retiring the %s native owner', async status => {
  const f = await fixture()
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, status } }); await nextTick()
  const section = f.root.querySelector('[aria-label="Claude native interface"]')!
  const viewport = f.root.querySelector('[aria-label="Claude terminal"]')
  expect(section.classList.contains('native-session--expanded')).toBe(true)
  // A fresh shell description of the same surface is not navigation.
  activeSurface.value = { id: 'default-setup/threads' }; await nextTick()
  expect(section.classList.contains('native-session--expanded')).toBe(true)
  actor.send.mockClear()
  activeSurface.value = { id: 'default-setup/code' }; await nextTick()
  expect(section.classList.contains('native-session--expanded')).toBe(false)
  expect(f.root.querySelector('[aria-label="Claude terminal"]')).toBe(viewport)
  expect(f.active).toHaveBeenLastCalledWith(true)
  activeSurface.value = { id: 'default-setup/threads' }; await nextTick()
  expect(section.classList.contains('native-session--expanded')).toBe(false)
  Array.from(section.querySelectorAll('button')).find(button => button.textContent === 'Expand')!.click(); await nextTick()
  expect(section.classList.contains('native-session--expanded')).toBe(true)
  expect(actor.send.mock.calls.map(([event]) => event.type)).not.toContain('CLAUDE_TERMINAL_STOP')
  expect(actor.send.mock.calls.map(([event]) => event.type)).not.toContain('CLAUDE_TERMINAL_TASK')
  expect(actor.send.mock.calls.map(([event]) => event.type)).not.toContain('CLAUDE_TERMINAL_UNMOUNT')
})

it.each([false, true])('settles staging from the published terminal owner (own request: %s)', async ownRequest => {
  const continuation = {sessionId:'parent',continuedInSessionId:'worker-session',timestamp:'now'}
  const f = await fixture(continuation, undefined, false)
  const session = {id:'abcdef12',sessionId:'worker-session',pid:119,cwd:'/owned',state:'working' as const}
  const desktop = {ownerId:'worker',parentSessionId:'parent',sessionId:session.sessionId,
    jobSessionId:session.sessionId,jobId:session.id,pid:session.pid,processStart:'start'}
  const background = {...continuation,operation:'refresh' as const,status:'done' as const,revision:1,session,desktop}
  const snapshot = {...f.snapshot,canReplyBackground:true,background,backgroundTerminalInUse:false}
  f.publish(snapshot)
  await nextTick()
  const click = (label: string) => [...f.root.querySelectorAll('button')].find(button =>
    button.textContent?.trim() === label || button.getAttribute('aria-label') === label)!.click()
  click('Reply')
  await nextTick()
  click('Stage test draft')
  const request = actor.send.mock.calls.find(([event])=>event.type==='CLAUDE_BACKGROUND_OPEN')![0]
  expect(request.mediaDraft).toMatchObject({worker:desktop,text:'Release notes'})
  const opening = {...continuation,requestId:'owned-terminal',revision:request.revision,status:'opening' as const,stagingMedia:true as const}
  f.publish({...snapshot,backgroundTerminalInUse:true,...(ownRequest && {attachment:opening})})
  await nextTick()
  if (ownRequest) {
    expect(imageHandoff).not.toHaveBeenCalled()
    f.publish({...snapshot,backgroundTerminalInUse:true,attachment:{...opening,status:'ready',mediaStaged:true}})
    await nextTick()
    expect(imageHandoff).toHaveBeenCalledExactlyOnceWith('staged')
  } else {
    expect(imageHandoff).toHaveBeenCalledExactlyOnceWith('Another window has the background terminal open. Close it there and try again.')
  }
})

it('minimizes an attached background drawing on navigation and expands it without closing its client', async () => {
  const f = await fixture()
  f.publish({ ...f.snapshot, attachment: { requestId: 'attached', revision: 1, sessionId: 'session', continuedInSessionId: 'child-session', status: 'ready', state: { id: 'attach-owner', jobId: 'job', sessionId: 'child-session', cwd: '/child', clientPid: 91, status: 'live', output: [], terminalSession: { id: 'child-drawing', target: null } } } }); await nextTick(); await nextTick()
  const section = f.root.querySelector('[aria-label="Claude native interface"]')!
  const child = f.root.querySelector('[aria-label="Background Claude terminal"]')!
  expect(section.classList.contains('native-session--child-expanded')).toBe(true)
  actor.send.mockClear()
  activeSurface.value = { id: 'default-setup/code' }; await nextTick()
  expect(section.classList.contains('native-session--child-expanded')).toBe(false)
  expect(f.root.querySelector('[aria-label="Background Claude terminal"]')).toBe(child)
  Array.from(child.querySelectorAll('button')).find(button => button.textContent === 'Expand')!.click(); await nextTick()
  expect(section.classList.contains('native-session--child-expanded')).toBe(true)
  expect(actor.send.mock.calls.map(([event]) => event.type)).not.toContain('CLAUDE_BACKGROUND_CLOSE')
  expect(actor.send.mock.calls.map(([event]) => event.type)).not.toContain('CLAUDE_TERMINAL_TASK')
})

it('wraps the exact ended launcher refusal for the linked background job', async () => {
  const f = await fixture()
  const failureDetail = 'launcher `/managed/claude` could not be executed (EACCES)'
  const message = `Session deadbeef can't start — ${failureDetail}`
  const background = {
    sessionId: 'session', continuedInSessionId: 'child-session', revision: 1,
    operation: 'refresh', status: 'done',
    session: { id: 'deadbeef', sessionId: 'child-session', cwd: '/child', state: 'failed', failureDetail },
  } satisfies NonNullable<ClaudeTerminalViewSnapshot['background']>
  const attachment = {
    requestId: 'attach-request', revision: 1, sessionId: 'session', continuedInSessionId: 'child-session', status: 'ready',
    state: {
      id: 'attach-owner', jobId: 'deadbeef', sessionId: 'child-session', cwd: '/child', clientPid: 91,
      status: 'exited', exitCode: 1, terminalSession: { id: 'child-drawing', target: null },
      output: [{ sequence: 1, text: message + '\r\n' }],
    },
  } satisfies NonNullable<ClaudeTerminalViewSnapshot['attachment']>
  f.publish({ ...f.snapshot, background, attachment }); await nextTick()
  const panel = f.root.querySelector('[aria-label="Background Claude terminal"]')!
  expect(panel.querySelector('[role="status"]')?.textContent).toBe(message)
  expect(panel.querySelector('[aria-label="Background Claude output"]')).toBeNull()

  f.publish({ ...f.snapshot, background, attachment: { ...attachment, state: { ...attachment.state, sessionId: 'other-session' } } }); await nextTick()
  expect(panel.querySelector('[role="status"]')).toBeNull()
  expect(panel.querySelector('[aria-label="Background Claude output"]')).not.toBeNull()
})

it('keeps a pending native open minimized after navigation, until the user explicitly opens it again', async () => {
  const f = await fixture()
  const main = { ...f.snapshot, state: { ...f.snapshot.state!, view: { kind: 'main' as const, revision: 3 } } }
  f.publish({ ...main, opening: true, openingId: 'opening-after-navigation' }); await nextTick()
  activeSurface.value = { id: 'default-setup/code' }; await nextTick()
  f.publish(main); await nextTick()
  const section = f.root.querySelector('[aria-label="Claude native interface"]')!
  expect(section.classList.contains('native-session--expanded')).toBe(false)
  Array.from(section.querySelectorAll('button')).find(button => button.textContent?.includes('Back to conversation'))!.click(); await nextTick()
  const request = actor.send.mock.calls.at(-1)![0]
  f.publish({ ...main, task: { ownerId: 'owner', sessionId: 'session', taskId: '@main-view', revision: request.revision, operation: 'background', status: 'done', view: { taskId: null } } }); await nextTick()
  Array.from(section.querySelectorAll('button')).find(button => button.getAttribute('aria-label') === 'Use native interface' || button.textContent?.includes('Use native interface'))!.click(); await nextTick()
  expect(section.classList.contains('native-session--expanded')).toBe(true)
})

it.each(['main', 'background'] as const)('keeps canvas focus when a late %s drawing arrives after navigation', async kind => {
  const f = await fixture()
  const attachment = { requestId: 'late-attachment', revision: 1, sessionId: 'session', continuedInSessionId: 'child-session', status: 'opening' as const }
  f.publish(kind === 'main' ? { opening: true, openingId: 'late-main', output: [] } : { ...f.snapshot, attachment }); await nextTick()
  activeSurface.value = { id: 'default-setup/code' }; await nextTick()
  const field = document.createElement('input'); document.body.append(field); field.focus()
  drawing.focus.mockClear()
  if (kind === 'main') f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, terminalSession: { id: 'late-main-drawing', target: null } } })
  else f.publish({ ...f.snapshot, attachment: { ...attachment, status: 'ready', state: { id: 'late-child-owner', jobId: 'job', sessionId: 'child-session', cwd: '/child', clientPid: 92, status: 'live', output: [], terminalSession: { id: 'late-child-drawing', target: null } } } })
  await nextTick(); await nextTick(); await nextTick()
  expect(drawing.focus).not.toHaveBeenCalled()
  expect(document.activeElement).toBe(field)
})

it('keeps a live owner and Stop reachable while a native submission is pending', async () => {
 const f=await fixture()
 f.publish({...f.snapshot,state:{...f.snapshot.state!,status:'exited'}});await nextTick();f.back.click();await nextTick()
 f.flags.value.busy=true; f.flags.value.inputPending=true
 f.publish({...f.snapshot,state:{...f.snapshot.state!,busy:true,view:{kind:'main',revision:3}}});await nextTick()
 const open=[...f.root.querySelectorAll<HTMLButtonElement>('button')].find(button=>button.textContent?.includes('Use native interface'))!
 const opens=actor.send.mock.calls.filter(([event])=>event.type==='CLAUDE_TERMINAL_OPEN').length
 expect(open.disabled).toBe(false);open.click();await nextTick()
 expect(actor.send.mock.calls.filter(([event])=>event.type==='CLAUDE_TERMINAL_OPEN')).toHaveLength(opens)
 const stop=[...f.root.querySelectorAll<HTMLButtonElement>('button')].find(button=>button.textContent?.includes('Stop session'))!
 expect(stop.disabled).toBe(false);stop.click();await nextTick()
 expect(actor.send).toHaveBeenLastCalledWith(expect.objectContaining({type:'CLAUDE_TERMINAL_CLOSE',ownerId:'owner'}))
})
it('keeps the current MCP form visible until the native edit settles', async () => {
  const f = await fixture()
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, status: 'exited' } })
  await nextTick()
  f.back.click()
  await nextTick()
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, view: { kind: 'main', revision: 3 } } })
  f.flags.value.mcpInputPending = true
  await nextTick()

  const open = [...f.root.querySelectorAll('button')].find(button => button.textContent?.includes('Use native interface'))!
  actor.send.mockClear()
  expect(open.disabled).toBe(true)
  open.click()
  await nextTick()
  expect(actor.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'CLAUDE_TERMINAL_OPEN' }))
  expect(f.active).toHaveBeenLastCalledWith(false)

  f.flags.value.mcpInputPending = false
  await nextTick()
  expect(open.disabled).toBe(false)
  open.click()
  await nextTick()
  expect(actor.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'CLAUDE_TERMINAL_OPEN' }))
  expect(f.active).toHaveBeenLastCalledWith(true)
})

it('keeps pending input from starting or replacing an unavailable native owner', async () => {
 const f=await fixture()
 f.publish({...f.snapshot,state:{...f.snapshot.state!,status:'exited'}});await nextTick();f.back.click();await nextTick()
 f.flags.value.inputPending=true
 for(const status of ['starting','exited','error'] as const){
  f.publish({...f.snapshot,state:{...f.snapshot.state!,status}});await nextTick()
  const open=[...f.root.querySelectorAll<HTMLButtonElement>('button')].find(button=>button.textContent?.includes('Use native interface'))!
  expect(open.disabled).toBe(true)
 }
 f.publish({opening:false,output:[]});await nextTick()
 expect([...f.root.querySelectorAll<HTMLButtonElement>('button')].find(button=>button.textContent?.includes('Use native interface'))!.disabled).toBe(true)
})


it.each(['ready', 'disconnected'] as const)('retires the local terminal mount when settings transport is %s', async status => {
  const { mount } = await fixture()
  settingsStatus.value = status
  actor.send.mockClear()
  app?.unmount()
  app = undefined
  expect(actor.send).toHaveBeenCalledWith({
    type: 'CLAUDE_TERMINAL_UNMOUNT',
    threadId: 'thread',
    mountId: mount.mountId,
    ...(status === 'disconnected' ? { localOnly: true } : {}),
  })
})

it('shows the entire Ultraplan handoff and routes the native choices without changing the draft', async () => {
  const idle = ref(false)
  const f = await fixture(undefined, () => idle.value)
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, status: 'exited' } })
  await nextTick()
  f.back.click()
  await nextTick()
  const draft = document.createElement('textarea')
  draft.value = 'Keep this draft'
  f.root.prepend(draft)
  draft.focus()
  const notice = {
    id: 'ultraplan', revision: 'revision', sessionId: 'session', kind: 'ultraplan_choice',
    title: 'Ultraplan approved', paragraphs: ['How should the plan be implemented?'],
    plan: Array.from({ length: 35 }, (_, index) => `Review step ${index + 1}`).join('\n') + '\n<img src="unsafe">',
    choices: [
      { value: 'ultraplan_here', label: 'Implement here', description: 'Use the current conversation' },
      { value: 'ultraplan_fresh', label: 'Start new session', description: 'Start with only the plan' },
      { value: 'ultraplan_cancel', label: 'Cancel', description: 'Save the plan and return' },
    ],
  } satisfies ClaudeNativeNotice
  const ownerState = { ...f.snapshot.state!, view: { kind: 'main' as const, revision: 3 }, notice }
  f.publish({ ...f.snapshot, state: ownerState })
  await nextTick()
  expect(f.root.querySelector('[data-native-notice="ultraplan_choice"]')).toBeNull()
  expect(document.activeElement).toBe(draft)
  idle.value = true
  await nextTick()
  await nextTick()
  const panel = f.root.querySelector('[data-native-notice="ultraplan_choice"]')!
  expect(panel.getAttribute('aria-label')).toBe(notice.title)
  expect(panel.querySelector('pre')?.textContent).toBe(notice.plan)
  expect(panel.querySelector('img')).toBeNull()
  expect(document.activeElement).toBe(panel.querySelector('.native-notice__body'))
  expect(draft.value).toBe('Keep this draft')
  const fresh = panel.querySelector<HTMLButtonElement>('[data-native-choice="ultraplan_fresh"]')!
  fresh.click()
  expect(actor.send).toHaveBeenLastCalledWith(expect.objectContaining({
    type: 'CLAUDE_TERMINAL_NOTICE', ownerId: 'owner', notice: {
      id: notice.id, revision: notice.revision, sessionId: notice.sessionId, decision: 'ultraplan_fresh',
    },
  }))
  f.publish({ ...f.snapshot, state: ownerState, noticeAnswer: { id: notice.id, revision: notice.revision, status: 'pending' } })
  await nextTick()
  expect(fresh.disabled).toBe(true)
  f.publish({ ...f.snapshot, state: ownerState })
  await nextTick()
  const beforeEscape = actor.send.mock.calls.length
  panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  expect(actor.send).toHaveBeenCalledTimes(beforeEscape)
  panel.querySelector<HTMLButtonElement>('[data-native-choice="ultraplan_cancel"]')!.click()
  expect(actor.send.mock.calls.at(-1)![0].notice.decision).toBe('ultraplan_cancel')
  f.publish({ ...f.snapshot, state: { ...ownerState, notice: undefined } })
  await nextTick()
  await nextTick()
  expect(panel.isConnected).toBe(false)
  expect(document.activeElement).toBe(draft)
})

it('shows loading terms before exposing the cloud action, then addresses Run and Escape to the committed review', async () => {
  const f = await fixture()
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, status: 'exited' } })
  await nextTick()
  f.back.click()
  await nextTick()
  const draft = document.createElement('textarea')
  f.root.prepend(draft)
  draft.focus()
  const loading = {
    id: 'cloud-plan', revision: 'loading-revision', sessionId: 'session', kind: 'ultraplan_launch',
    title: 'Run ultraplan in the cloud?', subtitle: 'a few minutes', phase: 'loading', paragraphs: ['Loading…'],
    choices: [{ value: 'ultraplan_launch_cancel', label: 'Cancel' }],
  } satisfies ClaudeNativeNotice
  const owner = { ...f.snapshot.state!, view: { kind: 'main' as const, revision: 3 } }
  f.publish({ ...f.snapshot, state: { ...owner, notice: loading } })
  await nextTick()
  await nextTick()
  const dialog = f.root.querySelector('[data-native-notice="ultraplan_launch"]')!
  expect(dialog.querySelector('[role="status"]')?.textContent).toBe('Loading…')
  expect(dialog.querySelector('[data-native-choice="ultraplan_launch_run"]')).toBeNull()
  expect(document.activeElement).toBe(dialog.querySelector('.native-notice__body'))
  const terms = {
    ...loading, revision: 'terms-revision', phase: 'terms',
    paragraphs: ['Original disclosure', 'This will upload your repository to a cloud session.', 'Proceed?'],
    promptLabel: 'Prompt (sent from a connected channel):', summary: 'Review the SDK <img src="unsafe">',
    helpLabel: 'More information:', helpUrl: 'https://code.claude.com/docs/en/claude-code-on-the-web',
    choices: [{ value: 'ultraplan_launch_run', label: 'Yes' }, { value: 'ultraplan_launch_cancel', label: 'No' }],
  } satisfies ClaudeNativeNotice
  f.publish({ ...f.snapshot, state: { ...owner, notice: terms } })
  await nextTick()
  expect(dialog.textContent).toContain(terms.summary)
  expect(dialog.textContent).toContain(terms.promptLabel)
  expect(dialog.textContent).toContain(terms.paragraphs[1])
  expect(dialog.querySelector('img')).toBeNull()
  expect(dialog.querySelector('a')?.getAttribute('href')).toBe(terms.helpUrl)
  dialog.querySelector<HTMLButtonElement>('[data-native-choice="ultraplan_launch_run"]')!.click()
  expect(actor.send).toHaveBeenLastCalledWith(expect.objectContaining({
    type: 'CLAUDE_TERMINAL_NOTICE', ownerId: 'owner', notice: {
      id: terms.id, revision: terms.revision, sessionId: terms.sessionId, decision: 'ultraplan_launch_run',
    },
  }))
  dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  expect(actor.send.mock.calls.at(-1)![0].notice).toMatchObject({ revision: terms.revision, decision: 'ultraplan_launch_escape' })
})

it('keeps the full Claude plugin publish file list and stale approval isolated', async () => {
  const f = await fixture()
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, status: 'exited' } })
  await nextTick()
  f.back.click()
  await nextTick()
  const notice = {
    id: 'publish', revision: 'first', sessionId: 'session', kind: 'permission_publish_plugin' as const,
    title: 'Publish release-notes to organization Example?', paragraphs: ['Sends 2 files'],
    previewFiles: ['README.md'], files: ['README.md', '<script>second file</script>'],
    choices: [{ value: 'publish_plugin_confirm', label: 'Yes, publish' }, { value: 'publish_plugin_decline', label: 'No' }] as [{ value: 'publish_plugin_confirm'; label: string }, { value: 'publish_plugin_decline'; label: string }],
  }
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, notice } })
  await nextTick()
  const panel = () => f.root.querySelector<HTMLElement>('[data-native-notice="permission_publish_plugin"]')!
  const getButton = (label: string) => [...panel().querySelectorAll('button')].find(button => button.textContent === label)!
  const count = actor.send.mock.calls.length
  getButton('See every file').click()
  await nextTick()
  expect(panel().textContent).toContain(notice.files[1])
  expect(panel().querySelector('script')).toBeNull()
  panel().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await nextTick()
  expect(actor.send.mock.calls.length).toBe(count)
  const stale = getButton('Yes, publish')
  f.publish({ ...f.snapshot, state: { ...f.snapshot.state!, notice: { ...notice, revision: 'replacement' } } })
  stale.click()
  expect(actor.send.mock.calls.length).toBe(count)
  await nextTick()
  getButton('No').click()
  expect(actor.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'CLAUDE_TERMINAL_NOTICE', notice: {
    id: notice.id, revision: 'replacement', sessionId: notice.sessionId, decision: 'publish_plugin_decline',
  } }))
})

it('takes the visible permission queue to its current native Agent without sending a decision', async () => {
  const f=await fixture(undefined,undefined,false)
  f.publish({...f.snapshot,state:{...f.snapshot.state!,pendingDialogCount:2}}); await nextTick()
  expect(f.root.querySelector('[role="status"]')?.textContent).toContain('2 Claude requests need review')
  const review=[...f.root.querySelectorAll('button')].find(button=>button.textContent==='Review in native interface')!
  review.click(); await nextTick()
  expect(actor.send.mock.calls.map(([event])=>event)).toContainEqual(expect.objectContaining({type:'CLAUDE_TERMINAL_OPEN',expectedOwner:{ownerId:'owner',sessionId:'session',agent:{taskId:'agent-a',revision:2}}}))
  expect(f.root.textContent).not.toContain('2 Claude requests need review')
})
