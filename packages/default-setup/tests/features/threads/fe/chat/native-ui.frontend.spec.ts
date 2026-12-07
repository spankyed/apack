import { onTestFinished } from 'vitest'
import * as sdkFe from '@apackdev/sdk/fe'
import { startFeTestRuntime, stopFeTestRuntime } from '@apackdev/sdk/testing'
import { createApp, defineComponent, h, reactive, ref, computed, nextTick, type App } from 'vue'
import { claudeUiColor, claudeUiBoxPaint } from '#features/threads/fe/chat/native-ui-paint.ts'
import { prepareClaudeSvg } from '#features/threads/fe/chat/native-svg.ts'
import { createClaudeHoverSurface, provideClaudeHoverGroups } from '#features/threads/fe/chat/native-ui-hover.ts'
import { claudeClientInput } from '#features/threads/fe/chat/native-client-input.ts'
import StatusLine from '#features/threads/fe/chat/StatusLine.vue'
import type { ClaudeUiMountState, ClaudeUiNode } from '#generated/types.ts'

let resizeObservers: (() => void)[]
let observedElements: Element[]
beforeEach(() => {
  resizeObservers = []
  observedElements = []
  vi.stubGlobal('ResizeObserver', class { constructor(callback: () => void) { resizeObservers.push(callback) } observe(element: Element) { observedElements.push(element) } disconnect() {} })
  startFeTestRuntime()
})
let app: App | undefined
afterEach(() => { app?.unmount(); document.body.replaceChildren(); stopFeTestRuntime(); vi.unstubAllGlobals() })
async function mount(props: { statusLine?: string; nativeStatus?: string; cwd?: string; nativeUi?: ClaudeUiMountState; attachmentScope?: string; nativeFocus?: import('#features/code/be/services/claude-code/ui-presentation.ts').ClaudeUiFocusReply }, expand = true) {
  const state = reactive(props)
  const cwd = vi.fn(), press = vi.fn(), field = vi.fn(), returnFocus = vi.fn(), submit = vi.fn(), phase = vi.fn(), focusReport = vi.fn(), toolsExpanded = vi.fn(), clientInput = vi.fn()
  const root = document.createElement('div'); document.body.append(root)
  app = createApp({ render: () => h('form', { 'data-onboarding-id': 'agent-chat-input', onKeydown: (event: KeyboardEvent) => { if (event.key === 'Tab' && event.shiftKey) { event.preventDefault(); phase() } }, onSubmit: (event: Event) => { event.preventDefault(); submit() } }, [
    h(StatusLine, { ...state, onClick: cwd, onPress: press, onField: field, onReturnFocus: returnFocus, onFocusReport: focusReport, onToolsExpanded: toolsExpanded }), h('textarea', { 'aria-label': 'Message' }),
  ]) }); app.provide(claudeClientInput, clientInput); app.mount(root)
  if (expand) { root.querySelector<HTMLButtonElement>('button[aria-label="Session tools"]')?.click(); await nextTick() }
  return { state, root, cwd, press, field, returnFocus, submit, phase, focusReport, toolsExpanded, clientInput }
}
const live: ClaudeUiMountState = { status: 'live', tree: { kind: 'box', plugin: 'fixture', children: [
  { kind: 'text', text: 'First line\nSecond line <script>bad()</script>' },
  { kind: 'button', label: 'Run fixture', actionId: 'opaque-action' },
  { kind: 'unsupported', component: 'engine' },
] } }

it('renders the strip inside the form, preserves CWD navigation and emits presses without submitting', async () => {
  const f = await mount({ statusLine: '…/fixture', cwd: '/private/fixture', nativeUi: live })
  const strip = f.root.querySelector('[data-testid="composer-session-strip"]')!
  expect(strip.parentElement?.tagName).toBe('FORM')
  const buttons = strip.querySelectorAll<HTMLButtonElement>('button:not([aria-label="Session tools"])')
  expect(buttons).toHaveLength(2)
  expect(buttons[0]!.title).toBe('/private/fixture')
  buttons[0]!.click(); buttons[1]!.click()
  expect(f.cwd).toHaveBeenCalledOnce()
  expect(f.press).toHaveBeenCalledWith('opaque-action', undefined)
  expect(f.submit).not.toHaveBeenCalled()
  expect(strip.textContent).toContain('First line\nSecond line <script>bad()</script>')
  expect(strip.querySelector('script')).toBeNull()
  expect(strip.textContent).not.toContain('AbovePrompt')
  expect(strip.textContent).not.toContain('engine')
})

it('hides empty and base-engine-only surfaces, and leaves the CWD-only state compact', async () => {
  const f = await mount({})
  expect(f.root.querySelector('[data-testid="composer-session-strip"]')).toBeNull()
  f.state.nativeUi = { status: 'live', tree: { kind: 'box', children: [{ kind: 'unsupported', component: 'engine' }, { kind: 'text', text: '' }] } }
  await nextTick()
  expect(f.root.querySelector('[data-testid="composer-session-strip"]')).toBeNull()
  f.state.statusLine = '/fixture'; await nextTick()
  expect(f.root.querySelectorAll<HTMLButtonElement>('button:not([aria-label="Session tools"])')).toHaveLength(1)
  expect(f.root.querySelector('button')?.textContent).toBe('/fixture')
})

it('returns to the composer when the focused native status is withdrawn', async () => {
  const f = await mount({ nativeStatus: 'Release review\nChecklist ready' })
  const editor = f.root.querySelector('textarea')!
  editor.value = 'Keep my release notes.'
  f.returnFocus.mockImplementation(() => editor.focus())
  const status = f.root.querySelector<HTMLElement>('[aria-label="Claude session status"]')!
  status.focus()
  expect(document.activeElement).toBe(status)

  f.state.nativeStatus = 'Release review\nChecklist updated'
  await nextTick()
  expect(document.activeElement).toBe(status)
  expect(f.returnFocus).not.toHaveBeenCalled()

  f.state.nativeStatus = undefined
  await nextTick()
  expect(f.root.querySelector('[aria-label="Claude session status"]')).toBeNull()
  expect(document.activeElement).toBe(editor)
  expect(f.returnFocus).toHaveBeenCalledOnce()
  expect(editor.value).toBe('Keep my release notes.')
  expect(f.submit).not.toHaveBeenCalled()
})

it('keeps keyboard navigation in a surviving native status caption after its focused link is replaced', async () => {
  const link = (url: string, label: string) => `\x1b]8;;${url}\x07${label}\x1b]8;;\x07`
  const previous = 'https://example.test/release-draft'
  const next = 'https://example.test/release-checklist'
  const f = await mount({ nativeStatus: link(previous, 'Release draft') })
  const caption = f.root.querySelector<HTMLElement>('[aria-label="Claude session status"]')!
  const original = caption.querySelector('a')!
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  try {
    original.focus()
    f.state.nativeStatus = link(previous, 'Updated release draft')
    await nextTick()
    expect(document.activeElement).toBe(original)
    f.state.nativeStatus = link(next, 'Release checklist')
    await nextTick()
    expect(original.isConnected).toBe(false)
    await vi.waitFor(() => expect(document.activeElement).toBe(caption))
    expect(caption.querySelector('a')?.href).toBe(next)
    expect(f.returnFocus).not.toHaveBeenCalled()
  } finally {
    vi.mocked(document.hasFocus).mockRestore()
  }
})

it.each(['another control', 'an inactive window'])('does not redirect focus from %s when native status clears', async where => {
  const f = await mount({ statusLine: '/release', nativeStatus: 'Checklist ready' })
  const status = f.root.querySelector<HTMLElement>('[aria-label="Claude session status"]')!
  const workspace = f.root.querySelector<HTMLButtonElement>('button')!
  if (where === 'another control') workspace.focus()
  else status.focus()
  const windowFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(where === 'another control')
  try {
    f.state.nativeStatus = undefined
    await nextTick()
    expect(f.returnFocus).not.toHaveBeenCalled()
    if (where === 'another control') expect(document.activeElement).toBe(workspace)
  } finally { windowFocus.mockRestore() }
})

it('keeps keyboard focus and activation on the same native button when siblings reorder', async () => {
  const apply = { kind: 'button' as const, label: 'Apply release changes', actionId: 'apply-release', focusId: 'apply-focus' }
  const cancel = { kind: 'button' as const, label: 'Cancel review', actionId: 'cancel-review', focusId: 'cancel-focus' }
  const f = await mount({ nativeUi: { status: 'live', tree: { kind: 'box', children: [apply, cancel] } } })
  const editor = f.root.querySelector('textarea')!; editor.value = 'Keep my unsent release notes.'
  const button = f.root.querySelector<HTMLButtonElement>('[aria-label="Apply release changes"]')!
  button.focus()
  f.state.nativeUi = { status: 'live', tree: { kind: 'box', children: [cancel, apply] } }
  await nextTick()
  expect(document.activeElement).toBe(button)
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Apply release changes')
  ;(document.activeElement as HTMLButtonElement).click()
  expect(f.press).toHaveBeenCalledExactlyOnceWith('apply-release', undefined)
  expect(editor.value).toBe('Keep my unsent release notes.')
  expect(f.submit).not.toHaveBeenCalled()
})

it('does not transfer focus to a different action when a Client replaces its root button', async () => {
  const draw = (actionId: string, label: string): ClaudeUiMountState => ({
    status: 'live',
    tree: { kind: 'client', id: 'release-review', pointer: false, keys: false,
      children: [{ kind: 'button', actionId, label }] },
  })
  const f = await mount({ nativeUi: draw('review', 'Review release notes') })
  const initialButton = f.root.querySelector<HTMLButtonElement>('[aria-label="Review release notes"]')!
  const editor = f.root.querySelector<HTMLTextAreaElement>('[aria-label="Message"]')!
  editor.value = 'Keep the release draft.'
  initialButton.focus()

  f.state.nativeUi = draw('review', 'Review updated release notes')
  await nextTick()
  expect(document.activeElement).toBe(initialButton)

  f.state.nativeUi = draw('publish', 'Publish release notes')
  await nextTick()
  const replacement = f.root.querySelector<HTMLButtonElement>('[aria-label="Publish release notes"]')!
  expect(initialButton.isConnected).toBe(false)
  expect(document.activeElement).not.toBe(replacement)
  expect(f.press).not.toHaveBeenCalled()
  expect(replacement.disabled).toBe(false)
  replacement.focus()
  expect(document.activeElement).toBe(replacement)
  replacement.click()
  expect(f.press).toHaveBeenCalledExactlyOnceWith('publish', undefined)
  expect(editor.value).toBe('Keep the release draft.')
  expect(f.submit).not.toHaveBeenCalled()
})

it('keeps the focused keyboard Client when its native drawing moves among siblings', async () => {
  const review = { kind: 'client' as const, id: 'release-review', pointer: false, keys: true,
    children: [{ kind: 'text' as const, text: 'Release review' }] }
  const summary = { kind: 'text' as const, text: 'Release summary' }
  const tree = (children: ClaudeUiNode[]) => ({ kind: 'box' as const, children })
  const f = await mount({ nativeUi: { status: 'live', tree: tree([summary, review]) } })
  const client = f.root.querySelector<HTMLElement>('[data-native-client="release-review"]')!
  const input = client.querySelector<HTMLTextAreaElement>('[data-native-client-text-input]')!
  const editor = f.root.querySelector<HTMLTextAreaElement>('[aria-label="Message"]')!
  editor.value = 'Keep my release draft'
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  const insertBefore = Node.prototype.insertBefore
  const move = vi.spyOn(Node.prototype, 'insertBefore').mockImplementation(function <T extends Node>(this: Node, node: T, before: Node | null): T {
    // Chromium blurs the focused textarea when its parent moves.
    if ((node as Node) === client && client.parentNode === this) input.blur()
    return insertBefore.call(this, node, before) as T
  })
  try {
    input.focus()
    f.state.nativeUi = { status: 'live', tree: tree([{ ...review }, summary]) }
    await nextTick()
    expect(f.root.querySelector('[data-native-client-text-input]')).toBe(input)
    expect(document.activeElement).toBe(input)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'R', bubbles: true, cancelable: true }))
    expect(f.clientInput).toHaveBeenCalledWith('release-review', { kind: 'key', key: 'R' })
    expect(editor.value).toBe('Keep my release draft')
    expect(f.submit).not.toHaveBeenCalled()
  } finally {
    move.mockRestore()
    vi.mocked(document.hasFocus).mockRestore()
  }
})

