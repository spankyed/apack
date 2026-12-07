import { deferred } from '../../../../_support/deferred.ts'
import { createApp, h, reactive, nextTick, type App } from 'vue'
import { startFeTestRuntime, stopFeTestRuntime } from '@apackdev/sdk/testing'
import NativeAgentComposer from '#features/threads/fe/chat/NativeAgentComposer.vue'
import type { ClaudePromptReply, ClaudePromptEdit, ClaudePromptCompletionRequest, ClaudePromptCompletionReply, ClaudeUiMountState } from '#generated/types.ts'
import type { ClaudeAgentComposerSubmitResult } from '#features/threads/fe/chat/native-submit.ts'
import type { ClaudeNativeAgentInputReview } from '#features/code/common/native-terminal.ts'
import type { Editor } from '@tiptap/core'
import type { ClaudeAgentDraftSnapshot } from '#features/threads/fe/chat/native-agent-draft.ts'
let resetSelectionOnCreate = false, preserveEmptyMarker = false
let app: App | undefined, editor: Editor
vi.mock('@apackdev/ui/components/tiptap/TiptapEditor', async () => {
  const { defineComponent, h, onBeforeUnmount, onMounted, ref } = await import('vue')
  const { Editor, Extension, Node } = await import('@tiptap/core')
  const { default: StarterKit } = await import('@tiptap/starter-kit')
  const { Markdown } = await import('tiptap-markdown')
  return { default: defineComponent({ emits: ['update:modelValue'], setup(_props, { expose, emit }) {
    const root = ref<HTMLElement>()
    editor = new Editor({ onCreate: ({ editor }) => { if (resetSelectionOnCreate) editor.commands.setTextSelection(1) }, onUpdate: ({ editor }) => emit('update:modelValue', preserveEmptyMarker && editor.isEmpty ? '&nbsp;' : (editor.storage as unknown as { markdown: { getMarkdown(): string } }).markdown.getMarkdown()), content: 'Unsent Agent draft', extensions: [StarterKit, Markdown, Node.create({
      name: 'image', group: 'block', atom: true, parseHTML: () => [{ tag: 'img' }], renderHTML: () => ['img'],
    }), Extension.create({ name: 'genericEscape', addKeyboardShortcuts: () => ({ Escape: () => true }) })] })
    expose({ editor }); onMounted(() => root.value?.append(editor.view.dom)); onBeforeUnmount(() => editor.destroy())
    return () => h('div', { ref: root })
  } }) }
})
vi.mock('#features/threads/fe/chat/StatusLine.vue', () => ({ default: { props: ['nativeStatus'], render(this: { nativeStatus?: string }) { return this.nativeStatus ? h('div', { 'data-testid': 'agent-status' }) : null } } }))
let resizeCallbacks: (() => void)[] = []
const disconnectResize = vi.fn()
beforeEach(() => { resizeCallbacks = []; disconnectResize.mockClear(); vi.stubGlobal('ResizeObserver', class { constructor(callback: () => void) { resizeCallbacks.push(callback) } observe() {} disconnect() { disconnectResize() } }); resetSelectionOnCreate = false; preserveEmptyMarker = false; startFeTestRuntime() })
afterEach(() => { app?.unmount(); document.body.replaceChildren(); stopFeTestRuntime(); vi.unstubAllGlobals() })
async function mount(send: (text: string) => Promise<ClaudeAgentComposerSubmitResult> = async () => {}, connected = false, draftSnapshot?: ClaudeAgentDraftSnapshot, openSettings?: () => Promise<void>, audience?: 'background') {
  const leave = vi.fn(), draft = vi.fn(), saved = vi.fn(), notice = vi.fn(), root = document.createElement('div'); document.body.append(root)
  const state = reactive({ statusText: 'Ready' as string | undefined, draft: 'Unsent Agent draft', attachmentId: 'native-one', promptRevision: 0, prompt: undefined as ClaudePromptReply | undefined, operationPending: false, ui: undefined as ClaudeUiMountState | undefined, completions: undefined as ClaudePromptCompletionReply | undefined })
  const edit = vi.fn((value: ClaudePromptEdit) => { state.promptRevision = value.revision; state.prompt = { revision: value.revision, status: 'applied', frame: { text: value.text, cursor: value.cursor } } })
  const complete = vi.fn<(request: ClaudePromptCompletionRequest) => void>()
  app = createApp({ render: () => h(NativeAgentComposer, { audience, statusText: state.statusText, draft: state.draft, draftSnapshot, 'onDraft-snapshot': saved, disabled: false, send, openSettings, mountId: connected ? 'agent-ui' : undefined, attachmentId: state.attachmentId, promptRevision: state.promptRevision, prompt: state.prompt, onEdit: edit, operationPending: state.operationPending, completions: state.completions, onComplete: complete, onLeave: leave, ui: state.ui, onNotice: notice, onDraft: (text: string) => { draft(text); state.draft = text } }) }); app.mount(root); await nextTick(); await nextTick()
  return { leave, draft, saved, root, state, edit, complete, notice }
}
it.each([undefined, 'background'] as const)('shows notices from the active composer attachment (%s)', async audience => {
  const f = await mount(undefined, true, undefined, undefined, audience)
  editor.commands.setTextSelection({ from: 2, to: 7 })
  const selection = editor.state.selection.toJSON()
  f.state.ui = {
    status: 'rendering',
    notices: { statuses: [], toasts: [{ id: 'first', plugin: 'release', title: 'Release review', text: 'Ready to review.' }] },
  }
  await nextTick()
  const toast = f.root.querySelector('[data-native-toast]')!
  expect(toast.textContent).toContain('Release review')
  expect(toast.textContent).toContain('Ready to review.')
  toast.querySelector('button')!.click()
  expect(f.notice).toHaveBeenCalledWith({ kind: 'dismiss', id: 'first' })

  f.state.attachmentId = 'native-two'
  f.state.ui = { status: 'rendering' }
  await nextTick()
  expect(f.root.querySelector('[data-native-toast]')).toBeNull()
  expect(editor.state.doc.textContent).toBe('Unsent Agent draft')
  expect(editor.state.selection.toJSON()).toEqual(selection)
})

it('keeps a withdrawn selected-Agent completion closed after an operation settles', async () => {
  const focused = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  try {
    const f = await mount(undefined, true)
    editor.view.setProps({ handleScrollToSelection: () => true })
    editor.view.focus()
    editor.commands.setContent('#rel')
    editor.commands.setTextSelection(5)
    await nextTick()
    await nextTick()
    const first = f.complete.mock.lastCall![0]
    const publish = (revision: number) => {
      f.state.completions = { revision, status: 'ready', result: { start: 0, suggestions: [{ text: '#release' }] } }
    }
    const suggestion = () => document.querySelector<HTMLButtonElement>('[aria-label="Claude suggestions"] button')
    publish(first.revision)
    await nextTick()
    expect(suggestion()?.textContent).toContain('#release')

    f.state.operationPending = true
    await nextTick()
    expect(suggestion()).toBeNull()
    f.state.operationPending = false
    await nextTick()
    expect(suggestion()).toBeNull()
    expect(editor.state.doc.textContent).toBe('#rel')

    editor.commands.insertContent('e')
    await nextTick()
    await nextTick()
    const fresh = f.complete.mock.lastCall![0]
    expect(fresh.revision).toBeGreaterThan(first.revision)
    publish(fresh.revision)
    await nextTick()
    suggestion()?.click()
    expect(editor.state.doc.textContent).toBe('#release')
  } finally { focused.mockRestore() }
})

it.each([
  ['paste', 'image/png', 'Send images from the main conversation.'],
  ['drop', 'image/png', 'Send images from the main conversation.'],
  ['paste', 'application/pdf', 'Send files from the main conversation.'],
  ['drop', '', 'Send files from the main conversation.'],
] as const)('explains an attachment %s (%s) without altering the selected Agent draft', async (type, mime, notice) => {
  const send = vi.fn(async () => {})
  const f = await mount(send, true)
  editor.commands.setTextSelection({ from: 2, to: 7 })
  await nextTick()
  const before = editor.state.selection.toJSON()
  const edits = f.edit.mock.calls.length
  if (type === 'drop') vi.spyOn(editor.view, 'posAtCoords').mockReturnValue(null)
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, type === 'paste' ? 'clipboardData' : 'dataTransfer', { value: {
    items: [{ kind: 'file', type: mime }], files: [], getData: () => mime === 'application/pdf' ? 'file:///disposable/review.pdf' : '',
  } })
  editor.view.dom.dispatchEvent(event)
  await nextTick()
  expect(event.defaultPrevented).toBe(true)
  expect(f.root.querySelector('[role="status"]')?.textContent).toBe(notice)
  expect(editor.state.doc.textContent).toBe('Unsent Agent draft')
  expect(editor.state.selection.toJSON()).toEqual(before)
  expect(f.edit).toHaveBeenCalledTimes(edits)
  expect(send).not.toHaveBeenCalled()

  editor.commands.insertContent('New')
  await nextTick()
  expect(f.root.textContent).not.toContain(notice)
})