it('applies the latest sibling order after native Client composition commits', async () => {
  const client = (id: string, label: string) => ({ kind: 'client' as const, id, keys: true, pointer: false,
    children: [{ kind: 'text' as const, text: label }] })
  const review = client('review', 'Release review')
  const summary = client('summary', 'Release summary')
  const retired = client('retired', 'Old release control')
  const tree = (children: ClaudeUiNode[]) => ({ kind: 'box' as const, children })
  const f = await mount({ nativeUi: { status: 'live', tree: tree([summary, review, retired]) } })
  const order = () => [...f.root.querySelectorAll<HTMLElement>('[data-native-client]')].map(node => node.dataset.nativeClient)
  const input = f.root.querySelector<HTMLTextAreaElement>('[data-native-client-text-input="review"]')!
  input.focus()
  input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
  input.dispatchEvent(new CompositionEvent('compositionupdate', { data: 'かな', bubbles: true }))
  f.state.nativeUi = { status: 'live', tree: tree([review, client('summary', 'Updated summary')]) }
  await nextTick()
  expect(order()).toEqual(['summary', 'review'])
  expect(f.root.textContent).toContain('Updated summary')
  expect(f.root.querySelector('[data-native-client-composition]')?.textContent).toBe('かな')
  expect(document.activeElement).toBe(input)
  f.clientInput.mockClear()
  input.dispatchEvent(new CompositionEvent('compositionend', { data: '仮名', bubbles: true }))
  await nextTick()
  expect(order()).toEqual(['review', 'summary'])
  expect(f.root.querySelector('[data-native-client-composition]')).toBeNull()
  expect(f.clientInput.mock.calls).toEqual([['review', { kind: 'key', key: '仮' }], ['review', { kind: 'key', key: '名' }]])
})

it('keeps a composing Client under its keyed Box when Claude reorders an ancestor', async () => {
  const box = (boxKey: string, children: ClaudeUiNode[]): ClaudeUiNode => ({ kind: 'box', boxKey, plugin: 'review', children })
  const text = (value: string): ClaudeUiNode => ({ kind: 'text', text: value })
  const review = (label: string): ClaudeUiNode => box('review', [
    box('review-body', [{ kind: 'client', id: 'review-input', keys: true, pointer: false, children: [text(label)] }]),
  ])
  const tree = (children: ClaudeUiNode[]): ClaudeUiMountState => ({ status: 'live', tree: box('root', children) })
  const f = await mount({ nativeUi: tree([box('summary', [text('Summary')]), review('Review notes')]) })
  const input = f.root.querySelector<HTMLTextAreaElement>('[data-native-client-text-input="review-input"]')!
  const composer = f.root.querySelector<HTMLTextAreaElement>('[aria-label="Message"]')!
  composer.value = 'Keep the separate prompt.'
  const rootBox = f.root.querySelector('.native-box')!
  const reviewBox = rootBox.lastElementChild!
  const order = () => [...rootBox.children].map(node => node.querySelector('.native-text-run')?.textContent)

  input.focus()
  input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
  input.dispatchEvent(new CompositionEvent('compositionupdate', { data: 'かな', bubbles: true }))
  f.clientInput.mockClear()

  f.state.nativeUi = tree([review('Updated review'), box('summary', [text('Updated summary')])])
  await nextTick()
  expect(order()).toEqual(['Updated summary', 'Updated review'])
  expect(reviewBox.querySelector('[data-native-client-composition]')?.textContent).toBe('かな')
  expect(rootBox.lastElementChild).toBe(reviewBox)
  expect(document.activeElement).toBe(input)
  expect(f.clientInput).not.toHaveBeenCalled()

  const insertBefore = Node.prototype.insertBefore
  const move = vi.spyOn(Node.prototype, 'insertBefore').mockImplementation(function <T extends Node>(this: Node, node: T, before: Node | null): T {
    if ((node as Node) === reviewBox && reviewBox.parentNode === this) queueMicrotask(() => input.blur())
    return insertBefore.call(this, node, before) as T
  })
  const windowFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  try {
    input.dispatchEvent(new CompositionEvent('compositionend', { data: '仮名', bubbles: true }))
    await nextTick()
    expect(order()).toEqual(['Updated review', 'Updated summary'])
    expect(rootBox.firstElementChild).toBe(reviewBox)
    await vi.waitFor(() => expect(document.activeElement).toBe(input), { timeout: 750 })
    expect(f.clientInput.mock.calls.filter(([, event]) => event.kind === 'key'))
      .toEqual([['review-input', { kind: 'key', key: '仮' }], ['review-input', { kind: 'key', key: '名' }]])
    f.clientInput.mockClear()
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    input.dispatchEvent(new CompositionEvent('compositionupdate', { data: '古い', bubbles: true }))
    f.state.nativeUi = tree([box('summary', [text('Updated summary')]), box('replacement', [review('New review')])])
    await nextTick()
    expect(input.isConnected).toBe(false)
    expect(f.root.querySelector('[data-native-client-composition]')).toBeNull()
    input.dispatchEvent(new CompositionEvent('compositionend', { data: '古い', bubbles: true }))
    expect(f.clientInput.mock.calls.filter(([, event]) => event.kind === 'key')).toEqual([])
    expect(composer.value).toBe('Keep the separate prompt.')
    expect(f.submit).not.toHaveBeenCalled()
  } finally {
    move.mockRestore()
    windowFocus.mockRestore()
  }
})

it('keeps the native Input in place while a sibling redraw arrives during composition', async () => {
  const input = { kind: 'input' as const, actionId: 'release-notes', revision: 0, rows: 2,
    submitLabel: 'Save', label: 'Review notes', value: '', autoFocus: false }
  const summary = { kind: 'button' as const, actionId: 'summary', label: 'Release summary' }
  const retired = { kind: 'button' as const, actionId: 'retired', label: 'Old release control' }
  const view = (children: ClaudeUiNode[]): ClaudeUiMountState => ({ status: 'live', tree: { kind: 'box', children } })
  const f = await mount({ nativeUi: view([summary, input, retired]) })
  const field = f.root.querySelector<HTMLTextAreaElement>('textarea[aria-label="Review notes"]')!
  const composer = f.root.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!
  composer.value = 'Keep the release draft.'
  const box = field.closest('.native-box')!
  const fieldLabel = field.closest('label')!
  const controlOrder = () => [...box.children].map(child => child === fieldLabel ? 'Review notes' : child.getAttribute('aria-label'))
  const insertBefore = Node.prototype.insertBefore
  const move = vi.spyOn(Node.prototype, 'insertBefore').mockImplementation(function <T extends Node>(this: Node, node: T, before: Node | null): T {
    if ((node as Node) === fieldLabel && fieldLabel.parentNode === this) queueMicrotask(() => field.blur())
    return insertBefore.call(this, node, before) as T
  })
  const windowFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  try {
    field.focus()
    field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    field.value = 'にほん'
    field.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }))
    f.state.nativeUi = view([input, { ...summary, label: 'Updated release summary' }])
    await nextTick()
    expect(controlOrder()).toEqual(['Updated release summary', 'Review notes'])
    expect(document.activeElement).toBe(field)
    expect(field.value).toBe('にほん')
    expect(f.field).not.toHaveBeenCalled()
    field.value = '日本'
    field.dispatchEvent(new CompositionEvent('compositionend', { data: '日本', bubbles: true }))
    field.dispatchEvent(new InputEvent('input', { bubbles: true }))
    await nextTick()
    expect(controlOrder()).toEqual(['Review notes', 'Updated release summary'])
    expect(document.activeElement).toBe(field)
    expect(f.field).toHaveBeenCalledExactlyOnceWith({ actionId: 'release-notes', revision: 1, kind: 'change', value: '日本' })
    expect(composer.value).toBe('Keep the release draft.')
    expect(f.submit).not.toHaveBeenCalled()
  } finally {
    move.mockRestore()
    windowFocus.mockRestore()
  }
})

it('retains a Client button DOM identity while its callback retires and redraws', async () => {
  const review = { kind: 'button' as const, label: 'Review release notes', actionId: 'review', focusId: 'review-focus' }
  const later = { kind: 'button' as const, label: 'Save for later', actionId: 'later' }
  const tree = (children: ClaudeUiNode[]) => ({ kind: 'client' as const, id: 'release-review', pointer: false, keys: false, children: [{ kind: 'box' as const, children }] })
  const f = await mount({ nativeUi: { status: 'live', tree: tree([review, later]) } })
  const button = f.root.querySelector<HTMLButtonElement>('[aria-label="Review release notes"]')!
  button.focus()
  const { actionId, ...retired } = review
  f.state.nativeUi = { status: 'live', tree: tree([{ ...retired, renderId: actionId }, later]) }
  await nextTick()
  expect(f.root.querySelector('[aria-label="Review release notes"]')).toBe(button)
  expect(button.disabled).toBe(false)
  expect(button.getAttribute('aria-disabled')).toBe('true')
  button.click(); expect(f.press).not.toHaveBeenCalled()
  f.state.nativeUi = { status: 'live', tree: tree([later, review]) }
  await nextTick()
  expect(document.activeElement).toBe(button)
  expect(button.hasAttribute('aria-disabled')).toBe(false)
  button.click(); expect(f.press).toHaveBeenCalledExactlyOnceWith('review', undefined)
})

it('restores retained button focus when browser DOM movement blurs it', async () => {
  const review = { kind: 'button' as const, label: 'Review release notes', actionId: 'review' }
  const later = { kind: 'button' as const, label: 'Save for later', actionId: 'later' }
  const tree = (children: ClaudeUiNode[]) => ({ kind: 'box' as const, children })
  const f = await mount({ nativeUi: { status: 'live', tree: tree([later, review]) } })
  const button = f.root.querySelector<HTMLButtonElement>('[aria-label="Review release notes"]')!
  const editor = f.root.querySelector<HTMLTextAreaElement>('[aria-label="Message"]')!
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  const insertBefore = Node.prototype.insertBefore
  let deliberatelyMoveFocus = false
  const move = vi.spyOn(Node.prototype, 'insertBefore').mockImplementation(function <T extends Node>(this: Node, node: T, before: Node | null): T {
    // Chromium blurs a focused element moved with insertBefore; jsdom does not.
    if ((node as Node) === button && button.parentNode === this) { button.blur(); if (deliberatelyMoveFocus) editor.focus() }
    return insertBefore.call(this, node, before) as T
  })
  try {
    button.focus()
    f.state.nativeUi = { status: 'live', tree: tree([{ ...review }, { ...later }]) }
    await nextTick()
    expect(button.isConnected).toBe(true)
    expect(document.activeElement).toBe(button)
    deliberatelyMoveFocus = true
    f.state.nativeUi = { status: 'live', tree: tree([{ ...later }, { ...review }]) }
    await nextTick()
    button.focus()
    f.state.nativeUi = { status: 'live', tree: tree([{ ...review }, { ...later }]) }
    await nextTick()
    expect(document.activeElement).toBe(editor)
  } finally { move.mockRestore(); vi.mocked(document.hasFocus).mockRestore() }
})

it('retires visible buttons on redraw, disconnect and error while preserving typed input', async () => {
  const f = await mount({ statusLine: '/fixture', nativeUi: live })
  const editor = f.root.querySelector('textarea')!; editor.value = 'Unsent input'; editor.focus()
  for (const state of [{ status: 'rendering' }, { status: 'disconnected' }, { status: 'error', message: 'fixture failure' }] as ClaudeUiMountState[]) {
    f.state.nativeUi = state; await nextTick()
    expect(f.root.querySelectorAll<HTMLButtonElement>('button:not([aria-label="Session tools"])')).toHaveLength(1)
    expect(editor.value).toBe('Unsent input')
    expect(document.activeElement).toBe(editor)
  }
  expect(f.root.textContent).toContain('Claude controls unavailable')
  expect(f.press).not.toHaveBeenCalled()
})

it('renders unknown components inert and disables buttons without authority', async () => {
  const f = await mount({ nativeUi: { status: 'live', tree: { kind: 'box', children: [
    { kind: 'unsupported', component: 'Client' }, { kind: 'button', label: 'Unavailable' },
  ] } } })
  expect(f.root.textContent).toContain('Unsupported Claude component: Client')
  const button = f.root.querySelector<HTMLButtonElement>('button:not([aria-label="Session tools"])')!
  expect(button.disabled).toBe(true)
  button.click(); expect(f.press).not.toHaveBeenCalled()
})