it.each([
  ['paste', 'image/png'], ['drop', 'image/png'],
  ['paste', 'application/pdf'], ['drop', 'application/pdf'],
] as const)('reports a %s attachment (%s) in an attached background composer', async (type, mime) => {
  const send = vi.fn(async () => {})
  const f = await mount(send, true, undefined, undefined, 'background')
  editor.commands.setTextSelection({ from: 2, to: 7 })
  await nextTick()
  const selection = editor.state.selection.toJSON()
  const edits = f.edit.mock.calls.length
  if (type === 'drop') vi.spyOn(editor.view, 'posAtCoords').mockReturnValue(null)
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, type === 'paste' ? 'clipboardData' : 'dataTransfer', { value: {
    items: [{ kind: 'file', type: mime }], files: [], getData: () => mime === 'application/pdf' ? 'file:///disposable/review.pdf' : '',
  } })

  editor.view.dom.dispatchEvent(event)
  await nextTick()
  expect(event.defaultPrevented).toBe(true)
  expect(f.root.querySelector('[role="status"]')?.textContent).toBe('Background messages send text only.')
  expect(editor.state.doc.textContent).toBe('Unsent Agent draft')
  expect(editor.state.selection.toJSON()).toEqual(selection)
  expect(f.edit).toHaveBeenCalledTimes(edits)
  expect(send).not.toHaveBeenCalled()
  expect([...f.root.querySelectorAll('button')].map(button => button.textContent)).toContain('Back to parent notes')

  editor.commands.insertContent('New')
  await nextTick()
  expect(f.root.textContent).not.toContain('Background messages send text only.')
})

it('keeps ordinary text paste available in the selected Agent', async () => {
  const f = await mount(undefined, true)
  editor.view.setProps({ handleScrollToSelection: () => true })
  const paste = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(paste, 'clipboardData', { value: {
    items: [{ kind: 'string', type: 'text/plain' }], files: [], getData: (type: string) => type === 'text/plain' ? 'Pasted text' : '',
  } })
  editor.view.dom.dispatchEvent(paste)
  await nextTick()
  expect(editor.state.doc.textContent).toContain('Pasted text')
  expect(f.root.textContent).not.toContain('Send images from the main conversation.')
})

it('keeps the text from a mixed paste and identifies the omitted image', async () => {
  const sent = vi.fn(async () => {})
  const f = await mount(sent, true)
  editor.view.setProps({ handleScrollToSelection: () => true })
  editor.commands.setTextSelection({ from: 1, to: 7 })
  const paste = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(paste, 'clipboardData', { value: {
    items: [{ kind: 'file', type: 'image/png' }, { kind: 'string', type: 'text/plain' }],
    files: [], getData: (type: string) => type === 'text/plain' ? 'Pasted' : '',
  } })
  editor.view.dom.dispatchEvent(paste)
  await nextTick()
  expect(f.root.querySelector('[role="status"]')?.textContent).toBe('Send images from the main conversation.')
  expect(editor.state.doc.textContent).toBe('Pasted Agent draft')
  expect(f.draft).toHaveBeenLastCalledWith('Pasted Agent draft')
  expect(sent).not.toHaveBeenCalled()

  editor.commands.insertContent(' text')
  await nextTick()
  expect(f.root.textContent).not.toContain('Send images from the main conversation.')
})