it('keeps field typing across native echoes and submits the field without submitting chat', async () => {
  const input = { kind: 'input' as const, revision: 0, submitLabel: 'send', actionId: 'field-authority', label: 'Native draft', value: '', rows: 3, autoFocus: false }
  const f = await mount({ nativeUi: { status: 'live', tree: input } })
  const field = f.root.querySelector('textarea[aria-label="Native draft"]')!
  ;(field as HTMLTextAreaElement).value = 'first\nsecond'
  field.dispatchEvent(new Event('input', { bubbles: true }))
  expect(f.field).toHaveBeenLastCalledWith({ actionId: 'field-authority', revision: 1, kind: 'change', value: 'first\nsecond' })
  f.state.nativeUi = { status: 'live', tree: { ...input, value: 'stale echo' } }; await nextTick()
  expect((field as HTMLTextAreaElement).value).toBe('first\nsecond')
  const newline = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true })
  field.dispatchEvent(newline); expect(newline.defaultPrevented).toBe(false)
  field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  expect(f.field).toHaveBeenLastCalledWith({ actionId: 'field-authority', revision: 2, kind: 'submit', value: 'first\nsecond' })
  expect(f.submit).not.toHaveBeenCalled()
})

it.each([1, 3])('routes backslash Enter according to the native Input row count (%s)', async rows => {
  const f = await mount({ nativeUi: { status: 'live', tree: {
    kind: 'input', revision: 0, submitLabel: 'save', actionId: 'native-field', label: 'Release notes',
    value: 'first\\second', rows, autoFocus: false,
  } } })
  const field = f.root.querySelector<HTMLTextAreaElement>('textarea[aria-label="Release notes"]')!
  field.setSelectionRange(6, 6)
  field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  const value = rows > 1 ? 'first\nsecond' : 'first\\second'
  expect(field.value).toBe(value)
  expect(field.selectionStart).toBe(6)
  expect(f.field).toHaveBeenCalledExactlyOnceWith({
    actionId: 'native-field', revision: 1, kind: rows > 1 ? 'change' : 'submit', value,
  })
  if (rows > 1) {
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    expect(f.field).toHaveBeenLastCalledWith({ actionId: 'native-field', revision: 2, kind: 'submit', value })
  }
  expect(f.submit).not.toHaveBeenCalled()
})

it('uses native select values and leaves the message composer untouched', async () => {
  const f = await mount({ nativeUi: { status: 'live', tree: { kind: 'select', revision: 0, actionId: 'select-authority', label: 'Mode', value: 'a',
    autoFocus: false, options: [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }] } } })
  const select = f.root.querySelector<HTMLElement>('[role=combobox]')!
  select.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))
  await vi.waitFor(()=>expect(document.querySelector('[role=option]')).not.toBeNull())
  const option=[...document.querySelectorAll<HTMLElement>('[role=option]')].find(option=>option.textContent==='Beta')!
  option.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))
  await vi.waitFor(()=>expect(f.field).toHaveBeenCalledWith({ actionId: 'select-authority', revision: 1, kind: 'select', value: 'b' }))
  expect(f.submit).not.toHaveBeenCalled()
})


it('shows the latest original Select acknowledgement, including a rewritten choice', async () => {
  const field = { kind: 'select' as const, revision: 0, actionId: 'rewritten-select', label: 'Release scope',
    value: 'review', autoFocus: false, options: [{ value: 'review', label: 'Review' }, { value: 'full', label: 'Full' }, { value: 'summary', label: 'Summary' }] }
  const f = await mount({ nativeUi: { status: 'live', tree: field } })
  const trigger = f.root.querySelector<HTMLElement>('[role=combobox]')!
  const choose = async (label: string) => {
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    const option = await vi.waitFor(() => {
      const row = [...document.body.querySelectorAll<HTMLElement>('[role=option]')].find(element => element.textContent === label)
      expect(row).toBeDefined()
      return row!
    })
    option.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await vi.waitFor(() => expect(trigger.getAttribute('aria-expanded')).toBe('false'))
  }
  await choose('Full')
  expect(trigger.textContent).toContain('Full')
  f.state.nativeUi = { status: 'live', tree: { ...field, revision: 1, selectedValue: 'summary' } }
  await nextTick()
  expect(trigger.textContent).toContain('Summary')

  await choose('Review')
  expect(trigger.textContent).toContain('Review')
  f.state.nativeUi = { status: 'live', tree: { ...field, revision: 1, selectedValue: 'full' } }
  await nextTick()
  expect(trigger.textContent).toContain('Review')
  f.state.nativeUi = { status: 'live', tree: { ...field, revision: 2, selectedValue: 'review' } }
  await nextTick()
  expect(trigger.textContent).toContain('Review')
  expect(f.submit).not.toHaveBeenCalled()
})

it('keeps each native Select option identity through a reordered drawing', async () => {
  const alpha = { value: 'alpha', label: 'Alpha' }
  const beta = { value: '', label: 'Beta' }
  const field = { kind: 'select' as const, revision: 0, actionId: 'reordered-select',
    label: 'Mode', value: alpha.value, autoFocus: false, options: [alpha, beta] }
  const f = await mount({ nativeUi: { status: 'live', tree: field } })
  const trigger = f.root.querySelector<HTMLElement>('[role=combobox]')!
  const selectBeta = async () => {
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    const option = await vi.waitFor(() => {
      const betaOption = [...document.body.querySelectorAll<HTMLElement>('[role=option]')]
        .find(element => element.textContent === 'Beta')
      expect(betaOption).toBeDefined()
      return betaOption!
    })
    const selection = vi.fn()
    option.addEventListener('select.select', selection, { once: true })
    option.dispatchEvent(new Event('pointerup', { bubbles: true }))
    await vi.waitFor(() => expect(selection).toHaveBeenCalledOnce())
    return selection.mock.calls[0]![0].detail.value
  }

  const initialToken = await selectBeta()
  await vi.waitFor(() => expect(f.field).toHaveBeenCalledExactlyOnceWith({
    actionId: 'reordered-select', revision: 1, kind: 'select', value: '',
  }))
  await vi.waitFor(() => expect(trigger.getAttribute('aria-expanded')).toBe('false'))

  f.state.nativeUi = { status: 'live', tree: { ...field, revision: 1, value: '', options: [beta, alpha] } }
  await nextTick()
  expect(trigger.textContent).toContain('Beta')
  expect(await selectBeta()).toBe(initialToken)
  await vi.waitFor(() => expect(f.field).toHaveBeenLastCalledWith({
    actionId: 'reordered-select', revision: 2, kind: 'select', value: '',
  }))
  expect(f.submit).not.toHaveBeenCalled()
})

it('retains native field focus through the owned Select portal and releases it outside', async () => {
  const f = await mount({ nativeUi: { status: 'live', tree: { kind: 'select', revision: 0,
    actionId: 'audience', focusId: 'audience-focus', value: 'developers', label: 'Audience', autoFocus: false,
    options: [{ value: 'developers', label: 'Developers' }] } } })
  const select = f.root.querySelector<HTMLElement>('[role=combobox]')!
  const composer = f.root.querySelector<HTMLElement>('textarea[aria-label="Message"]')!
  const portal = document.createElement('div')
  portal.id = select.getAttribute('aria-controls')!
  portal.role = 'listbox'
  portal.dataset.state = 'open'
  const option = document.createElement('button')
  option.role = 'option'
  portal.append(option)
  document.body.append(portal)

  select.focus()
  option.focus()
  expect(f.focusReport.mock.calls.map(([event]) => event.isHeld)).toEqual([true])
  select.focus()
  expect(f.focusReport.mock.calls.map(([event]) => event.isHeld)).toEqual([true])
  option.focus()
  composer.focus()
  expect(f.focusReport.mock.calls.map(([event]) => event.isHeld)).toEqual([true, false])

  select.focus()
  portal.id += '-foreign'
  option.focus()
  expect(f.focusReport.mock.calls.map(([event]) => event.isHeld)).toEqual([true, false, true, false])
})

it('restores Select focus on window return only while the same popup still owns it', async () => {
  const f = await mount({ nativeUi: { status: 'live', tree: { kind: 'select', revision: 0,
    actionId: 'audience', focusId: 'audience-focus', value: 'developers', label: 'Audience', autoFocus: false,
    options: [{ value: 'developers', label: 'Developers' }] } } })
  const select = f.root.querySelector<HTMLElement>('[role=combobox]')!
  const portal = document.createElement('div')
  portal.id = select.getAttribute('aria-controls')!
  portal.role = 'listbox'
  portal.dataset.state = 'open'
  const option = document.createElement('button')
  portal.append(option)
  document.body.append(portal)
  const hasFocus = vi.spyOn(document, 'hasFocus')
  const held = () => f.focusReport.mock.calls.map(([event]) => event.isHeld)

  try {
    select.focus()
    option.focus()
    window.dispatchEvent(new FocusEvent('blur'))
    expect(held()).toEqual([true, false])
    hasFocus.mockReturnValue(true)
    window.dispatchEvent(new FocusEvent('focus'))
    expect(held()).toEqual([true, false, true])
    expect(f.focusReport.mock.lastCall?.[0].focusId).toBe('audience-focus')
    select.focus()
    expect(held()).toEqual([true, false, true])

    option.focus()
    window.dispatchEvent(new FocusEvent('blur'))
    portal.dataset.state = 'closed'
    window.dispatchEvent(new FocusEvent('focus'))
    expect(held()).toEqual([true, false, true, false])
  } finally { hasFocus.mockRestore() }
})

it('retires a portalled native Select popup when session tools collapse', async () => {
  const f = await mount({ nativeUi: { status: 'live', tree: { kind: 'select', revision: 0, actionId: 'choice',
    focusId: 'mode-choice', label: 'Mode', value: 'a', autoFocus: false, options: [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }] } } })
  const select = f.root.querySelector<HTMLElement>('[role=combobox]')!
  const toggle = f.root.querySelector<HTMLButtonElement>('button[aria-label="Session tools"]')!
  select.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await vi.waitFor(() => expect(document.body.querySelector('[role=listbox][data-state=open]')).not.toBeNull())
  expect(f.root.querySelector('[role=listbox]')).toBeNull()

  const option = document.body.querySelector<HTMLElement>('[role=option]')!
  toggle.click()
  await nextTick()
  expect(document.body.querySelector('[role=listbox][data-state=open]')).toBeNull()
  option.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  expect(f.field).not.toHaveBeenCalled()
  expect(f.submit).not.toHaveBeenCalled()
  toggle.click()
  await nextTick()
  expect(select.getAttribute('aria-expanded')).toBe('false')
  expect(select.textContent).toContain('Alpha')
})

it('renders native Markdown through the existing viewer and sends owned link clicks to Claude', async () => {
  const f = await mount({ nativeUi: { status: 'live', tree: { kind: 'markdown', text: '**Native heading**\n\n[Open](https://example.com/)\n\n<script>bad()</script>', dim: false, actionId: 'markdown-action' } } })
  await vi.waitFor(() => expect(f.root.querySelector('strong')).not.toBeNull())
  expect(f.root.querySelector('strong')?.textContent).toBe('Native heading')
  expect(f.root.querySelector('script')).toBeNull()
  const link = f.root.querySelector('a[href="https://example.com/"]')!
  expect(link).not.toBeNull()
  link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  expect(f.press).toHaveBeenCalledWith('markdown-action', 'https://example.com/')
  f.press.mockClear()
  link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }))
  expect(f.press).not.toHaveBeenCalled()
  expect(f.submit).not.toHaveBeenCalled()
})

it('keeps embedded fences and markup literal inside native code with its gutter', async () => {
  const f = await mount({ nativeUi: { status: 'live', tree: { kind: 'code', source: '```\n<script>bad()</script>', language: 'html', path: 'fixture.html', startLine: 9, format: 'source', wrap: 'wrap' } } })
  await vi.waitFor(() => expect(f.root.querySelector('code')).not.toBeNull())
  const code = f.root.querySelector('code')!
  expect(code).not.toBeNull()
  expect([...f.root.querySelectorAll('code')].map(line => line.textContent).join('\n')).toBe('```\n<script>bad()</script>')
  expect(f.root.querySelector('script')).toBeNull()
  expect(f.root.textContent).not.toContain('fixture.html')
  expect([...f.root.querySelectorAll('.native-source-row [aria-hidden="true"]')].map(line => line.textContent)).toEqual(['9', '10'])
})


it('does not let native autofocus steal typing when an idle drawing appears', async () => {
  const f = await mount({})
  const message = f.root.querySelector('textarea[aria-label="Message"]')! as HTMLTextAreaElement
  message.value = 'Unsent draft'; message.focus()
  f.state.nativeUi = { status: 'live', tree: { kind: 'input', revision: 0, submitLabel: 'submit', actionId: 'field', label: 'Native focus', value: '', rows: 1, autoFocus: true } }
  await nextTick()
  expect(document.activeElement).toBe(message)
  const site = f.root.querySelector('[tabindex="0"]')! as HTMLElement
  site.focus()
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Native focus')
  expect(message.value).toBe('Unsent draft')
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  expect(f.returnFocus).toHaveBeenCalledOnce()
  expect(f.submit).not.toHaveBeenCalled()
})