it.each([
  { html: '<p><strong>Pasted</strong></p><p><img src="https://example.invalid/copied.png"></p>', text: 'Pasted Agent draft', markdown: '**Pasted** Agent draft' },
  { html: '<p><img src="https://example.invalid/copied.png"></p>', text: 'Unsent Agent draft', markdown: undefined },
])('keeps editable text and refuses the image in an HTML clipboard paste without plain text', async ({ html, text, markdown }) => {
  const sent = vi.fn(async () => {})
  const f = await mount(sent, true)
  editor.view.setProps({ handleScrollToSelection: () => true })
  editor.commands.setTextSelection({ from: 1, to: 7 })
  const selection = editor.state.selection.toJSON()
  const paste = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(paste, 'clipboardData', { value: {
    items: [{ kind: 'file', type: 'image/png' }, { kind: 'string', type: 'text/html' }],
    files: [],
    getData: (type: string) => type === 'text/html' ? html : '',
  } })
  editor.view.dom.dispatchEvent(paste)
  await nextTick()
  expect(editor.state.doc.textContent).toBe(text)
  expect(editor.view.dom.querySelector('img')).toBeNull()
  if (markdown) {
    expect(f.draft).toHaveBeenLastCalledWith(markdown)
    expect(editor.state.selection.toJSON()).toEqual({ type: 'text', anchor: 7, head: 7 })
  } else {
    expect(f.draft).not.toHaveBeenCalled()
    expect(editor.state.selection.toJSON()).toEqual(selection)
  }
  expect(f.root.querySelector('[role="status"]')?.textContent).toBe('Send images from the main conversation.')
  expect(sent).not.toHaveBeenCalled()
})

it('owns Escape before the generic editor keymap and preserves the unsent draft', async () => {
  const f = await mount(), event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  editor.view.dom.dispatchEvent(event)
  expect(f.leave).toHaveBeenCalledOnce(); expect(event.defaultPrevented).toBe(true)
  expect(editor.state.doc.textContent).toBe('Unsent Agent draft'); expect(f.draft).not.toHaveBeenCalled()
})
it('keeps composition and other native controls outside the composer navigation handler', async () => {
  const f = await mount()
  editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }))
  editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, cancelable: true }))
  f.root.querySelector('button')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  expect(f.leave).not.toHaveBeenCalled(); expect(editor.state.doc.textContent).toBe('Unsent Agent draft')
})

it('keeps an Escape from active editor composition out of ancestor shortcuts', async () => {
  const f = await mount(), ancestor = vi.fn()
  f.root.addEventListener('keydown', ancestor)
  const editorListener = vi.fn()
  editor.view.dom.addEventListener('keydown', editorListener)
  const composing = vi.spyOn(editor.view, 'composing', 'get').mockReturnValue(true)
  try {
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    editor.view.dom.dispatchEvent(escape)
    expect(ancestor).not.toHaveBeenCalled()
    expect(editorListener).toHaveBeenCalledExactlyOnceWith(escape)
    expect(escape.defaultPrevented).toBe(false)
    expect(f.leave).not.toHaveBeenCalled()
  } finally { composing.mockRestore() }
})

it('adopts the cleaned draft for review and requires another explicit submission', async () => {
  const send = vi.fn(async (): Promise<ClaudeNativeAgentInputReview | { commandPending: true } | void> => ({ text: 'Clean Agent draft', removed: 1 }))
  const f = await mount(send, true)
  f.root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await vi.waitFor(() => expect(f.root.textContent).toContain('Review the message before sending'))
  expect(send).toHaveBeenCalledOnce(); expect(editor.state.doc.textContent).toBe('Clean Agent draft')
  expect(f.root.querySelector('[role="alert"]')?.textContent).toContain('Removed 1 invisible character')
})
it('preserves newer typing when native admission returns a cleaned older draft', async () => {
  let finish!: (review: ClaudeNativeAgentInputReview) => void
  const send = vi.fn(() => new Promise<ClaudeNativeAgentInputReview>(resolve => { finish = resolve }))
  const f = await mount(send, true)
  f.root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
  editor.commands.insertContent(' newer text')
  finish({ text: 'Older clean message', removed: 1 })
  await vi.waitFor(() => expect(f.root.textContent).toContain('Your newer draft was kept'))
  expect(editor.state.doc.textContent).toContain('newer text'); expect(send).toHaveBeenCalledOnce()
})