it('applies native field replacements only after the latest local callback and shows its submit label', async () => {
  const input = { kind: 'input' as const, actionId: 'field', revision: 0, submitLabel: 'send', label: 'Rewritable', value: '', rows: 2, autoFocus: false }
  const f = await mount({ nativeUi: { status: 'live', tree: input } })
  const field = f.root.querySelector('textarea[aria-label="Rewritable"]')! as HTMLTextAreaElement
  field.focus(); await nextTick(); expect(f.root.textContent).toContain('Enter: send')
  field.value = 'first'; field.dispatchEvent(new Event('input', { bubbles: true }))
  field.value = 'second'; field.dispatchEvent(new Event('input', { bubbles: true }))
  f.state.nativeUi = { status: 'live', tree: { ...input, value: 'native first', revision: 1 } }; await nextTick()
  expect(field.value).toBe('second')
  f.state.nativeUi = { status: 'live', tree: { ...input, value: 'native second', revision: 2 } }; await nextTick()
  expect(field.value).toBe('native second')
  expect(f.field).toHaveBeenLastCalledWith({ actionId: 'field', revision: 2, kind: 'change', value: 'second' })
})


it('renders nested text and links inline without hiding a text-only nested surface', async () => {
  const f = await mount({ nativeUi: { status: 'live', tree: { kind: 'text', text: '', style: { dir: 'rtl', weight: 'regular', bold: true }, children: [
    { kind: 'text', text: 'Hello ', style: { italic: true, mono: true } },
    { kind: 'link', href: 'https://example.com/', children: [{ kind: 'text', text: 'world', style: { underline: true } }] },
    { kind: 'link', children: [{ kind: 'text', text: '<script>bad()</script>' }] },
  ] } } })
  const strip = f.root.querySelector('[data-testid="composer-session-strip"]')!
  expect(strip).not.toBeNull()
  expect(strip.textContent).toContain('Hello world<script>bad()</script>')
  expect(strip.querySelector('script')).toBeNull()
  expect(strip.querySelectorAll('a')).toHaveLength(1)
  expect(strip.querySelector('a')?.getAttribute('href')).toBe('https://example.com/')
  expect(strip.querySelector('[dir="rtl"]')?.classList.contains('font-normal')).toBe(true)
  expect(strip.querySelector('[dir="rtl"]')?.classList.contains('font-semibold')).toBe(false)
  expect(strip.querySelector('.italic.font-mono')?.textContent).toBe('Hello ')
  expect(f.press).not.toHaveBeenCalled()
  expect(f.submit).not.toHaveBeenCalled()
})


it('routes native Link primary, modified and middle activation through the surface opener without submitting chat', async () => {
  const open = vi.spyOn(sdkFe, 'openLink').mockImplementation(() => {})
  onTestFinished(() => open.mockRestore())
  const f = await mount({ nativeUi: { status: 'live', tree: { kind: 'link', href: 'https://example.test/releases', children: [{ kind: 'text', text: 'Release notes' }] } } })
  const draft = f.root.querySelector('textarea')!; draft.value = 'Keep this unsent release review.'
  const link = f.root.querySelector('a')!
  for (const options of [{}, { ctrlKey: true }, { metaKey: true }, { shiftKey: true }]) {
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, ...options })
    link.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
  }
  const middle = new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true })
  link.dispatchEvent(middle)
  expect(middle.defaultPrevented).toBe(true)
  expect(open).toHaveBeenCalledTimes(5)
  expect(open.mock.calls.every(([href]) => href === 'https://example.test/releases')).toBe(true)
  link.dispatchEvent(new MouseEvent('auxclick', { button: 2, bubbles: true, cancelable: true }))
  expect(open).toHaveBeenCalledTimes(5)
  expect(draft.value).toBe('Keep this unsent release review.')
  expect(f.press).not.toHaveBeenCalled()
  expect(f.submit).not.toHaveBeenCalled()
})


it('applies native Box direction, spacing, dimensions and hidden state without submitting chat', async () => {
  const box = { kind: 'box' as const, layout: { flexDirection: 'row' as const, gap: 'sm' as const, paddingX: 2, width: '100%', alignItems: 'center' as const }, children: [{ kind: 'button' as const, label: 'First' }, { kind: 'text' as const, text: 'Second' }] }
  const f = await mount({ nativeUi: { status: 'live', tree: box } })
  const element = f.root.querySelector('.native-box')! as HTMLElement
  expect(element.style.flexDirection).toBe('row')
  expect(element.style.gap).toBe('0.5rem')
  expect(element.style.paddingLeft).toBe('2ch')
  expect(element.style.paddingRight).toBe('2ch')
  expect(element.style.width).toBe('100%')
  expect(element.style.alignItems).toBe('center')
  f.state.nativeUi = { status: 'live', tree: { ...box, layout: { display: 'none' } } }; await nextTick()
  expect(element.style.display).toBe('none')
  expect(f.submit).not.toHaveBeenCalled()
})


it('keeps static SVG in an image and interactive SVG in an opaque scriptless frame', async () => {
  const source = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50" onload="bad()"><script>bad()</script><style>rect:hover{fill:red}</style><rect width="20" height="20"><title>Hover</title><animate attributeName="opacity" values="0;1" dur="1s"/></rect><a href="https://example.com/">external</a></svg>'
  const node = { kind: 'svg' as const, source, alt: 'Native drawing', width: 100, interactive: false }
  const f = await mount({ nativeUi: { status: 'live', tree: node } })
  const image = f.root.querySelector('img')!
  expect(image.alt).toBe('Native drawing')
  const decoded = decodeURIComponent(image.src.split(',')[1]!)
  expect(decoded).not.toContain('<script'); expect(decoded).not.toContain('onload'); expect(decoded).not.toContain('https://example.com/')
  expect(f.root.querySelector('.native-extension-surface svg')).toBeNull()
  f.state.nativeUi = { status: 'live', tree: { ...node, interactive: true } }; await nextTick()
  const frame = f.root.querySelector('iframe')!
  expect(frame.getAttribute('sandbox')).toBe('')
  expect(frame.title).toBe('Native drawing')
  const sizingImage = frame.parentElement!.querySelector('img')!
  expect(sizingImage.getAttribute('aria-hidden')).toBe('true')
  expect(sizingImage.alt).toBe('')
  expect(sizingImage.style.width).toBe('100px')
  expect(sizingImage.style.aspectRatio).toBe('auto 2')
  expect(frame.style.width).toBe('')
  expect(frame.srcdoc).toContain('width: 100% !important')
  expect(frame.srcdoc).toContain('height: 100% !important')
  expect(frame.srcdoc).toContain("script-src 'none'")
  expect(frame.srcdoc).toContain('<animate'); expect(frame.srcdoc).toContain('rect:hover')
  expect(frame.srcdoc).not.toContain('<script'); expect(frame.srcdoc).not.toContain('onload')
  expect(f.root.querySelector('.native-extension-surface svg')).toBeNull()
  f.state.nativeUi = { status: 'live', tree: { ...node, source: '<not-svg/>' } }; await nextTick()
  expect(f.root.querySelector('img,iframe')).toBeNull(); expect(f.root.textContent).toContain('Native drawing')
})


it('normalizes an SVG without xmlns and preserves its internal references', async () => {
  const drawing = prepareClaudeSvg('<svg viewBox="0 0 10 5"><defs><path id="shape" d="M0 0h5v5z"/></defs><use href="#shape"/></svg>')!
  const parsed = new DOMParser().parseFromString(drawing.source, 'image/svg+xml')
  expect(parsed.documentElement.namespaceURI).toBe('http://www.w3.org/2000/svg')
  expect(parsed.querySelector('use')?.namespaceURI).toBe('http://www.w3.org/2000/svg')
  expect(parsed.querySelector('use')?.getAttribute('href')).toBe('#shape')
  expect(drawing.ratio).toBe(2)
})


it('preserves intrinsic SVG dimensions while fitting only the scriptless frame copy', () => {
  const drawing = prepareClaudeSvg('<svg xmlns="http://www.w3.org/2000/svg" width="180" height="48" viewBox="0 0 180 48" style="width:180px!important;height:48px!important"><rect width="180" height="48"/></svg>')!
  const intrinsic = new DOMParser().parseFromString(drawing.source, 'image/svg+xml').querySelector('svg')!
  const framed = new DOMParser().parseFromString(drawing.frameSource, 'image/svg+xml').querySelector('svg')!
  expect(intrinsic.getAttribute('width')).toBe('180')
  expect(intrinsic.getAttribute('height')).toBe('48')
  expect(intrinsic.style.width).toBe('180px')
  expect(framed.style.width).toBe('100%')
  expect(framed.style.height).toBe('100%')
  expect(framed.style.getPropertyPriority('width')).toBe('important')
  expect(drawing.ratio).toBe(3.75)
})


it('renders inline Button content as one named action and focuses only on site entry', async () => {
  const f = await mount({ nativeUi: { status: 'live', tree: { kind: 'button', label: 'Save changes', actionId: 'save', variant: 'primary', dimColor: true, autoFocus: true,
    children: [{ kind: 'text', text: 'Save ' }, { kind: 'text', text: 'changes', style: { bold: true } }] } } })
  const editor = f.root.querySelector('textarea')!; editor.focus(); await nextTick()
  expect(document.activeElement).toBe(editor)
  const button = f.root.querySelector<HTMLButtonElement>('button:not([aria-label="Session tools"])')!
  expect(button.getAttribute('aria-label')).toBe('Save changes')
  expect(button.querySelector('.font-semibold')?.textContent).toBe('changes')
  expect(button.classList.contains('bg-blue-400/[0.12]')).toBe(true)
  expect(button.classList.contains('opacity-60')).toBe(true)
  expect(button.querySelector('.native-text-run--dim')).toBeNull()
  f.root.querySelector<HTMLElement>('[tabindex="0"]')!.focus()
  expect(document.activeElement).toBe(button)
  button.querySelector('span')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  expect(f.press).toHaveBeenCalledExactlyOnceWith('save', undefined)
  expect(f.submit).not.toHaveBeenCalled()
  f.state.nativeUi = { status: 'live', tree: { kind: 'button', label: 'Dismiss controls', role: 'dismiss', actionId: 'close' } }; await nextTick()
  const dismiss = f.root.querySelector<HTMLButtonElement>('button:not([aria-label="Session tools"])')!
  expect(dismiss.getAttribute('aria-label')).toBe('Dismiss controls')
  expect(dismiss.textContent?.trim()).toBe('×')
  dismiss.click(); expect(f.press).toHaveBeenLastCalledWith('close', undefined)
})


it('paints native Box and nested Text without applying border dimming to descendants', async () => {
  const f = await mount({ nativeUi: { status: 'live', tree: { kind: 'box', paint: { borderStyle: 'round', borderColor: 'warning', borderDimColor: true, backgroundColor: 'navy' }, children: [
    { kind: 'text', text: 'Outer', style: { color: 'success', backgroundColor: 'rgb(1, 2, 3)' }, children: [{ kind: 'text', text: ' inner', style: { color: 'rebeccapurple' } }] },
  ] } } })
  const box = f.root.querySelector<HTMLElement>('.native-box')!
  expect(box.style.backgroundColor).toBe('navy')
  expect(box.style.borderStyle).toBe('solid')
  expect(box.style.borderRadius).toBe('0.375rem')
  expect(box.getAttribute('data-native-border-dim')).toBe('true')
  expect(box.style.opacity).toBe('')
  expect(box.style.getPropertyValue('--native-border-color')).toBe('#facc15')
  const outer = box.querySelector<HTMLElement>('span')!
  expect(outer.style.color).toBe('rgb(74, 222, 128)')
  expect(outer.style.backgroundColor).toBe('rgb(1, 2, 3)')
  expect(outer.querySelector<HTMLElement>('.native-inline-text')!.style.color).toBe('rebeccapurple')
})

it('accepts browser colors while refusing strings that try to introduce CSS rules or resources', async () => {
  expect(claudeUiColor('rebeccapurple')).toBe('rebeccapurple')
  expect(claudeUiColor('rgb(12, 34, 56)')).toBe('rgb(12, 34, 56)')
  for (const value of ['red;position:fixed', 'url(https://example.com/a)', '<style>body{display:none}</style>', '__proto__']) expect(claudeUiColor(value)).toBeUndefined()
  expect(claudeUiBoxPaint({ borderStyle: 'doubleSingle' })).toMatchObject({ borderTopStyle: 'double', borderLeftStyle: 'solid' })
  expect(claudeUiBoxPaint({ borderStyle: 'singleDouble' })).toMatchObject({ borderTopStyle: 'solid', borderLeftStyle: 'double' })
  expect(claudeUiBoxPaint({ borderStyle: 'quote' })).toMatchObject({ borderWidth: '0', borderLeftWidth: '2px' })
  expect(claudeUiBoxPaint({ borderStyle: 'url(https://example.com)' }).borderStyle).toBeUndefined()
})