it.each([undefined, 'background'] as const)('keeps only the formatted next draft after Send acknowledgment (%s)', async audience => {
  const { promise, resolve } = deferred<{ accepted: true }>()
  const send = vi.fn(() => promise)
  const f = await mount(send, true, undefined, undefined, audience)
  f.root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await vi.waitFor(() => expect(send).toHaveBeenCalledExactlyOnceWith('Unsent Agent draft'))

  editor.commands.insertContentAt(editor.state.doc.content.size - 1, '<strong>Next Agent message</strong>')
  resolve({ accepted: true })
  await nextTick()
  expect(editor.getHTML()).toBe('<p><strong>Next Agent message</strong></p>')
  expect(f.state.draft).toBe('**Next Agent message**')
  expect(editor.state.selection.$head.parentOffset).toBe('Next Agent message'.length)
})

it.each([false, true])('waits for active composition before removing an accepted Agent draft (preedit transaction: %s)', async preeditTransaction => {
  const { promise, resolve } = deferred<{ accepted: true }>()
  const send = vi.fn(() => promise)
  const f = await mount(send, true)
  f.root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
  const setComposing = (value: boolean) => Object.defineProperty(editor.view, 'composing', { configurable: true, value })
  const position = editor.state.doc.content.size - 1
  setComposing(true)
  if (preeditTransaction) editor.commands.insertContentAt(position, '入力')
  resolve({ accepted: true })
  await nextTick()
  expect(editor.state.doc.textContent).toBe(preeditTransaction ? 'Unsent Agent draft入力' : 'Unsent Agent draft')
  if (!preeditTransaction) editor.commands.insertContentAt(position, '入力')
  setComposing(false)
  editor.view.dom.dispatchEvent(new CompositionEvent('compositionend', { data: '入力', bubbles: true }))
  await vi.waitFor(() => expect(f.state.draft).toBe('入力'))
  expect(editor.state.doc.textContent).toBe('入力')
  expect(editor.state.selection.$head.parentOffset).toBe(2)
})

it('ignores an acknowledgement after the attachment changes', async () => {
  const { promise, resolve } = deferred<void>()
  const send = vi.fn(() => promise)
  const f = await mount(send, true)
  f.root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())

  f.state.attachmentId = 'native-two'
  await nextTick()
  resolve()
  await nextTick()
  expect(editor.state.doc.textContent).toBe('Unsent Agent draft')
  expect(f.state.draft).toBe('Unsent Agent draft')
})

it('retains the exact draft when native submission opens a command confirmation', async () => {
  const send = vi.fn(async () => ({ commandPending: true as const }))
  const f = await mount(send, true)
  f.root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
  await nextTick()
  expect(editor.state.doc.textContent).toBe('Unsent Agent draft')
  expect(f.draft).not.toHaveBeenCalledWith('')
})


it('preserves a rich background command draft and its selection across terminal handoff', async () => {
  const send = vi.fn(async () => ({ draftRetained: true as const }))
  const f = await mount(send, true, undefined, undefined, 'background')
  editor.commands.setContent('/rewind')
  editor.commands.setTextSelection({ from: 2, to: 6 })
  const selection = editor.state.selection.toJSON()
  await nextTick()
  f.root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await vi.waitFor(() => expect(send).toHaveBeenCalledExactlyOnceWith('/rewind'))
  expect(editor.state.doc.textContent).toBe('/rewind')
  expect(editor.state.selection.toJSON()).toEqual(selection)
  expect(f.draft).not.toHaveBeenCalledWith('')
})

it('captures selection before teardown and restores it after the next editor creation callback', async () => {
  const first = await mount(async () => {}, true)
  await vi.waitFor(() => expect(editor.isInitialized).toBe(true))
  editor.commands.setTextSelection({ from: 2, to: 7 })
  const selection = editor.state.selection.toJSON()
  app!.unmount(); app = undefined
  const snapshot = first.saved.mock.lastCall![0] as ClaudeAgentDraftSnapshot
  expect(snapshot.text).toBe('Unsent Agent draft'); expect(snapshot.selection).toEqual(selection)
  resetSelectionOnCreate = true
  await mount(async () => {}, true, snapshot)
  await vi.waitFor(() => expect(editor.isInitialized).toBe(true))
  expect(editor.state.selection.toJSON()).toEqual(selection)
  expect(editor.state.doc.textContent).toBe('Unsent Agent draft')
})
it('persists a cleared Agent as an empty draft rather than the serializer placeholder', async () => {
  preserveEmptyMarker = true
  const f = await mount()
  editor.commands.clearContent(); await nextTick()
  expect(f.draft).toHaveBeenLastCalledWith('')
  expect(f.root.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true)
})
it('adopts the current draft and selection as app input when a fresh native attachment replaces the old one', async () => {
  const f = await mount(async () => {}, true)
  editor.commands.setTextSelection({ from: 2, to: 5 }); await nextTick()
  const doc = editor.state.doc, selected = editor.state.selection, revision = f.state.promptRevision, edits = f.edit.mock.calls.length
  f.state.attachmentId = 'native-two'; await nextTick(); await nextTick()
  expect(f.edit).toHaveBeenCalledTimes(edits + 1)
  expect(f.edit.mock.lastCall![0]).toMatchObject({ by: 'app', revision: revision + 1, text: 'Unsent Agent draft' })
  expect(editor.state.doc).toBe(doc); expect(editor.state.selection.eq(selected)).toBe(true)
})

it('keeps the last committed draft and selection when an Agent unmounts during composition', async () => {
  const f = await mount(async () => {}, true)
  await vi.waitFor(() => expect(editor.isInitialized).toBe(true))
  editor.commands.setTextSelection(4)
  editor.commands.toggleBold()
  const committed = editor.getJSON(), selection = editor.state.selection.toJSON()
  Object.defineProperty(editor.view, 'composing', { configurable: true, value: true })
  editor.commands.insertContent('未確定')
  await nextTick()
  expect(f.state.draft).toBe('Unsent Agent draft')
  app!.unmount(); app = undefined
  expect(f.saved).toHaveBeenCalledOnce()
  expect(f.saved.mock.lastCall![0]).toMatchObject({text:'Unsent Agent draft',doc:committed,selection,storedMarks:[{type:'bold'}]})
  expect(f.edit.mock.calls.every(([event])=>!event.text.includes('未確定'))).toBe(true)
})

it('publishes a finished composition even when its last content update was preedit', async () => {
  const f = await mount(async () => {}, true)
  await vi.waitFor(() => expect(editor.isInitialized).toBe(true))
  Object.defineProperty(editor.view, 'composing', { configurable:true, value:true })
  editor.commands.insertContent('確定')
  expect(f.state.draft).toBe('Unsent Agent draft')
  Object.defineProperty(editor.view, 'composing', { configurable:true, value:false })
  editor.view.dom.dispatchEvent(new CompositionEvent('compositionend', {data:'確定',bubbles:true}))
  await nextTick(); await nextTick()
  expect(f.state.draft).toContain('確定')
  expect(f.draft.mock.calls.filter(([text])=>text.includes('確定'))).toHaveLength(1)
})

it('does not publish a cancelled composition as an Agent draft', async () => {
  const f = await mount(async () => {}, true)
  await vi.waitFor(() => expect(editor.isInitialized).toBe(true))
  const original = editor.getJSON()
  Object.defineProperty(editor.view, 'composing', { configurable:true, value:true })
  editor.commands.insertContent('取消');editor.commands.setContent(original)
  Object.defineProperty(editor.view, 'composing', { configurable:true, value:false })
  editor.view.dom.dispatchEvent(new CompositionEvent('compositionend', {data:'',bubbles:true}))
  await nextTick(); await nextTick()
  expect(f.state.draft).toBe('Unsent Agent draft')
  expect(f.draft.mock.calls.every(([text])=>!text.includes('取消'))).toBe(true)
})

it('places the browser caret at retained input before immediate keyboard focus can publish a different cursor', async () => {
  await mount(async () => {}, true)
  await vi.waitFor(() => expect(editor.isInitialized).toBe(true))
  editor.commands.setTextSelection(5); editor.commands.toggleBold()
  const selection=window.getSelection()!;selection.removeAllRanges()
  editor.view.dom.focus()
  await nextTick()
  expect(selection.anchorNode).toBe(editor.view.dom.querySelector('p')!.firstChild)
  expect(selection.anchorOffset).toBe(4)
  expect(editor.state.selection.head).toBe(5)
  expect(editor.state.storedMarks?.map(mark=>mark.type.name)).toEqual(['bold'])
})