it('applies plugin-scoped groups and keyed Box reveals locally without pressing or stealing focus', async () => {
  const group = JSON.stringify(['fixture', 'shared']), foreign = JSON.stringify(['other', 'shared'])
  const f = await mount({ nativeUi: { status: 'live', tree: { kind: 'box', boxKey: 'outer', children: [
    { kind: 'text', text: 'Trigger', hover: { group, text: { color: 'red' } } },
    { kind: 'text', text: 'Peer', hover: { group, text: { color: 'red' } } },
    { kind: 'text', text: 'Foreign', hover: { group: foreign, text: { color: 'red' } } },
    { kind: 'text', text: 'Local', hover: { text: { bold: true } } },
    { kind: 'box', layout: { display: 'none' }, hover: { layout: { display: 'flex' } }, children: [{ kind: 'text', text: 'Revealed' }] },
    { kind: 'box', boxKey: 'inner', children: [{ kind: 'text', text: 'Nested', hover: { text: { italic: true } } }] },
  ] } } })
  const spans = () => [...f.root.querySelectorAll<HTMLElement>('span')]
  const find = (text: string) => spans().find(span => span.textContent === text)!
  const editor = f.root.querySelector('textarea')!; editor.focus()
  expect(find('Revealed').parentElement!.style.display).toBe('none')
  find('Trigger').dispatchEvent(new MouseEvent('pointerover', { bubbles: true }))
  await nextTick()
  expect(find('Trigger').style.color).toBe('red')
  expect(find('Peer').style.color).toBe('red')
  expect(find('Foreign').style.color).toBe('')
  expect(find('Local').style.fontWeight).toBe('600')
  expect(find('Revealed').parentElement!.style.display).toBe('flex')
  expect(find('Nested').classList.contains('italic')).toBe(false)
  expect(document.activeElement).toBe(editor)
  expect(f.press).not.toHaveBeenCalled()
  find('Trigger').dispatchEvent(new MouseEvent('pointerout', { bubbles: true, relatedTarget: find('Nested') }))
  find('Nested').dispatchEvent(new MouseEvent('pointerover', { bubbles: true }))
  await nextTick()
  expect(find('Peer').style.color).toBe('')
  expect(find('Nested').classList.contains('italic')).toBe(true)
  f.root.querySelector<HTMLElement>('[tabindex="0"]')!.dispatchEvent(new MouseEvent('pointerleave', { relatedTarget: editor }))
  await nextTick()
  expect(find('Revealed').parentElement!.style.display).toBe('none')
  expect(find('Nested').classList.contains('italic')).toBe(false)
  f.state.nativeUi = { status: 'error', message: 'fixture detached' }; await nextTick()
  expect(f.root.querySelectorAll('.native-box')).toHaveLength(0)
})

it('resets nested native text styles per run, including explicit false hover values', async () => {
  const f = await mount({ nativeUi: { status: 'live', tree: { kind: 'box', boxKey: 'review', children: [
    { kind: 'text', text: 'Parent ', style: { bold: true, italic: true, underline: true, strikethrough: true, dimColor: true }, children: [
      { kind: 'text', text: 'Plain', style: { bold: false, italic: false, underline: false, strikethrough: false, dimColor: false } },
      { kind: 'text', text: 'Inherited' },
      { kind: 'text', text: 'Hover reset', hover: { text: { bold: false, italic: false, underline: false, strikethrough: false, dimColor: false } } },
    ] },
  ] } } })
  const run = (text: string) => [...f.root.querySelectorAll<HTMLElement>('.native-text-run')].find(element => element.textContent === text)!
  const parent = run('Parent '), plain = run('Plain'), inherited = run('Inherited'), reset = run('Hover reset')
  expect(parent.style.textDecorationLine).toBe('underline line-through')
  expect(parent.classList.contains('native-text-run--dim')).toBe(true)
  expect(parent.style.opacity).toBe('')
  expect(plain.style.textDecorationLine).toBe('none')
  expect(plain.classList.contains('native-text-run--dim')).toBe(false)
  expect(plain.parentElement!.style.fontStyle).toBe('normal')
  expect(plain.parentElement!.style.fontWeight).toBe('400')
  expect(inherited.style.textDecorationLine).toBe('underline line-through')
  expect(inherited.classList.contains('native-text-run--dim')).toBe(true)
  expect(reset.style.textDecorationLine).toBe('underline line-through')
  // No ancestor decoration or composited opacity can defeat the plain run's explicit reset.
  for (let node = plain.parentElement; node && node !== f.root; node = node.parentElement) {
    expect(node.style.textDecorationLine).toBe('')
    expect(node.classList.contains('underline')).toBe(false)
    expect(node.classList.contains('line-through')).toBe(false)
    expect(node.classList.contains('opacity-60')).toBe(false)
  }
  parent.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })); await nextTick()
  expect(reset.style.textDecorationLine).toBe('none')
  expect(reset.classList.contains('native-text-run--dim')).toBe(false)
  expect(reset.parentElement!.style.fontStyle).toBe('normal')
  expect(reset.parentElement!.style.fontWeight).toBe('400')
  expect(f.submit).not.toHaveBeenCalled()
  expect(f.press).not.toHaveBeenCalled()
})


it('shares named groups across placement roots only within the current attachment and view', async () => {
  const owner = ref<string | undefined>('attachment'), firstVisible = ref(true)
  const group = JSON.stringify(['fixture', 'review']), otherPlugin = JSON.stringify(['other-plugin', 'review'])
  const drawing = (name: string, scoped: string = group): ClaudeUiMountState => ({ status: 'live', tree: { kind: 'box', boxKey: name, children: [
    { kind: 'text', text: name, hover: { group: scoped, text: { color: 'red' } } },
    { kind: 'text', text: name + ' local', hover: { text: { italic: true } } },
  ] } })
  const site = (name: string, scoped?: string) => h(StatusLine, { nativeUi: drawing(name, scoped) })
  // Equal attachment strings in another provider still represent a separate window/view.
  const Foreign = defineComponent({ setup() { provideClaudeHoverGroups(() => 'attachment'); return () => h('div', [site('Foreign')]) } })
  const SelectedAgent = defineComponent({ setup() { provideClaudeHoverGroups(() => 'attachment'); return () => h('div', [site('Agent')]) } })
  const Main = defineComponent({ setup() {
    provideClaudeHoverGroups(() => owner.value)
    return () => h('div', [firstVisible.value && site('Trigger'), site('Peer'), site('Other plugin', otherPlugin), h(SelectedAgent)])
  } })
  const root = document.createElement('div'); document.body.append(root)
  app = createApp({ render: () => h('div', [h(Main), h(Foreign), h('textarea')]) }); app.mount(root)
  const expand = async () => { for (const button of root.querySelectorAll<HTMLButtonElement>('button[aria-label="Session tools"][aria-expanded="false"]')) button.click(); await nextTick() }
  await expand()
  const text = (name: string) => [...root.querySelectorAll<HTMLElement>('.native-inline-text')].find(element => element.textContent === name)!
  const enter = async (name: string) => { text(name).dispatchEvent(new MouseEvent('pointerover', { bubbles: true })); await nextTick() }
  const leave = async (name: string) => { text(name).closest<HTMLElement>('.native-extension-surface')!.dispatchEvent(new MouseEvent('pointerleave')); await nextTick() }
  const draft = root.querySelector('textarea')!; draft.value = 'Keep the independent draft.'; draft.focus()
  await enter('Trigger')
  expect(text('Peer').style.color).toBe('red')
  expect(text('Other plugin').style.color).toBe('')
  expect(text('Agent').style.color).toBe('')
  expect(text('Foreign').style.color).toBe('')
  expect(text('Trigger local').classList.contains('italic')).toBe(true)
  expect(text('Peer local').classList.contains('italic')).toBe(false)
  expect(document.activeElement).toBe(draft)
  owner.value = 'replacement'; await nextTick()
  expect(text('Peer').style.color).toBe('')
  await enter('Trigger'); expect(text('Peer').style.color).toBe('red')
  firstVisible.value = false; await nextTick(); expect(text('Peer').style.color).toBe('')
  firstVisible.value = true; await nextTick(); await expand()
  expect(text('Peer').style.color).toBe('')
  await enter('Trigger'); expect(text('Peer').style.color).toBe('red')
  await leave('Trigger'); expect(text('Peer').style.color).toBe('')
  await enter('Agent'); expect(text('Peer').style.color).toBe(''); await leave('Agent')
  await enter('Foreign'); expect(text('Peer').style.color).toBe(''); await leave('Foreign')
  owner.value = undefined; await nextTick()
  await enter('Trigger'); expect(text('Peer').style.color).toBe('')
  expect(draft.value).toBe('Keep the independent draft.')
})


it('settles a resting pointer for each new drawing without an unbounded paint loop or stale frame', () => {
  const previous = Object.getOwnPropertyDescriptor(document, 'elementFromPoint')
  onTestFinished(() => { if (previous) Object.defineProperty(document, 'elementFromPoint', previous); else delete (document as unknown as { elementFromPoint?: unknown }).elementFromPoint })
  const first = document.createElement('span'), second = document.createElement('span')
  document.body.append(first, second)
  let hit: Element = first, sequence = 0
  const frames = new Map<number, FrameRequestCallback>()
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => hit })
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { const id = ++sequence; frames.set(id, callback); return id })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id) })
  const tick = () => { const pending = [...frames.values()]; frames.clear(); pending.forEach(callback => callback(0)) }
  const surface = createClaudeHoverSurface(), firstHot = ref(false), secondHot = ref(false)
  const group = computed(() => 'original-plugin-review')
  surface.register({ element: first, underPointer: firstHot, group })
  surface.register({ element: second, underPointer: secondHot, group })
  surface.point({ target: first, clientX: 10, clientY: 10 } as unknown as PointerEvent)
  for (let frame = 0; frame < 8; frame++) { tick(); surface.refresh() }
  expect(frames.size).toBe(0)
  expect(firstHot.value).toBe(true)
  for (let drawing = 0; drawing < 12; drawing++) {
    hit = drawing % 2 ? document.body : second
    surface.invalidate(); surface.invalidate()
    expect(frames.size).toBe(1)
    tick()
    expect(firstHot.value).toBe(false)
    expect(secondHot.value).toBe(drawing % 2 === 0)
    expect(surface.groups.value.has(group.value)).toBe(drawing % 2 === 0)
    for (let frame = 0; frame < 8; frame++) { surface.refresh(); tick() }
    surface.refresh(); expect(frames.size).toBe(0)
  }
  surface.invalidate()
  const stale = [...frames.values()][0]!
  surface.dispose()
  expect(frames.size).toBe(0)
  hit = first; stale(0)
  expect(firstHot.value).toBe(false); expect(secondHot.value).toBe(false)
  expect(surface.groups.value.size).toBe(0)
  surface.invalidate(); expect(frames.size).toBe(0)
})


it('limits duplicate sibling Box keys to the first scope and restores nested inverse colors', async () => {
  const f = await mount({ nativeUi: { status: 'live', tree: { kind: 'box', children: [
    { kind: 'box', boxKey: 'same', children: [{ kind: 'text', text: 'First', hover: { text: { color: 'red' } } }] },
    { kind: 'box', boxKey: 'same', children: [{ kind: 'text', text: 'Duplicate', hover: { text: { color: 'red' } } }] },
    { kind: 'text', text: 'Inverse', style: { color: 'blue', backgroundColor: 'yellow', inverse: true }, children: [{ kind: 'text', text: 'Normal', style: { inverse: false } }] },
  ] } } })
  const first = [...f.root.querySelectorAll<HTMLElement>('span')].find(span => span.textContent === 'First')!
  const duplicate = [...f.root.querySelectorAll<HTMLElement>('span')].find(span => span.textContent === 'Duplicate')!
  first.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })); await nextTick()
  expect(first.style.color).toBe('red')
  duplicate.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })); await nextTick()
  expect(duplicate.style.color).toBe('')
  const normal = [...f.root.querySelectorAll<HTMLElement>('span')].find(span => span.textContent === 'Normal')!
  expect(normal.parentElement!.style.color).toBe('yellow')
  expect(normal.parentElement!.style.backgroundColor).toBe('blue')
  expect(normal.style.color).toBe('blue')
  expect(normal.style.backgroundColor).toBe('yellow')
})


it('dispatches native hotkeys to the last visible Button while preserving fields and modified keys', async () => {
  const f = await mount({ nativeUi: { status: 'live', tree: { kind: 'box', children: [
    { kind: 'button', label: 'First', hotkey: 'w', actionId: 'first' },
    { kind: 'button', label: 'Last', hotkey: 'w', actionId: 'last' },
    { kind: 'box', layout: { display: 'none' }, children: [{ kind: 'button', label: 'Hidden', hotkey: 'w', actionId: 'hidden' }] },
    { kind: 'button', label: 'Disabled', hotkey: 'w' },
    { kind: 'input', actionId: 'field', revision: 0, label: 'Native edit', value: '', rows: 1, submitLabel: 'send', autoFocus: false },
    { kind: 'select', actionId: 'choice', revision: 0, label: 'Native choice', value: 'a', options: [{ value: 'a', label: 'A' }], autoFocus: false },
  ] } } })
  const site = f.root.querySelector<HTMLElement>('[tabindex="0"]')!; site.focus()
  const key = new KeyboardEvent('keydown', { key: 'W', shiftKey: true, bubbles: true, cancelable: true }); site.dispatchEvent(key)
  expect(key.defaultPrevented).toBe(true)
  expect(f.press).toHaveBeenCalledExactlyOnceWith('last', undefined)
  expect(f.root.querySelector<HTMLButtonElement>('button:not([aria-label="Session tools"])')!.getAttribute('aria-keyshortcuts')).toBe('w')
  for (const init of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { isComposing: true }]) {
    const event = new KeyboardEvent('keydown', { key: 'w', bubbles: true, cancelable: true, ...init }); site.dispatchEvent(event); expect(event.defaultPrevented).toBe(false)
  }
  for (const field of [f.root.querySelector('textarea[aria-label="Native edit"]')!, f.root.querySelector('[role=combobox]')!]) {
    const event = new KeyboardEvent('keydown', { key: 'w', bubbles: true, cancelable: true }); field.dispatchEvent(event); expect(event.defaultPrevented).toBe(false)
  }
  const editable = document.createElement('div'); editable.setAttribute('contenteditable', 'true'); site.append(editable)
  const typing = new KeyboardEvent('keydown', { key: 'w', bubbles: true, cancelable: true }); editable.dispatchEvent(typing)
  expect(typing.defaultPrevented).toBe(false)
  expect(f.press).toHaveBeenCalledTimes(1); expect(f.submit).not.toHaveBeenCalled()
})

it('preserves native Shift+Tab focus order and lets IME consume Escape before returning to the composer', async () => {
  const f = await mount({ statusLine: '/fixture', cwd: '/fixture', nativeUi: live })
  const site = f.root.querySelector<HTMLElement>('[tabindex="0"]')!
  const tab = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }); site.dispatchEvent(tab)
  expect(tab.defaultPrevented).toBe(false); expect(f.phase).not.toHaveBeenCalled()
  const contextTab = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }); f.root.querySelector<HTMLButtonElement>('button:not([aria-label="Session tools"])')!.dispatchEvent(contextTab)
  expect(contextTab.defaultPrevented).toBe(false); expect(f.phase).not.toHaveBeenCalled()
  const composing = new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }); site.dispatchEvent(composing)
  expect(composing.defaultPrevented).toBe(false); expect(f.returnFocus).not.toHaveBeenCalled()
  const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }); site.dispatchEvent(escape)
  expect(escape.defaultPrevented).toBe(true); expect(f.returnFocus).toHaveBeenCalledOnce()
})


it('reports native focus ownership and applies current redirects without echo or stealing composer focus', async () => {
  const windowFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  try {
    const f = await mount({ nativeUi: { status: 'live', tree: { kind: 'box', children: [
      { kind: 'button', label: 'Start', actionId: 'press', focusId: 'first' },
      { kind: 'input', label: 'Destination', actionId: 'input', focusId: 'second', revision: 0, value: '', rows: 1, autoFocus: false, submitLabel: 'send' },
    ] } } })
    const button = f.root.querySelector<HTMLButtonElement>('[data-native-focus-id="first"]')!, field = f.root.querySelector<HTMLTextAreaElement>('[data-native-focus-id="second"]')!
    button.focus()
    expect(f.focusReport).toHaveBeenLastCalledWith({ revision: 1, isHeld: true, focusId: 'first', by: 'person' })
    f.state.nativeFocus = { revision: 1, moved: true, focusId: 'second' }; await nextTick()
    expect(document.activeElement).toBe(field); expect(f.focusReport).toHaveBeenCalledTimes(1)
    field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    f.state.nativeFocus = { revision: 1, moved: true, focusId: 'first' }; await nextTick(); expect(document.activeElement).toBe(field)
    field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    button.focus(); expect(f.focusReport).toHaveBeenLastCalledWith({ revision: 2, isHeld: true, focusId: 'first', by: 'person' })
    f.state.nativeFocus = { revision: 1, moved: true, focusId: 'second' }; await nextTick(); expect(document.activeElement).toBe(button)
    f.state.nativeFocus = { revision: 2, moved: true, focusId: 'foreign' }; await nextTick(); expect(document.activeElement).toBe(button)
    const composer = f.root.querySelector<HTMLTextAreaElement>('[aria-label="Message"]')!; composer.focus()
    expect(f.focusReport).toHaveBeenLastCalledWith({ revision: 3, isHeld: false, by: 'person' })
    f.state.nativeFocus = { revision: 3, moved: true, focusId: 'second' }; await nextTick(); expect(document.activeElement).toBe(composer)
  } finally { windowFocus.mockRestore() }
})

it('attributes site-entry autofocus to the plugin and never re-runs it for a native container redirect', async () => {
  const windowFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  try {
    const f = await mount({ nativeUi: { status: 'live', tree: { kind: 'button', label: 'Auto', actionId: 'press', focusId: 'auto', autoFocus: true } } })
    const site = f.root.querySelector<HTMLElement>('[tabindex="0"]')!; site.focus()
    expect(f.focusReport).toHaveBeenCalledExactlyOnceWith({ revision: 1, isHeld: true, focusId: 'auto', by: 'auto' })
    f.state.nativeFocus = { revision: 1, moved: true, focusId: null }; await nextTick()
    expect(document.activeElement).toBe(site); expect(f.focusReport).toHaveBeenCalledTimes(1)
  } finally { windowFocus.mockRestore() }
})


it('reveals the native field label with focus without scrolling the conversation', async () => {
  const windowFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  try {
    const f = await mount({ nativeUi: { status: 'live', tree: { kind: 'box', children: [
      { kind: 'button', label: 'Start', actionId: 'press', focusId: 'first' },
      { kind: 'input', label: 'Below viewport', actionId: 'input', focusId: 'second', revision: 0, value: '', rows: 1, autoFocus: false, submitLabel: 'send' },
    ] } } })
    const site = f.root.querySelector<HTMLElement>('.native-extension-surface')!, field = f.root.querySelector<HTMLTextAreaElement>('[data-native-focus-id="second"]')!
    vi.spyOn(site, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 300, 50))
    vi.spyOn(field, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 180, 100, 30))
    vi.spyOn(field.closest('label')!, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 150, 100, 70))
    f.root.querySelector<HTMLButtonElement>('[data-native-focus-id="first"]')!.focus()
    const outsideScroll = document.documentElement.scrollTop
    f.state.nativeFocus = { revision: 1, moved: true, focusId: 'second' }; await nextTick()
    expect(document.activeElement).toBe(field); expect(site.scrollTop).toBe(50)
    expect(document.documentElement.scrollTop).toBe(outsideScroll)
  } finally { windowFocus.mockRestore() }
})


it('renders native diff hunks with their own line numbers, markers and literal source', async () => {
  const f = await mount({ nativeUi: { status: 'live', tree: { kind: 'code', source: '--- a/secret.ts\n+++ b/secret.ts\n@@ -4,2 +8,2 @@\n keep\n-<script>old()</script>\n+<img onerror="bad()">\n', path: 'secret.ts', startLine: 900, format: 'diff', wrap: 'truncate-end' } } })
  const rows = f.root.querySelectorAll('[data-diff-kind]')
  expect(rows).toHaveLength(4)
  expect(rows[1].textContent).toContain('4')
  expect(rows[1].textContent).toContain('8')
  expect(rows[2].getAttribute('data-diff-kind')).toBe('remove')
  expect(rows[3].getAttribute('data-diff-kind')).toBe('add')
  expect(rows[3].querySelector('code')?.textContent).toBe('<img onerror="bad()">')
  expect(f.root.querySelector('img, script')).toBeNull()
  expect(f.root.textContent).not.toContain('secret.ts')
  expect(f.root.textContent).not.toContain('900')
})

it('falls back to literal unnumbered source for a truncated native diff', async () => {
  const source = '@@ -1,2 +1,2 @@\n-only one'
  const f = await mount({ nativeUi: { status: 'live', tree: { kind: 'code', source, startLine: 900, format: 'diff', wrap: 'wrap' } } })
  await vi.waitFor(() => expect(f.root.querySelector('code')).not.toBeNull())
  expect([...f.root.querySelectorAll('code')].map(line => line.textContent).join('\n')).toBe(source)
  expect(f.root.querySelector('[data-diff-kind]')).toBeNull()
  expect(f.root.querySelector('pre[aria-hidden="true"]')).toBeNull()
})


it('keeps the native input submit hint mounted across blur so following actions do not move', async () => {
  const f = await mount({ nativeUi: { status: 'live', tree: { kind: 'input', actionId: 'field', revision: 0, value: '', rows: 1, autoFocus: false, submitLabel: 'Send', label: 'Draft' } } })
  const input = f.root.querySelector<HTMLTextAreaElement>('textarea[aria-label="Draft"]')!, hint = [...f.root.querySelectorAll('span')].find(item => item.textContent === 'Enter: Send')!
  expect(hint.getAttribute('aria-hidden')).toBe('true')
  input.focus(); await nextTick()
  expect(getComputedStyle(hint).visibility).toBe('visible')
  input.blur(); await nextTick()
  expect(hint.isConnected).toBe(true); expect(getComputedStyle(hint).visibility).toBe('hidden')
  expect(hint.getAttribute('aria-hidden')).toBe('true')
})


it('starts session tools collapsed and expands them without submitting or replacing the composer', async () => {
  const f = await mount({ statusLine: '/fixture', nativeUi: live }, false)
  const toggle = f.root.querySelector<HTMLButtonElement>('button[aria-label="Session tools"]')!
  const site = f.root.querySelector<HTMLElement>('.native-extension-surface')!
  const editor = f.root.querySelector('textarea')!; editor.value = 'Unsent draft'
  expect(toggle.getAttribute('aria-expanded')).toBe('false'); expect(site.style.display).toBe('none')
  toggle.click(); await nextTick()
  expect(toggle.getAttribute('aria-expanded')).toBe('true'); expect(site.style.display).not.toBe('none')
  toggle.click(); await nextTick()
  expect(site.style.display).toBe('none'); expect(editor.value).toBe('Unsent draft'); expect(f.submit).not.toHaveBeenCalled()
})

it('collapses Session tools on a replacement attachment while keeping same-attachment redraws open', async () => {
  const f = await mount({ statusLine: '/release', nativeUi: live, attachmentScope: 'view:first' })
  const toggle = f.root.querySelector<HTMLButtonElement>('[aria-label="Session tools"]')!
  const control = f.root.querySelector<HTMLButtonElement>('[aria-label="Run fixture"]')!
  control.focus()
  expect(document.activeElement).toBe(control)

  f.state.nativeUi = { ...live }
  await nextTick()
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(document.activeElement).toBe(control)

  f.focusReport.mockClear()
  f.state.attachmentScope = 'view:replacement'
  await nextTick()
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  expect(document.activeElement).toBe(toggle)
  expect(f.focusReport).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ isHeld: false }))
  expect(f.submit).not.toHaveBeenCalled()
})

it.each(['native control', 'disclosure'])('returns focus from retired Session tools when the %s had focus', async focused => {
  const f = await mount({ statusLine: '/release', nativeUi: live })
  const editor = f.root.querySelector('textarea')!
  editor.value = 'Keep my release notes.'
  f.returnFocus.mockImplementation(() => editor.focus())
  const control = f.root.querySelector<HTMLButtonElement>('[aria-label="Run fixture"]')!
  const toggle = f.root.querySelector<HTMLButtonElement>('[aria-label="Session tools"]')!
  const active = focused === 'native control' ? control : toggle
  active.focus()
  expect(document.activeElement).toBe(active)
  f.focusReport.mockClear()

  f.state.nativeUi = { status: 'live', tree: { kind: 'unsupported', component: 'engine' } }
  await nextTick()
  expect(active.isConnected).toBe(false)
  expect(document.activeElement).toBe(editor)
  expect(f.returnFocus).toHaveBeenCalledOnce()
  if (focused === 'native control') {
    expect(f.focusReport).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ isHeld: false }))
  } else {
    expect(f.focusReport).not.toHaveBeenCalled()
  }
  expect(editor.value).toBe('Keep my release notes.')
  expect(f.submit).not.toHaveBeenCalled()
})