it('allows a pointer focus to choose a new caret instead of restoring the prior position', async () => {
  await mount(async () => {}, true)
  await vi.waitFor(() => expect(editor.isInitialized).toBe(true))
  editor.commands.setTextSelection(5);editor.commands.toggleBold()
  editor.view.dom.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true}))
  editor.view.dom.focus()
  const selection=window.getSelection()!,range=document.createRange()
  range.setStart(editor.view.dom.querySelector('p')!.firstChild!,1);range.collapse(true)
  selection.removeAllRanges();selection.addRange(range)
  document.dispatchEvent(new Event('selectionchange'))
  await nextTick()
  expect(editor.state.selection.head).toBe(2)
  expect(editor.state.storedMarks).toBeNull()
})

it('opens Settings once without sending or replacing the Agent document and selection',async()=>{
 let finish!:()=>void
 const settings=vi.fn(()=>new Promise<void>(resolve=>{finish=resolve})),send=vi.fn(async()=>{})
 const f=await mount(send,true,undefined,settings)
 editor.commands.setTextSelection({from:2,to:7});await nextTick()
 const doc=editor.state.doc,selection=editor.state.selection.toJSON()
 const button=f.root.querySelector<HTMLButtonElement>('[aria-label="Claude settings"]')!
 button.click();button.click()
 await vi.waitFor(()=>expect(settings).toHaveBeenCalledOnce());finish();await nextTick();await nextTick()
 expect(send).not.toHaveBeenCalled();expect(editor.state.doc).toBe(doc);expect(editor.state.selection.toJSON()).toEqual(selection)
 expect(f.draft).not.toHaveBeenCalledWith('')
})
it('keeps the Agent draft on Settings refusal and retires an invocation across native reattachment',async()=>{
 const settings=vi.fn(async()=>{throw Error('Original Settings refusal')})
 const f=await mount(async()=>{},true,undefined,settings)
 f.root.querySelector<HTMLButtonElement>('[aria-label="Claude settings"]')!.click()
 await vi.waitFor(()=>expect(f.root.textContent).toContain('Original Settings refusal'))
 expect(editor.state.doc.textContent).toBe('Unsent Agent draft')
 settings.mockClear();editor.commands.insertContent(' newer');await nextTick()
 f.root.querySelector<HTMLButtonElement>('[aria-label="Claude settings"]')!.click();f.state.attachmentId='replacement'
 await nextTick();await nextTick()
 expect(settings).not.toHaveBeenCalled();expect(editor.state.doc.textContent).toContain('newer')
})


it('returns from the background composer without sending or clearing its draft',async()=>{
 const send=vi.fn(),f=await mount(send,false,undefined,undefined,'background')
 const back=[...f.root.querySelectorAll('button')].find(button=>button.textContent==='Back to parent notes')!
 back.click();expect(f.leave).toHaveBeenCalledOnce();expect(send).not.toHaveBeenCalled()
 expect(editor.state.doc.textContent).toBe('Unsent Agent draft')
})

it('keeps a full draft viewport when status rows grow and releases its size observer', async () => {
  const f = await mount(), strip = f.root.querySelector('[data-testid="agent-status"]')!, actions = f.root.querySelector('.native-agent-actions')!, form = f.root.querySelector('form')!
  Object.defineProperty(strip, 'offsetHeight', { configurable: true, value: 96 })
  Object.defineProperty(actions, 'offsetHeight', { configurable: true, value: 44 })
  resizeCallbacks.forEach(callback => callback()); await nextTick()
  expect(form.style.minHeight).toBe('182px')
  Object.defineProperty(strip, 'offsetHeight', { configurable: true, value: 16 })
  Object.defineProperty(actions, 'offsetHeight', { configurable: true, value: 32 })
  resizeCallbacks.forEach(callback => callback()); await nextTick()
  expect(form.style.minHeight).toBe('112px')
  app?.unmount(); app = undefined
  expect(disconnectResize).toHaveBeenCalledOnce()
})

it('observes a status root that appears after the helper was absent', async () => {
  const f = await mount()
  f.state.statusText = undefined; await nextTick()
  expect(f.root.querySelector('[data-testid="agent-status"]')).toBeNull()
  f.state.statusText = 'Reviewing release notes'; await nextTick()
  const strip = f.root.querySelector('[data-testid="agent-status"]')!, actions = f.root.querySelector('.native-agent-actions')!
  Object.defineProperty(strip, 'offsetHeight', { value: 96 })
  Object.defineProperty(actions, 'offsetHeight', { value: 44 })
  resizeCallbacks.at(-1)!(); await nextTick()
  expect(f.root.querySelector('form')!.style.minHeight).toBe('182px')
})