it('preserves the composer selection when Session tools withdraw in the background', async () => {
  const f = await mount({ statusLine: '/release', nativeUi: live })
  const editor = f.root.querySelector('textarea')!
  editor.value = 'Keep my release notes.'
  editor.focus()
  editor.setSelectionRange(5, 7)
  f.state.nativeUi = { status: 'live', tree: { kind: 'unsupported', component: 'engine' } }
  await nextTick()
  expect(document.activeElement).toBe(editor)
  expect([editor.selectionStart, editor.selectionEnd]).toEqual([5, 7])
  expect(f.returnFocus).not.toHaveBeenCalled()
})

it('maps native ANSI theme color forms through the same bounded status palette',()=>{
 expect(claudeUiColor('ansi:blue')).toBe('#60a5fa')
 expect(claudeUiColor('ansi:whiteBright')).toBe('#fafafa')
 expect(claudeUiColor('ansi256(196)')).toBe('rgb(255, 0, 0)')
 expect(claudeUiColor('ansi256(999)')).toBeUndefined()
 expect(claudeUiColor('ansi:not-a-color')).toBeUndefined()
})

it('reports Client focus as a held site without selecting its surrounding native container',async()=>{
 const id='9b08a63e-78f6-46c5-9134-c6c64de30937',tree={kind:'client' as const,id,keys:true,pointer:true,children:[{kind:'text' as const,text:'Native Client'}]}
 const f=await mount({nativeUi:{status:'live',tree}})
 const region=f.root.querySelector<HTMLElement>('[data-native-client]')!
 region.focus()
 const keyboard=f.root.querySelector<HTMLTextAreaElement>('[data-native-client-text-input]')!
 expect(document.activeElement).toBe(keyboard)
 expect(f.focusReport).toHaveBeenLastCalledWith(expect.objectContaining({isHeld:true,focusId:undefined}))
 f.state.nativeUi={status:'live',tree:{...tree,children:[{kind:'text',text:'Native Client redrawn'}]}};await nextTick()
 expect(f.root.querySelector('[data-native-client]')).toBe(region);expect(document.activeElement).toBe(keyboard)
})

it('commits Client field IME text once and defers native replacements until composition ends',async()=>{
 const input={kind:'input' as const,actionId:'client-ime',value:'initial',revision:0,rows:2,submitLabel:'send',autoFocus:false,label:'Client draft'}
 const client=(value:string,revision:number)=>({kind:'client' as const,id:'9b08a63e-78f6-46c5-9134-c6c64de30937',pointer:false,keys:true,children:[{...input,value,revision}]})
 const f=await mount({nativeUi:{status:'live',tree:client('initial',0)}})
 const field=f.root.querySelector<HTMLTextAreaElement>('[aria-label="Client draft"]')!;field.focus()
 field.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}))
 field.value='preedit';field.dispatchEvent(Object.assign(new Event('input',{bubbles:true}),{isComposing:true}))
 field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))
 expect(f.field).not.toHaveBeenCalled();expect(f.submit).not.toHaveBeenCalled()
 f.state.nativeUi={status:'live',tree:client('server replacement',0)};await nextTick();expect(field.value).toBe('preedit')
 field.value='完成';field.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'完成'}))
 field.dispatchEvent(Object.assign(new Event('input',{bubbles:true}),{isComposing:false}))
 expect(f.field).toHaveBeenCalledExactlyOnceWith({actionId:'client-ime',revision:1,kind:'change',value:'完成'})
 f.state.nativeUi={status:'live',tree:client('完成!',1)};await nextTick();expect(field.value).toBe('完成!');expect(document.activeElement).toBe(field)
 field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))
 expect(f.field).toHaveBeenLastCalledWith({actionId:'client-ime',revision:2,kind:'submit',value:'完成!'});expect(f.submit).not.toHaveBeenCalled()
})

it('updates resolved field paint without replacing focused drafts or emitting input', async () => {
  const input = { kind: 'input' as const, actionId: 'themed-field', revision: 0, value: '', rows: 2, autoFocus: false, submitLabel: 'Send', label: 'Themed draft', theme: { text: '#112233', inverseText: '#ddeeff' } }
  const f = await mount({ nativeUi: { status: 'live', tree: input } })
  const field = f.root.querySelector<HTMLTextAreaElement>('[aria-label="Themed draft"]')!
  field.focus(); field.value = 'Unsent local draft'; field.dispatchEvent(new Event('input', { bubbles: true }))
  f.field.mockClear()
  const label = field.closest('label')!
  expect(label.style.getPropertyValue('--native-field-text')).toBe('rgb(17, 34, 51)')
  f.state.nativeUi = { status: 'live', tree: { ...input, theme: { text: '#abcdef', inverseText: '#010203' } } }
  await nextTick()
  expect(f.root.querySelector('[aria-label="Themed draft"]')).toBe(field)
  expect(field.value).toBe('Unsent local draft'); expect(document.activeElement).toBe(field)
  expect(label.style.getPropertyValue('--native-field-text')).toBe('rgb(171, 205, 239)')
  expect(label.style.getPropertyValue('--native-field-inverse')).toBe('rgb(1, 2, 3)')
  expect(f.field).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled()
})

it('reports expanded native content only while it needs composer space', async () => {
  const f = await mount({ nativeUi: live }, false)
  expect(f.toolsExpanded).toHaveBeenLastCalledWith(false)
  const toggle = f.root.querySelector<HTMLButtonElement>('button[aria-label="Session tools"]')!
  toggle.click(); await nextTick()
  expect(f.toolsExpanded).toHaveBeenLastCalledWith(true)
  f.state.nativeUi = { status: 'disconnected' }; await nextTick()
  expect(f.toolsExpanded).toHaveBeenLastCalledWith(false)
  f.state.nativeUi = live; await nextTick()
  expect(f.toolsExpanded).toHaveBeenLastCalledWith(true)
  f.root.querySelector<HTMLButtonElement>('button[aria-label="Session tools"]')!.click(); await nextTick()
  expect(f.toolsExpanded).toHaveBeenLastCalledWith(false)
  expect(f.submit).not.toHaveBeenCalled()
})

it('reveals the focused field label on viewport resize without moving focus from the draft', async () => {
  const f = await mount({ nativeUi: { status: 'live', tree: { kind: 'input', revision: 0, submitLabel: 'send', actionId: 'field', focusId: 'keyed-field', label: 'Native draft', value: 'Retained input', rows: 2, autoFocus: false } } })
  await nextTick()
  const site = f.root.querySelector<HTMLElement>('.native-extension-surface')!, field = site.querySelector<HTMLElement>('[data-native-scroll-id]')!, input = site.querySelector<HTMLTextAreaElement>('textarea')!
  let height = 100, fieldHeight = 80
  expect(observedElements).toContain(site.querySelector('[data-native-scroll-content]'))
  Object.defineProperties(site, { clientHeight: { get: () => height }, scrollHeight: { value: 500 } })
  site.getBoundingClientRect = () => ({ top: 0, bottom: height, height, width: 300 }) as DOMRect
  field.getBoundingClientRect = () => ({ top: 300 - site.scrollTop, bottom: 300 + fieldHeight - site.scrollTop, height: fieldHeight, width: 300 }) as DOMRect
  input.focus()
  expect(site.scrollTop).toBe(280)
  fieldHeight = 96
  resizeObservers.forEach(callback => callback())
  await vi.waitFor(() => expect(site.scrollTop).toBe(296))
  expect(document.activeElement).toBe(input)
  height = 60
  resizeObservers.forEach(callback => callback())
  await vi.waitFor(() => expect(site.scrollTop).toBe(300))
  expect(document.activeElement).toBe(input)
  const draft = f.root.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!
  draft.focus(); site.scrollTop = 140
  height = 100; resizeObservers.forEach(callback => callback())
  expect(site.scrollTop).toBe(140)
  expect(document.activeElement).toBe(draft)
})

it('reveals a focused native field after a same-height sibling reorder without undoing a later scroll', async () => {
  let frameId = 0
  const frames = new Map<number, FrameRequestCallback>()
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++frameId, callback)
    return frameId
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  const flushFrame = async () => {
    await nextTick()
    await Promise.resolve()
    for (const [id, callback] of [...frames]) {
      if (frames.delete(id)) callback(0)
    }
  }
  const input = { kind: 'input' as const, revision: 0, submitLabel: 'Save', actionId: 'notes',
    focusId: 'native-notes', label: 'Migration notes', value: 'Retained input', rows: 2, autoFocus: false }
  const checklist = { ...input, actionId: 'checklist', focusId: 'native-checklist', label: 'Release checklist' }
  const drawing = (children: ClaudeUiNode[]): ClaudeUiMountState => ({ status: 'live', tree: { kind: 'box', children } })
  const f = await mount({ nativeUi: drawing([input, checklist]) })
  const site = f.root.querySelector<HTMLElement>('.native-extension-surface')!
  const control = site.querySelector<HTMLTextAreaElement>('[aria-label="Migration notes"]')!
  const field = control.closest('label')!
  const siblings = field.parentElement!
  Object.defineProperties(site, { clientHeight: { value: 100 }, scrollHeight: { value: 160 } })
  site.getBoundingClientRect = () => ({ top: 0, bottom: 100, height: 100, width: 300 }) as DOMRect
  field.getBoundingClientRect = () => {
    const top = (siblings.firstElementChild === field ? 0 : 80) - site.scrollTop
    return { top, bottom: top + 80, height: 80, width: 300 } as DOMRect
  }
  control.focus()
  await flushFrame()
  expect(site.scrollTop).toBe(0)
  f.state.nativeUi = drawing([checklist, input])
  await flushFrame()
  expect(site.scrollTop).toBe(60)
  expect(document.activeElement).toBe(control)
  expect(control.value).toBe('Retained input')
  site.scrollTop = 0
  f.state.nativeUi = drawing([checklist, input, { kind: 'text', text: 'Checklist updated' }])
  await flushFrame()
  expect(site.scrollTop).toBe(0)
  expect(f.field).not.toHaveBeenCalled()
})

it('lets default text paragraphs choose their direction while plain nested runs share the paragraph', async () => {
  const tree: Extract<ClaudeUiNode, { kind: 'text' }> = { kind: 'text', text: '', children: [
    { kind: 'text', text: 'אבגדה', style: { bold: true } },
    { kind: 'text', text: '\nABC' },
    { kind: 'text', text: 'Explicit run', style: { dir: 'ltr' } },
  ] }
  const f = await mount({ nativeUi: { status: 'live', tree } })
  const outer = f.root.querySelector<HTMLElement>('.native-inline-text')!
  expect(outer.dir).toBe('auto')
  expect(outer.style.unicodeBidi).toBe('plaintext')
  const runs = outer.querySelectorAll<HTMLElement>('.native-inline-text')
  expect([...runs].map(run => run.getAttribute('dir'))).toEqual([null, null, 'ltr'])
  for (const dir of ['rtl', 'ltr'] as const) {
    f.state.nativeUi = { status: 'live', tree: { ...tree, style: { dir } } }
    await nextTick()
    expect(outer.dir).toBe(dir)
    expect(outer.style.unicodeBidi).toBe('isolate')
  }
})

it('truncates the original styled inline tree at measured width, redraws on resize and retires its measurement', async () => {
  let width = 6
  const oldRangeRect = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value(this: Range) { return [{ width: this.toString().length } as DOMRect] } })
  onTestFinished(() => { if (oldRangeRect) Object.defineProperty(Range.prototype, 'getClientRects', oldRangeRect); else Reflect.deleteProperty(Range.prototype, 'getClientRects') })
  const elementRect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return { width: this.textContent === '…' ? 1 : this.getAttribute('aria-hidden') === 'true' ? this.textContent!.length : width } as DOMRect
  })
  onTestFinished(() => elementRect.mockRestore())
  const tree: ClaudeUiMountState = { status: 'live', tree: { kind: 'text', text: 'ab', style: { wrap: 'truncate-middle' }, children: [
    { kind: 'text', text: 'cdef', style: { bold: true } },
    { kind: 'link', href: 'https://example.test/notes', children: [{ kind: 'text', text: 'ghij', style: { italic: true } }] },
  ] } }
  const f = await mount({ nativeUi: tree })
  const text = () => f.root.querySelector<HTMLElement>('[data-native-text-wrap="truncate-middle"]')!
  await vi.waitFor(() => expect(text().textContent).toBe('abc…ij'))
  expect(text().querySelector('a')?.textContent).toBe('ij')
  expect(text().querySelector('a')?.getAttribute('href')).toBe('https://example.test/notes')
  expect(text().querySelector('.font-semibold')?.textContent).toBe('c')
  const input = f.root.querySelector('textarea')!; input.value = 'Keep my draft'
  width = 8; resizeObservers.forEach(callback => callback()); await nextTick()
  expect(text().textContent).toBe('abcd…hij')
  expect(input.value).toBe('Keep my draft')
  expect(JSON.stringify(tree.tree)).toContain('cdef')
  app!.unmount(); app = undefined
  expect(document.body.querySelector('[aria-hidden="true"][data-native-text-wrap]')).toBeNull()
})

it.each([
  ['ab\ncdefghij', 'ab\nc…hij'],
  ['ABC אבגדהוזחטי XYZ', 'ABC…XYZ'],
])('measures disjoint text fragments without using their spatial bounding box: %s', async (value, expected) => {
  const oldRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value(this: Range) {
    // Separate line/directional fragments; their advance adds, unlike their bounds.
    return this.toString().split(/(\n|[א-ת]+)/u).filter(Boolean).map(fragment => ({ width: fragment === '\n' ? 0 : fragment.length }))
  } })
  onTestFinished(() => { if (oldRects) Object.defineProperty(Range.prototype, 'getClientRects', oldRects); else Reflect.deleteProperty(Range.prototype, 'getClientRects') })
  const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return { width: this.textContent === '…' ? 1 : this.getAttribute('aria-hidden') === 'true' ? Math.max(...value.split('\n').map(line => line.length)) : 7 } as DOMRect
  })
  onTestFinished(() => rect.mockRestore())
  const f = await mount({ nativeUi: { status: 'live', tree: { kind: 'text', text: value, style: { wrap: 'middle' } } } })
  await vi.waitFor(() => expect(f.root.querySelector('[data-native-text-wrap="middle"]')?.textContent).toBe(expected))
})

it('fits requested multiline rows to its site without losing long text, selection or field-only submission', async () => {
  vi.stubGlobal('innerHeight', 1600)
  const value = 'Long review\n' + 'detail '.repeat(2600) + '  '
  const input = { kind: 'input' as const, actionId: 'long-field', revision: 0, submitLabel: 'save', label: 'Release notes', value, rows: 80, autoFocus: false }
  const f = await mount({ nativeUi: { status: 'live', tree: input } })
  const control = f.root.querySelector<HTMLTextAreaElement>('textarea[aria-label="Release notes"]')!
  const label = control.closest('label')!, site = control.closest('[data-native-scroll-content]')!.parentElement!
  let siteHeight = 1300
  site.style.paddingTop = '10px'; site.style.paddingBottom = '10px'
  Object.defineProperty(site, 'clientHeight', { configurable: true, get: () => siteHeight })
  control.style.lineHeight = '20px'; control.style.padding = '0'; control.style.borderWidth = '0'
  vi.spyOn(label, 'getBoundingClientRect').mockReturnValue({ height: 240 } as DOMRect)
  vi.spyOn(control, 'getBoundingClientRect').mockReturnValue({ height: 200 } as DOMRect)
  control.focus(); control.setSelectionRange(700, 705)
  for (const notify of resizeObservers) notify()
  await vi.waitFor(() => expect(control.rows).toBe(62))
  expect(control.value).toBe(value); expect(control.maxLength).toBe(16384)
  siteHeight = 220; for (const notify of resizeObservers) notify()
  await vi.waitFor(() => expect(control.rows).toBe(8))
  expect(control.value).toBe(value); expect([control.selectionStart, control.selectionEnd]).toEqual([700, 705])
  expect(document.activeElement).toBe(control); expect(f.field).not.toHaveBeenCalled()
  control.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); await nextTick()
  expect(f.root.querySelector('[role=alert]')?.textContent).toContain('Shorten this field')
  expect(control.value).toBe(value); expect(f.field).not.toHaveBeenCalled()
  f.state.nativeUi = { status: 'live', tree: { ...input, value: 'Shorter native replacement', revision: 0 } }; await nextTick()
  expect(control.value).toBe('Shorter native replacement')
  const revised = 'Reviewed notes\n' + 'x'.repeat(15000) + '\nKeep trailing spaces.  '
  control.value = revised; control.dispatchEvent(new Event('input', { bubbles: true }))
  f.state.nativeUi = { status: 'live', tree: { ...input, value: 'Outdated native replacement', revision: 0 } }; await nextTick()
  expect(control.value).toBe(revised)
  control.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  expect(f.field).toHaveBeenLastCalledWith({ actionId: 'long-field', revision: 2, kind: 'submit', value: revised })
  await nextTick(); expect(f.root.querySelector('[role=alert]')).toBeNull()
  expect(f.submit).not.toHaveBeenCalled()
})


it('regrows an intrinsically sized native field after compact fitting without changing its draft or scroll', async () => {
  vi.stubGlobal('innerHeight', 900)
  const value = 'Release notes\n' + 'Preserved detail\n'.repeat(40)
  const f = await mount({ nativeUi: { status: 'live', tree: { kind: 'input', actionId: 'growing-field', revision: 0, submitLabel: 'save', label: 'Growing notes', value, rows: 80, autoFocus: false } } })
  const control = f.root.querySelector<HTMLTextAreaElement>('textarea[aria-label="Growing notes"]')!
  const label = control.closest('label')!, site = control.closest('[data-native-scroll-content]')!.parentElement!
  control.style.lineHeight = '20px'; control.style.padding = '0'; control.style.borderWidth = '0'
  let capacity = 60
  // The site's intrinsic height follows its field until the surrounding layout caps it.
  Object.defineProperty(site, 'clientHeight', { configurable: true, get: () => Math.min(capacity, control.rows * 20 + 40) })
  vi.spyOn(control, 'getBoundingClientRect').mockImplementation(() => ({ height: control.rows * 20 }) as DOMRect)
  vi.spyOn(label, 'getBoundingClientRect').mockImplementation(() => ({ height: control.rows * 20 + 40 }) as DOMRect)
  control.focus(); control.setSelectionRange(30, 35); control.scrollTop = 120; site.scrollTop = 45
  resizeObservers.forEach(notify => notify())
  await vi.waitFor(() => expect(control.rows).toBe(1))
  capacity = 300; resizeObservers.forEach(notify => notify())
  await vi.waitFor(() => expect(control.rows).toBe(13))
  expect(control.value).toBe(value)
  expect([control.selectionStart, control.selectionEnd]).toEqual([30, 35])
  expect(control.scrollTop).toBe(120); expect(site.scrollTop).toBe(45)
  expect(document.activeElement).toBe(control); expect(f.field).not.toHaveBeenCalled()
})


it('reserves a complete focused field and feedback row when its compact site is too short', async () => {
  const value = 'detail '.repeat(2600)
  const f = await mount({nativeUi:{status:'live',tree:{kind:'input',actionId:'notes',focusId:'notes-focus',revision:0,label:'Release notes',submitLabel:'save',value,rows:80,autoFocus:false}}})
  const strip = f.root.querySelector<HTMLElement>('[data-testid="composer-session-strip"]')!, site = f.root.querySelector<HTMLElement>('.native-extension-surface')!, field = site.querySelector<HTMLElement>('.native-field')!, control = field.querySelector<HTMLTextAreaElement>('textarea')!
  let fieldHeight = 60
  strip.getBoundingClientRect = () => ({height:128}) as DOMRect
  site.getBoundingClientRect = () => ({top:0,bottom:45,height:45}) as DOMRect
  field.getBoundingClientRect = () => ({top:0,bottom:fieldHeight,height:fieldHeight}) as DOMRect
  control.getBoundingClientRect = () => ({height:38}) as DOMRect
  Object.defineProperties(site,{clientHeight:{value:45},scrollHeight:{value:200}})
  site.style.paddingTop = '12px'; site.style.paddingBottom = '12px'
  control.style.lineHeight = '20px'; control.style.paddingTop = '8px'; control.style.paddingBottom = '8px'; control.style.borderTopWidth = '1px'; control.style.borderBottomWidth = '1px'
  control.focus(); await nextTick()
  expect(strip.style.minHeight).toBe('167px')
  control.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))
  await nextTick(); fieldHeight = 82
  resizeObservers.forEach(callback=>callback()); await nextTick()
  await vi.waitFor(() => expect(strip.style.minHeight).toBe('max(189px, min(107px, calc(var(--composer-available-height) * 0.5)))'))
  expect(field.querySelector('[role=alert]')?.textContent).toContain('Shorten this field')
  expect(control.value).toBe(value); expect(document.activeElement).toBe(control)
  expect(f.field).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled()
  f.root.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!.focus(); await nextTick()
  expect(strip.style.minHeight).toBe('min(107px, calc(var(--composer-available-height) * 0.5))')
})


it('retires Client composition and hidden keys on collapse while preserving its mounted state',async()=>{
 const tree={kind:'client' as const,id:'collapse-client',keys:true,pointer:true,children:[{kind:'text' as const,text:'Live native state'}]}
 const f=await mount({nativeUi:{status:'live',tree}})
 const region=f.root.querySelector<HTMLElement>('[data-native-client]')!
 const keyboard=f.root.querySelector<HTMLTextAreaElement>('[data-native-client-text-input]')!
 keyboard.focus();keyboard.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}))
 keyboard.dispatchEvent(new CompositionEvent('compositionupdate',{bubbles:true,data:'old'}))
 f.root.querySelector<HTMLButtonElement>('[aria-label="Session tools"]')!.click();await nextTick()
 f.clientInput.mockClear()
 keyboard.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'old'}))
 keyboard.dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,key:'x'}))
 expect(f.clientInput).not.toHaveBeenCalled()
 expect(document.activeElement).not.toBe(keyboard)
 expect(f.root.querySelector('[data-native-client-composition]')).toBeNull()
 expect(f.root.querySelector('[data-native-client]')).toBe(region)
 f.root.querySelector<HTMLButtonElement>('[aria-label="Session tools"]')!.click();await nextTick()
 const reopened=f.root.querySelector<HTMLTextAreaElement>('[data-native-client-text-input]')!
 expect(reopened).not.toBe(keyboard)
 reopened.focus();reopened.dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,key:'y'}))
 expect(f.clientInput).toHaveBeenCalledWith('collapse-client',{kind:'key',key:'y'})
 expect(f.root.querySelector('[data-native-client]')).toBe(region)
})


it('releases a captured Client pointer on collapse and discards its queued move',async()=>{
 const tree={kind:'client' as const,id:'pointer-client',keys:false,pointer:true,children:[{kind:'text' as const,text:'Pointer state'}]}
 const f=await mount({nativeUi:{status:'live',tree}})
 const region=f.root.querySelector<HTMLElement>('[data-native-client]')!
 const release=vi.fn();Object.assign(region,{setPointerCapture:vi.fn(),hasPointerCapture:()=>true,releasePointerCapture:release})
 const pointer=(type:string)=>{const event=new MouseEvent(type,{bubbles:true,clientX:4,clientY:5,buttons:1});Object.defineProperty(event,'pointerId',{value:7});region.dispatchEvent(event)}
 pointer('pointerdown');pointer('pointermove');f.clientInput.mockClear()
 f.root.querySelector<HTMLButtonElement>('[aria-label="Session tools"]')!.click();await nextTick()
 expect(release).toHaveBeenCalledWith(7)
 expect(f.clientInput).toHaveBeenCalledExactlyOnceWith('pointer-client',expect.objectContaining({kind:'pointer',type:'up'}))
 f.clientInput.mockClear();pointer('pointermove');pointer('pointerup')
 expect(f.clientInput).not.toHaveBeenCalled()
})


it('keeps an empty keyboard Client reachable and retires its region when its native frame disappears', async () => {
  const id='9b08a63e-78f6-46c5-9134-c6c64de30937'
  const f=await mount({nativeUi:{status:'live',tree:{kind:'client',id,keys:true,pointer:false,children:[]}}})
  expect(f.root.querySelector('button[aria-label="Session tools"]')).not.toBeNull()
  expect(f.root.querySelector('[data-native-client="'+id+'"]')).not.toBeNull()
  f.state.nativeUi={status:'live',tree:{kind:'box',children:[]}};await nextTick()
  expect(f.root.querySelector('[data-testid="composer-session-strip"]')).toBeNull()
  expect(f.root.querySelector('[data-native-client]')).toBeNull()
})
