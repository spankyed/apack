import { deferred } from '../../../../_support/deferred.ts'
import { SurfaceScope } from '@apackdev/sdk/fe'
import { CommandSuggestion, commandSuggestionKey } from '@apackdev/ui/components/tiptap/extensions/command-suggestion'
import { computed, createApp, h, reactive, ref, nextTick, type App } from 'vue'
import { startFeTestRuntime, stopFeTestRuntime } from '@apackdev/sdk/testing'
import type { ClaudePromptReply, ClaudePromptCompletionReply, ClaudeUiMountState } from '#generated/types.ts'
import * as events from '#generated/events.ts'
import type { Editor } from '@tiptap/core'
import type { ClaudeNativePromptQueue } from '#features/code/common/native-terminal.ts'
import type { useAttachments } from '#features/threads/fe/chat/composables/useAttachments.ts'
import { referenceSuggestionKey } from '#extensions/tiptap/reference-suggestion.ts'
import ChatInput from '#features/threads/fe/chat/input.vue'
import * as durableDraft from '#features/threads/fe/chat/native-window-draft-storage.ts'
import { ClaudeSendUnconfirmedError } from '#features/threads/fe/chat/native-submit.ts'

const surface = { id: 'default-setup/threads', sessionId: 'composer-fixture', getSnapshot: () => ({ context: { commands: [{ name: 'cc-model', placeholder: 'Model' }] } }) }
let editor: Editor
let attachments: ReturnType<typeof useAttachments>
let app: App | undefined
let previousElectronApi: PropertyDescriptor | undefined
vi.mock('#features/threads/fe/chat/composables/useAttachments.ts', async importActual => {
  const actual = await importActual<typeof import('#features/threads/fe/chat/composables/useAttachments.ts')>()
  return { ...actual, useAttachments: (threadId: () => string | undefined) => { attachments = actual.useAttachments(threadId); return attachments } }
})
vi.mock('@apackdev/ui/components/tiptap/TiptapEditor', async () => {
  const { defineComponent, h, onUnmounted } = await import('vue')
  const { Editor } = await import('@tiptap/core')
  const { default: StarterKit } = await import('@tiptap/starter-kit')
  const { Markdown } = await import('tiptap-markdown')
  const { ReferenceSuggestion } = await import('#extensions/tiptap/reference-suggestion.ts')
  return { default: defineComponent({ emits: ['update:modelValue', 'history-prev', 'submit'], setup(_props, { expose, emit }) {
    const mountedEditor = new Editor({ extensions: [StarterKit, Markdown, CommandSuggestion, ReferenceSuggestion], onUpdate: ({ editor }) => emit('update:modelValue', (editor.storage as any).markdown.getMarkdown()) })
    editor = mountedEditor
    expose({ editor: mountedEditor }); onUnmounted(() => mountedEditor.destroy())
    return () => h('div', { 'data-testid': 'editor-fixture', onKeydown: (event: KeyboardEvent) => {
      if (event.key === 'ArrowUp') emit('history-prev')
      if (event.key === 'Enter') emit('submit')
    } })
  } }) }
})
vi.mock('#features/threads/fe/chat/status-indicator.vue', () => ({
  default: { render: () => h('div', { 'data-testid': 'conversation-indicator' }) },
}))
vi.mock('#features/threads/fe/chat/QuickPromptsPopup.vue', () => ({ default: { render: () => null } }))
vi.mock('#features/threads/fe/chat/RevertHistoryPopup.vue', () => ({ default: { render: () => null } }))
vi.mock('#features/threads/fe/chat/ModePhaseSelector.vue', () => ({ default: { render: () => null } }))
vi.mock('#features/threads/fe/chat/FileBlock.vue', () => ({ default: { render: () => null } }))
vi.mock('#features/threads/fe/chat/ImageThumbnail.vue', () => ({ default: { render: () => null } }))

beforeEach(() => {
  vi.spyOn(events, 'ask').mockImplementation(async () => ({ ok: true, value: { state: { enabled: false } } }) as never)
  HTMLElement.prototype.scrollIntoView = vi.fn(); vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} }); previousElectronApi = Object.getOwnPropertyDescriptor(window, 'electronAPI'); startFeTestRuntime({ application: { getSnapshot: surface.getSnapshot, system: { get: () => surface }, subscribe: () => ({ unsubscribe() {} }) } as never }); localStorage.clear() })
afterEach(() => { vi.useRealTimers(); app?.unmount(); vi.restoreAllMocks(); document.body.replaceChildren(); stopFeTestRuntime(); if (previousElectronApi) Object.defineProperty(window, 'electronAPI', previousElectronApi); else Reflect.deleteProperty(window, 'electronAPI'); vi.unstubAllGlobals() })
function mount(upload: (...args: unknown[]) => Promise<string | undefined>) {
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { media: { upload } } })
  const state = reactive({ currentThread: { id: 'thread-one', messages: [] } as any, currentMode: 'Claude Code', draftVimAvailable: false, nativeBackgrounded: false, nativeDecisionPending: false, nativeConnectionInterrupted: false, nativeSendWaiting: false, isBusy: false, nativeSubmit: undefined as ((text: string, references: import('#generated/types.ts').MessageReferences) => Promise<import('#features/threads/fe/chat/native-submit.ts').ClaudeComposerSubmitResult>) | undefined, nativeUi: undefined as ClaudeUiMountState | undefined, nativePromptQueue: undefined as ClaudeNativePromptQueue | undefined, nativePrompt: undefined as { hostRequest?: import('#generated/types.ts').ClaudePromptHostRequest; mountId: string; attachmentId: string; reply?: ClaudePromptReply; completions?: ClaudePromptCompletionReply } | undefined, currentPhase: undefined as string | undefined, modes: [{ name: 'Claude Code' }] as any })
  const composer = ref<InstanceType<typeof ChatInput> | null>(null)
  const pause = vi.fn(), send = vi.fn(), hostResponse = vi.fn(), press = vi.fn(), command = vi.fn(), prompt = vi.fn(), complete = vi.fn(), root = document.createElement('div'); document.body.append(root)
  app = createApp({ render: () => h(SurfaceScope, { surface: 'default-setup/threads' }, { default: () => h(ChatInput, { ...state, ref: composer, onPause: pause, onSendMessage: send, onNativeUiPress: press, onSendCommand: command, onNativePromptHostResponse: hostResponse, onNativePromptEdit: prompt, onNativePromptAutocomplete: complete }) }) }); app.mount(root)
  editor.commands.setContent('first')
  const idleNoticeReady = computed(() => composer.value?.canPresentIdleComposerNotice() === true)
  return { idleNoticeReady, state, pause, send, hostResponse, press, command, prompt, complete, root, submit: () => root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }
}
const image = (name: string) => ({ name, dataUrl: 'data:image/png;base64,YQ==' })
const file = (name: string) => ({ name, path: '/private/' + name, typeLabel: 'Text', isImage: false })

it('restores a saved attachment before allowing Send and clears its saved copy after submission', async () => {
  vi.stubGlobal('indexedDB', {})
  const saved = { images: [image('saved.png')], files: [file('saved.txt')] }
  const load = deferred<typeof saved>()
  const read = vi.spyOn(durableDraft, 'readDurableClaudeWindowAttachments').mockReturnValue(load.promise)
  const save = vi.spyOn(durableDraft, 'saveDurableClaudeWindowAttachments').mockImplementation(() => {})
  const upload = vi.fn(async () => 'media://saved.png')
  const fixture = mount(upload)
  expect(read).toHaveBeenCalledExactlyOnceWith('claude-parent-attachments:[["main"],"thread-one"]')
  fixture.submit()
  expect(fixture.send).not.toHaveBeenCalled()
  expect(upload).not.toHaveBeenCalled()

  const laterImage = image('pasted-while-loading.png')
  attachments.pendingImages.value = [laterImage]
  load.resolve(saved)
  await vi.waitFor(() => expect(attachments.pendingImages.value).toEqual([...saved.images, laterImage]))
  expect(attachments.pendingFiles.value).toEqual(saved.files)

  fixture.submit()
  await vi.waitFor(() => expect(fixture.send).toHaveBeenCalledOnce())
  expect(fixture.send).toHaveBeenCalledWith('first', {
    images: [...saved.images, laterImage].map(({ name }) => ({ name, url: 'media://saved.png' })),
    files: saved.files,
  })
  expect(save).toHaveBeenLastCalledWith('claude-parent-attachments:[["main"],"thread-one"]', { images: [], files: [] })
})

it('ignores IME-coded Escape outside the editor while a native turn is busy', async () => {
  const {root, state, pause} = mount(async () => undefined)
  state.isBusy = true
  await nextTick()
  root.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', keyCode:229, bubbles:true, cancelable:true}))
  expect(pause).not.toHaveBeenCalled()
  root.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true, cancelable:true}))
  expect(pause).toHaveBeenCalledOnce()
})

it('keeps the conversation indicator only for active work during a native disconnect', async () => {
  const { root, state } = mount(async () => undefined)
  const indicator = () => root.querySelector('[data-testid="conversation-indicator"]')
  expect(indicator()).not.toBeNull()

  state.nativeConnectionInterrupted = true
  await nextTick()
  expect(indicator()).toBeNull()

  state.isBusy = true
  await nextTick()
  expect(indicator()).not.toBeNull()

  state.isBusy = false
  await nextTick()
  expect(indicator()).toBeNull()

  state.nativeConnectionInterrupted = false
  await nextTick()
  expect(indicator()).not.toBeNull()
})

it.each(['/background', '/bg'] as const)('keeps a print-owned %s draft until the native interface is ready', async command => {
  const f = mount(async () => undefined)
  f.state.currentThread.context = { claudeCode: { sessionId: 'claude-session' } }
  await nextTick()
  const text = `${command} Continue the review.`
  editor.commands.setContent(text)
  editor.commands.setTextSelection({ from: 2, to: 4 })
  const selection = editor.state.selection.toJSON()

  f.submit()
  await vi.waitFor(() => expect(f.root.textContent).toContain(`return to the conversation and send ${command}.`))
  expect(f.send).not.toHaveBeenCalled()
  expect(editor.state.doc.textContent).toBe(text)
  expect(editor.state.selection.toJSON()).toEqual(selection)

  const nativeSubmit = vi.fn(async () => undefined)
  f.state.nativeSubmit = nativeSubmit
  await nextTick()
  expect(f.root.textContent).not.toContain('Choose Use native interface')
  f.submit()
  await vi.waitFor(() => expect(nativeSubmit).toHaveBeenCalledExactlyOnceWith(text, {}))
  expect(f.send).not.toHaveBeenCalled()
})

it('keeps draft text, selection and attachments with their own conversation', async () => {
  const f = mount(async () => 'apack-media://image')
  await nextTick()
  const firstThread = f.state.currentThread
  editor.commands.setContent('<p><strong>first</strong></p>')
  editor.commands.setTextSelection({ from: 2, to: 4 })
  const originalSelection = editor.state.selection.toJSON()
  attachments.pendingFiles.value.push(file('first.txt'))

  f.state.currentThread = { id: 'thread-two', messages: [] }
  await nextTick()
  expect(editor.isEmpty).toBe(true)
  expect(attachments.pendingFiles.value).toEqual([])
  editor.commands.setContent('second')
  attachments.pendingFiles.value.push(file('second.txt'))

  f.state.currentThread = firstThread
  await vi.waitFor(() => expect(editor.getHTML()).toBe('<p><strong>first</strong></p>'))
  expect(editor.state.selection.toJSON()).toEqual(originalSelection)
  expect(attachments.pendingFiles.value.map(item => item.name)).toEqual(['first.txt'])
  f.submit()
  await vi.waitFor(() => expect(f.send).toHaveBeenCalledExactlyOnceWith('**first**', { files: [file('first.txt')] }))
  expect(attachments.pendingFiles.value).toEqual([])

  f.state.currentThread = { id: 'thread-two', messages: [] }
  await vi.waitFor(() => expect(editor.state.doc.textContent).toBe('second'))
  expect(attachments.pendingFiles.value.map(item => item.name)).toEqual(['second.txt'])
})

it.each(['hidden', 'reopened', 'refused'] as const)('settles the originating text and media when the draft is %s', async outcome => {
  const f = mount(async () => 'apack-media://image')
  const receipt = deferred<{ queued: boolean }>()
  const original = f.state.currentThread
  const nativeSubmit = vi.fn(() => receipt.promise)
  f.state.nativeSubmit = nativeSubmit
  await nextTick()
  editor.commands.setContent('already sent')
  attachments.pendingFiles.value.push(file('sent.txt'))
  f.submit()
  await vi.waitFor(() => expect(nativeSubmit).toHaveBeenCalledExactlyOnceWith('already sent', { files: [file('sent.txt')] }))

  f.state.currentThread = { id: 'thread-other', messages: [] }
  await nextTick()
  editor.commands.setContent('unrelated draft')
  attachments.pendingFiles.value.push(file('other.txt'))
  if (outcome === 'reopened') {
    f.state.currentThread = original
    await vi.waitFor(() => expect(editor.state.doc.textContent).toBe('already sent'))
    editor.commands.insertContentAt(editor.state.doc.content.size, '<p><strong>new material</strong></p>')
    attachments.pendingFiles.value.push(file('new.txt'))
  }
  if (outcome === 'refused') receipt.reject(new Error('Claude refused the message'))
  else receipt.resolve({ queued: false })
  await receipt.promise.catch(() => undefined)
  await nextTick()
  if (outcome !== 'reopened') {
    expect(editor.state.doc.textContent).toBe('unrelated draft')
    expect(attachments.pendingFiles.value.map(item => item.name)).toEqual(['other.txt'])
    f.state.currentThread = original
  }
  const expected = { hidden: '', reopened: 'new material', refused: 'already sent' }[outcome]
  const files = { hidden: [], reopened: ['new.txt'], refused: ['sent.txt'] }[outcome]
  await vi.waitFor(() => {
    expect(editor.state.doc.textContent).toBe(expected)
    expect(attachments.pendingFiles.value.map(item => item.name)).toEqual(files)
  })
  if (outcome === 'reopened') expect(editor.getHTML()).toBe('<p><strong>new material</strong></p>')
})

it('shows an expired Send only in its original session and retires it on the next explicit Send', async () => {
  const f = mount(async () => undefined)
  const receipt = deferred<{ queued: boolean }>()
  const original = f.state.currentThread
  original.context = { claudeCode: { sessionId: 'original-expiry-session' } }
  const nativeSubmit = vi.fn().mockReturnValueOnce(receipt.promise).mockResolvedValue({ queued: false })
  f.state.nativeSubmit = nativeSubmit
  await nextTick()
  editor.commands.setContent('unconfirmed draft')
  attachments.pendingFiles.value.push(file('kept.txt'))
  f.submit()
  await vi.waitFor(() => expect(nativeSubmit).toHaveBeenCalledExactlyOnceWith('unconfirmed draft', { files: [file('kept.txt')] }))

  const other = { id: 'different-thread', messages: [], context: { claudeCode: { sessionId: 'unrelated-expiry-session' } } }
  f.state.currentThread = other
  receipt.reject(new ClaudeSendUnconfirmedError())
  await nextTick()
  const warning = 'Send unconfirmed. Check the conversation before trying again.'
  expect(f.root.textContent).not.toContain(warning)

  f.state.currentThread = original
  await vi.waitFor(() => {
    expect(f.root.textContent).toContain(warning)
    expect(editor.state.doc.textContent).toBe('unconfirmed draft')
    expect(attachments.pendingFiles.value.map(item => item.name)).toEqual(['kept.txt'])
  })
  f.state.currentThread = { ...original, context: { claudeCode: { sessionId: 'replacement-expiry-session' } } }
  await nextTick()
  expect(f.root.textContent).not.toContain(warning)
  f.state.currentThread = original
  await vi.waitFor(() => expect(f.root.textContent).toContain(warning))
  editor.commands.setContent('check the next result')
  f.submit()
  await vi.waitFor(() => {
    expect(nativeSubmit).toHaveBeenCalledTimes(2)
    expect(f.root.textContent).not.toContain(warning)
  })
})

it('returns a clipboard image to its originating draft if reading finishes after switching threads', async () => {
  const f = mount(async () => undefined)
  let finishReading: () => void = () => { throw new Error('No clipboard read was started') }
  vi.stubGlobal('FileReader', class {
    result = 'data:image/png;base64,YQ=='
    onload?: () => void
    readAsDataURL() { finishReading = () => this.onload?.() }
  })
  const firstThread = f.state.currentThread
  const event = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', {
    value: { items: [{ type: 'image/png', getAsFile: () => new File(['a'], 'release.png', { type: 'image/png' }) }] },
  })
  f.root.querySelector('[data-onboarding-id="agent-chat-input"]')!.dispatchEvent(event)
  expect(event.defaultPrevented).toBe(true)

  f.state.currentThread = { id: 'thread-two', messages: [] }
  await nextTick()
  finishReading()
  expect(attachments.pendingImages.value).toEqual([])

  f.state.currentThread = firstThread
  await nextTick()
  expect(attachments.pendingImages.value).toEqual([image('release 1.png')])
})

it('withdraws idle Claude offers at composition start before the document changes', async () => {
  const f = mount(async () => undefined)
  editor.commands.clearContent()
  await nextTick()
  expect(f.idleNoticeReady.value).toBe(true)

  editor.view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
  await nextTick()
  expect(editor.isEmpty).toBe(true)
  expect(f.idleNoticeReady.value).toBe(false)

  editor.view.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
  await nextTick()
  expect(f.idleNoticeReady.value).toBe(true)
})

it('keeps the draft editable while native input is busy and sends it once Claude is ready', async () => {
  const f = mount(vi.fn(async () => undefined))
  const nativeSubmit = vi.fn(async () => undefined)
  f.state.nativeSubmit = nativeSubmit
  f.state.nativeSendWaiting = true
  await nextTick()
  const send = f.root.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!
  expect(send.disabled).toBe(true)
  expect(f.root.textContent).toContain('Claude is busy. You can keep editing.')
  editor.commands.setContent('Edited while Claude was busy')
  f.submit()
  expect(nativeSubmit).not.toHaveBeenCalled()
  expect(editor.state.doc.textContent).toBe('Edited while Claude was busy')

  f.state.nativeSendWaiting = false
  await nextTick()
  expect(send.disabled).toBe(false)
  f.submit()
  await vi.waitFor(() => expect(nativeSubmit).toHaveBeenCalledExactlyOnceWith('Edited while Claude was busy', expect.anything()))
  await vi.waitFor(() => expect(editor.state.doc.textContent).toBe(''))
})

it.each([
  ['inline continuation', '<strong>next draft</strong>', '<p><strong>next draft</strong></p>'],
  ['new block', '<h2>Next draft</h2>', '<h2>Next draft</h2><p></p>'],
])('keeps only the %s typed while Claude acknowledges Send', async (kind, added, expected) => {
  const f = mount(async () => undefined)
  const { promise, resolve } = deferred<{ queued: boolean }>()
  const nativeSubmit = vi.fn(() => promise)
  f.state.nativeSubmit = nativeSubmit
  await nextTick()
  f.submit()
  await vi.waitFor(() => expect(nativeSubmit).toHaveBeenCalledExactlyOnceWith('first', {}))

  const end = editor.state.doc.content.size
  const position = kind === 'new block' ? end : end - 1
  editor.commands.insertContentAt(position, added)
  attachments.pendingFiles.value.push(file('next.txt'))
  resolve({ queued: false })
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(editor.getHTML()).toBe(expected)
  expect(editor.state.selection.$head.parentOffset).toBe(editor.state.selection.$head.parent.content.size)
  expect(attachments.pendingFiles.value.map(item => item.name)).toEqual(['next.txt'])
})

it.each([false, true])('waits for composing text before cleaning up Send (thread replaced: %s)', async replaced => {
  const f = mount(async () => undefined)
  const { promise, resolve } = deferred<{ queued: boolean }>()
  const nativeSubmit = vi.fn(() => promise)
  f.state.nativeSubmit = nativeSubmit
  await nextTick()
  f.submit()
  await vi.waitFor(() => expect(nativeSubmit).toHaveBeenCalledExactlyOnceWith('first', {}))
  const setComposing = (value: boolean) => Object.defineProperty(editor.view, 'composing', { configurable: true, value })
  setComposing(true)
  resolve({ queued: false })
  await nextTick()
  expect(editor.state.doc.textContent).toBe('first')
  if (replaced) {
    f.state.currentThread = { id: 'thread-two', messages: [] }
    await nextTick()
    editor.commands.setContent('draft in another thread')
    await vi.waitFor(() => expect(f.root.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.disabled).toBe(false))
  } else editor.commands.insertContentAt(editor.state.doc.content.size - 1, '入力')
  setComposing(false)
  editor.view.dom.dispatchEvent(new CompositionEvent('compositionend', { data: '入力', bubbles: true }))
  await vi.waitFor(() => expect(editor.state.doc.textContent).toBe(replaced ? 'draft in another thread' : '入力'))
})

it('keeps the full replacement draft if the user edits the submitted text before acknowledgement', async () => {
  const f = mount(async () => undefined)
  const { promise, resolve } = deferred<{ queued: boolean }>()
  const nativeSubmit = vi.fn(() => promise)
  f.state.nativeSubmit = nativeSubmit
  await nextTick()
  f.submit()
  await vi.waitFor(() => expect(nativeSubmit).toHaveBeenCalledOnce())
  editor.commands.setContent('first is also the beginning of my replacement')
  resolve({ queued: false })
  await vi.waitFor(() => expect(f.root.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.disabled).toBe(false))
  expect(editor.state.doc.textContent).toBe('first is also the beginning of my replacement')
})

it('keeps both the submitted text and the continuation when Claude refuses Send', async () => {
  const f = mount(async () => undefined)
  const { promise, reject } = deferred<void>()
  const nativeSubmit = vi.fn(() => promise)
  f.state.nativeSubmit = nativeSubmit
  await nextTick()
  f.submit()
  await vi.waitFor(() => expect(nativeSubmit).toHaveBeenCalledOnce())
  editor.commands.setTextSelection(editor.state.doc.content.size - 1)
  editor.commands.insertContent(' continuation')
  reject(new Error('Claude did not accept the message'))
  await vi.waitFor(() => expect(f.root.textContent).toContain('Claude did not accept the message'))
  expect(editor.state.doc.textContent).toBe('first continuation')
})

it('sends an attached image with an empty caption despite the Markdown paragraph marker', async () => {
  const f = mount(async () => '/media/image.png')
  const nativeSubmit = vi.fn(async () => undefined)
  f.state.nativeSubmit = nativeSubmit
  editor.commands.clearContent(true)
  vi.spyOn((editor.storage as any).markdown, 'getMarkdown').mockReturnValue('&nbsp;')
  attachments.pendingImages.value = [image('image.png')]
  await nextTick()
  f.submit()
  await vi.waitFor(() => expect(nativeSubmit).toHaveBeenCalledExactlyOnceWith('', { images: [{ name: 'image.png', url: '/media/image.png' }] }))
})

it('sends once during upload and preserves newer typing and attachments', async () => {
  let finish!: (url: string) => void
  const upload = vi.fn(() => new Promise<string>(resolve => { finish = resolve }))
  const f = mount(upload)
  attachments.pendingImages.value = [image('old.png')]; attachments.pendingFiles.value = [file('old.txt')]
  f.submit(); f.submit(); await nextTick()
  expect(upload).toHaveBeenCalledOnce()
  editor.commands.insertContent(' newer')
  attachments.pendingImages.value.push(image('new.png')); attachments.pendingFiles.value.push(file('new.txt'))
  finish('/media/old.png')
  await vi.waitFor(() => expect(f.send).toHaveBeenCalledOnce())
  expect(f.send).toHaveBeenCalledWith('first', expect.objectContaining({ images: [{ url: '/media/old.png', name: 'old.png' }], files: [expect.objectContaining({ name: 'old.txt' })] }))
  expect(editor.state.doc.textContent).toBe('first newer')
  expect(attachments.pendingImages.value.map(img => img.name)).toEqual(['new.png'])
  expect(attachments.pendingFiles.value.map(item => item.name)).toEqual(['new.txt'])
})

it.each(['thread', 'mode', 'phase'] as const)('retires an upload after %s ownership changes without clearing the draft', async owner => {
  let finish!: (url: string) => void
  const f = mount(() => new Promise<string>(resolve => { finish = resolve }))
  const originatingThread = f.state.currentThread
  attachments.pendingImages.value = [image('old.png')]; f.submit()
  if (owner === 'thread') f.state.currentThread = { id: 'thread-two', messages: [] }
  else if (owner === 'mode') f.state.currentMode = 'Other mode'
  else f.state.currentPhase = 'review'
  await nextTick()
  editor.commands.setContent('another thread draft'); finish('/media/old.png'); await new Promise<void>(resolve => setImmediate(resolve))
  expect(f.send).not.toHaveBeenCalled(); expect(f.command).not.toHaveBeenCalled()
  expect(editor.state.doc.textContent).toBe('another thread draft')
  if (owner === 'thread') {
    expect(attachments.pendingImages.value).toEqual([])
    f.state.currentThread = originatingThread
    await nextTick()
  }
  expect(attachments.pendingImages.value).toEqual([image('old.png')])
})

it('keeps failed uploads available for retry and clears the successful unchanged draft', async () => {
  const upload = vi.fn().mockRejectedValueOnce(new Error('Fixture upload failed')).mockResolvedValue('/media/retry.png')
  const f = mount(upload)
  attachments.pendingImages.value = [image('retry.png')]; f.submit()
  await vi.waitFor(() => expect(f.root.textContent).toContain('Fixture upload failed'))
  expect(f.send).not.toHaveBeenCalled(); expect(editor.state.doc.textContent).toBe('first')
  expect(attachments.pendingImages.value).toHaveLength(1)
  f.submit(); await vi.waitFor(() => expect(f.send).toHaveBeenCalledOnce())
  expect(editor.state.doc.textContent).toBe(''); expect(attachments.pendingImages.value).toHaveLength(0)
})


it('retires an in-flight send when the composer unmounts', async () => {
  let finish!: (url: string) => void
  const f = mount(() => new Promise<string>(resolve => { finish = resolve }))
  attachments.pendingImages.value = [image('old.png')]; f.submit()
  app!.unmount(); app = undefined
  finish('/media/old.png'); await new Promise<void>(resolve => setImmediate(resolve))
  expect(f.send).not.toHaveBeenCalled(); expect(f.command).not.toHaveBeenCalled()
})


async function nativeMount(focused = false) {
  if (focused) vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  const f = mount(vi.fn(async () => undefined))
  if (focused) {
    // This editor fixture creates ProseMirror separately from the Vue component.
    f.root.querySelector('[data-testid="editor-fixture"]')!.append(editor.view.dom)
    editor.view.focus()
    expect(document.activeElement).toBe(editor.view.dom)
  }
  f.state.nativePrompt = { mountId: 'native-view', attachmentId: 'native-attachment' }; await nextTick()
  const adoption = f.prompt.mock.lastCall![0]
  f.state.nativePrompt.reply = { revision: adoption.revision, status: 'applied', frame: { text: adoption.text, cursor: adoption.cursor } }
  await nextTick()
  return f
}

it('waits for the current native edit and sends its rewritten draft once', async () => {
  const f = await nativeMount()
  editor.view.dom.dispatchEvent(new Event('beforeinput', { bubbles: true }))
  editor.commands.insertContent('x')
  const request = f.prompt.mock.lastCall![0]
  f.submit(); f.submit(); await nextTick()
  expect(f.send).not.toHaveBeenCalled()
  f.state.nativePrompt!.reply = { revision: request.revision, status: 'applied', frame: { text: 'FIRSTX', cursor: 6 } }
  await vi.waitFor(() => expect(f.send).toHaveBeenCalledOnce())
  expect(f.send).toHaveBeenCalledWith('FIRSTX', expect.anything())
  expect(editor.state.doc.textContent).toBe('')
})

it('retires a waiting Send on newer typing, leaving the new draft for an explicit Send', async () => {
  const f = await nativeMount()
  editor.commands.insertContent('x'); const old = f.prompt.mock.lastCall![0]
  f.submit(); editor.commands.insertContent('y'); const latest = f.prompt.mock.lastCall![0]
  await nextTick(); expect(f.send).not.toHaveBeenCalled()
  f.state.nativePrompt!.reply = { revision: old.revision, status: 'applied', frame: { text: 'OLD', cursor: 3 } }
  await nextTick(); expect(editor.state.doc.textContent).toBe('firstxy')
  f.state.nativePrompt!.reply = { revision: latest.revision, status: 'applied', frame: { text: 'FIRSTXY', cursor: 7 } }
  await nextTick(); expect(f.send).not.toHaveBeenCalled()
  f.submit(); await vi.waitFor(() => expect(f.send).toHaveBeenCalledOnce())
  expect(f.send).toHaveBeenCalledWith('FIRSTXY', expect.anything())
})

it.each(['disconnect', 'error', 'superseded'] as const)('retires a waiting Send on native %s', async outcome => {
  const f = await nativeMount()
  editor.commands.insertContent('x'); const request = f.prompt.mock.lastCall![0]
  f.submit()
  if (outcome === 'disconnect') f.state.nativePrompt = undefined
  else if (outcome === 'error') f.state.nativePrompt!.reply = { revision: request.revision, status: 'error', message: 'Native edit refused' }
  else f.state.nativePrompt!.reply = { revision: request.revision, status: 'applied', frame: { text: request.text, cursor: request.cursor, superseded: true } }
  await nextTick(); await nextTick()
  expect(f.send).not.toHaveBeenCalled()
  expect(editor.state.doc.textContent).toBe('firstx')
})


it('draws native rows without autofocus, selects the exact token and never submits chat', async () => {
  const f = await nativeMount(true)
  const request = f.complete.mock.lastCall![0]
  f.state.nativePrompt!.completions = { revision: request.revision, status: 'ready', result: { start: 0, suggestions: [{ text: 'native-word', label: '<script>Native</script>', description: 'Plugin description' }] } }
  await nextTick()
  const row = document.querySelector('[aria-label="Claude suggestions"] button')! as HTMLButtonElement
  expect(row.textContent).toContain('<script>Native</script>')
  expect(f.root.querySelector('script')).toBeNull()
  expect(document.activeElement).not.toBe(row)
  row.click(); await nextTick()
  expect(editor.state.doc.textContent).toBe('native-word')
  expect(f.prompt.mock.lastCall![0]).toMatchObject({ by: 'app', text: 'native-word', cursor: 11 })
  expect(f.send).not.toHaveBeenCalled(); expect(f.command).not.toHaveBeenCalled()
  expect(document.querySelector('[aria-label="Claude suggestions"]')).toBeNull()
})

it('keeps native row navigation inside its group and drops stale clicks after typing', async () => {
  const f = await nativeMount(true), request = f.complete.mock.lastCall![0]
  f.state.nativePrompt!.completions = { revision: request.revision, status: 'ready', result: { start: 0, suggestions: [{ text: 'one' }, { text: 'two' }] } }
  await nextTick()
  const group = document.querySelector('[aria-label="Claude suggestions"]')!, buttons = group.querySelectorAll('button')
  // Put the event after Vue's listener-attachment timestamp without waiting on wall time.
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.now() + 1)
  buttons[0]!.focus(); buttons[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
  expect(document.activeElement).toBe(buttons[1])
  editor.commands.insertContent('x'); await nextTick()
  buttons[0]!.click(); expect(editor.state.doc.textContent).toBe('firstx')
  expect(document.querySelector('[aria-label="Claude suggestions"]')).toBeNull()
  expect(f.send).not.toHaveBeenCalled()
})


it('dismisses native offers on Escape and leaves Shift+Tab to normal focus traversal', async () => {
  const f = await nativeMount(true), request = f.complete.mock.lastCall![0]
  f.state.nativePrompt!.completions = { revision: request.revision, status: 'ready', result: { start: 0, suggestions: [{ text: 'native' }] } }
  await nextTick()
  const row = document.querySelector('[aria-label="Claude suggestions"] button')! as HTMLButtonElement
  // Put the event after Vue's listener-attachment timestamp without waiting on wall time.
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.now() + 1)
  const tab = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })
  row.dispatchEvent(tab); expect(tab.defaultPrevented).toBe(false)
  row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); await nextTick()
  expect(document.querySelector('[aria-label="Claude suggestions"]')).toBeNull()
  row.click(); expect(editor.state.doc.textContent).toBe('first')
  expect(f.send).not.toHaveBeenCalled()
})


it('refuses a detached old row click even after a newer offer occupies the same index', async () => {
  const f = await nativeMount(true), first = f.complete.mock.lastCall![0]
  f.state.nativePrompt!.completions = { revision: first.revision, status: 'ready', result: { start: 0, suggestions: [{ text: 'old' }] } }
  await nextTick()
  const old = document.querySelector('[aria-label="Claude suggestions"] button')! as HTMLButtonElement
  editor.commands.insertContent('x'); await nextTick()
  const edit = f.prompt.mock.lastCall![0]
  f.state.nativePrompt!.reply = { revision: edit.revision, status: 'applied', frame: { text: edit.text, cursor: edit.cursor } }; await nextTick()
  const second = f.complete.mock.lastCall![0]
  f.state.nativePrompt!.completions = { revision: second.revision, status: 'ready', result: { start: 0, suggestions: [{ text: 'new' }] } }; await nextTick()
  old.click(); expect(editor.state.doc.textContent).toBe('firstx')
  ;(document.querySelector('[aria-label="Claude suggestions"] button')! as HTMLButtonElement).click()
  expect(editor.state.doc.textContent).toBe('new')
})


it('uses a bare digit for a native survey only when the actual composer draft and attachments are empty', async () => {
  const f = mount(vi.fn(async () => undefined))
  // This capture-path case needs the real editor DOM inside the mounted composer.
  f.root.querySelector('[data-testid="editor-fixture"]')!.append(editor.view.dom)
  f.state.nativeUi = { status: 'live', tree: { kind: 'button', label: 'Answer one', hotkey: '1', actionId: 'answer' } }
  editor.commands.clearContent(); await nextTick()
  ;(f.root.querySelector('[aria-label="Session tools"]')! as HTMLButtonElement).click(); await nextTick()
  const key = (init: KeyboardEventInit = {}) => { const event = new KeyboardEvent('keydown', { key: '1', bubbles: true, cancelable: true, ...init }); editor.view.dom.dispatchEvent(event); return event }
  expect(key().defaultPrevented).toBe(true)
  expect(f.press).toHaveBeenCalledExactlyOnceWith('answer', undefined)
  editor.commands.setContent('Draft'); await nextTick()
  expect(key().defaultPrevented).toBe(false)
  editor.commands.clearContent(); await nextTick()
  for (const init of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true }, { isComposing: true }, { keyCode: 229 }, { key: 'w' }]) expect(key(init).defaultPrevented).toBe(false)
  attachments.pendingFiles.value = [file('context.txt')]; await nextTick(); expect(key().defaultPrevented).toBe(false)
  attachments.pendingFiles.value = []; attachments.pendingImages.value = [image('context.png')]; await nextTick(); expect(key().defaultPrevented).toBe(false)
  attachments.pendingImages.value = []; f.state.nativeUi = { status: 'disconnected' }; await nextTick(); expect(key().defaultPrevented).toBe(false)
  expect(f.press).toHaveBeenCalledTimes(1); expect(f.send).not.toHaveBeenCalled()
})


it('answers native host reads/fills through the actual input and refuses stale, expired or modal fills', async () => {
  const windowFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  try {
    const f = mount(vi.fn(async () => undefined))
    f.state.nativePrompt = { mountId: 'native-owner', attachmentId: 'native-attachment' }; await nextTick()
    const request = (kind: 'read' | 'fill', extra = {}) => {
      const revision = f.prompt.mock.calls.at(-1)?.[0].revision ?? 0
      f.state.nativePrompt!.hostRequest = { requestId: crypto.randomUUID(), revision, expiresAt: Date.now() + 3000, ...(kind === 'read' ? { kind } : { kind, input: { text: 'native fill', mode: 'replace' as const } }), ...extra }
    }
    request('read'); await nextTick()
    expect(f.hostResponse.mock.calls.at(-1)?.[0]).toMatchObject({ kind: 'read', box: { text: 'first' } })
    request('fill'); await nextTick(); expect(editor.state.doc.textContent).toBe('native fill')
    expect(f.hostResponse.mock.calls.at(-1)?.[0]).toMatchObject({ kind: 'fill', filled: true })
    editor.commands.insertContent(' typing'); await nextTick()
    const newer = editor.state.doc.textContent
    request('fill', { revision: 0 }); await nextTick(); expect(editor.state.doc.textContent).toBe(newer)
    expect(f.hostResponse.mock.calls.at(-1)?.[0]).toMatchObject({ kind: 'fill', filled: false })
    request('fill', { expiresAt: Date.now() - 1 }); await nextTick()
    expect(f.hostResponse.mock.calls.at(-1)?.[0]).toMatchObject({ filled: false })
    const dialog = document.createElement('div'); dialog.setAttribute('role', 'dialog'); dialog.setAttribute('aria-modal', 'true'); document.body.append(dialog)
    request('fill'); await nextTick(); expect(f.hostResponse.mock.calls.at(-1)?.[0]).toMatchObject({ filled: false })
    expect(editor.state.doc.textContent).toBe(newer); expect(f.send).not.toHaveBeenCalled(); dialog.remove()
  } finally { windowFocus.mockRestore() }
})


it('shows native ghost text without changing the draft, accepts Tab, waits for idle and refuses attachments', async () => {
  const windowFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  try {
    const f = mount(vi.fn(async () => undefined))
    f.root.querySelector('[data-testid="editor-fixture"]')!.append(editor.view.dom)
    f.state.nativePrompt = { mountId: 'native-owner', attachmentId: 'native-attachment' }; editor.commands.clearContent(); await nextTick()
    const propose = () => { f.state.nativePrompt!.hostRequest = { requestId: crypto.randomUUID(), revision: f.prompt.mock.calls.at(-1)![0].revision, expiresAt: Date.now() + 3000, kind: 'suggest', text: 'Native ghost' } }
    propose(); await nextTick()
    expect(f.hostResponse.mock.calls.at(-1)?.[0]).toMatchObject({ kind: 'suggest', shown: true })
    expect(editor.state.doc.textContent).toBe('')
    expect(f.root.querySelector('.claude-prompt-suggestion')?.textContent).toBe('Native ghost')
    editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })); await nextTick()
    expect(editor.state.doc.textContent).toBe('Native ghost'); expect(f.send).not.toHaveBeenCalled()
    editor.commands.clearContent()
    await nextTick()
    f.state.isBusy = true
    const previousResponses = f.hostResponse.mock.calls.length
    propose()
    const deferredRequestId = f.state.nativePrompt.hostRequest!.requestId
    await nextTick()
    expect(f.hostResponse).toHaveBeenCalledTimes(previousResponses)
    expect(f.root.querySelector('.claude-prompt-suggestion')).toBeNull()

    f.state.isBusy = false
    await nextTick()
    expect(f.hostResponse).toHaveBeenCalledTimes(previousResponses + 1)
    expect(f.hostResponse).toHaveBeenLastCalledWith({ requestId: deferredRequestId, kind: 'suggest', shown: true })
    expect(f.root.querySelector('.claude-prompt-suggestion')?.textContent).toBe('Native ghost')
    attachments.pendingFiles.value = [file('context.txt')]; await nextTick()
    expect(f.root.querySelector('.claude-prompt-suggestion')).toBeNull()
    propose(); await nextTick(); expect(f.hostResponse.mock.calls.at(-1)?.[0]).toMatchObject({ shown: false })
  } finally { windowFocus.mockRestore() }
})


it('retains a native draft until acceptance and keeps a rejected draft retryable', async () => {
  const f = mount(vi.fn(async () => undefined))
  let accept!: () => void
  f.state.nativeSubmit = vi.fn(() => new Promise<void>(resolve => { accept = resolve }))
  await nextTick(); f.submit(); f.submit()
  await vi.waitFor(() => expect(f.state.nativeSubmit).toHaveBeenCalledOnce())
  expect(editor.state.doc.textContent).toBe('first'); expect(f.send).not.toHaveBeenCalled()
  editor.commands.insertContent(' newer'); accept()
  await vi.waitFor(() => expect(f.root.querySelector('button[type="submit"]')?.hasAttribute('disabled')).toBe(false))
  expect(editor.state.doc.textContent).toBe('first newer')
  f.state.nativeSubmit = vi.fn(async () => { throw new Error('Native hook refused') })
  await nextTick(); f.submit()
  await vi.waitFor(() => expect(f.root.textContent).toContain('Native hook refused'))
  expect(editor.state.doc.textContent).toBe('first newer'); expect(f.send).not.toHaveBeenCalled()
  f.state.nativeSubmit = vi.fn(async () => {})
  await nextTick(); f.submit()
  await vi.waitFor(() => expect(editor.state.doc.textContent).toBe(''))
})

it('keeps first-message Vim after an app command and releases it when the session takes ownership', async () => {
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  const native = vi.mocked(events.ask).mockImplementation(async () =>
    ({ ok: true, value: { state: { enabled: true, mode: 'INSERT', pending: false } } }) as never)
  const f = mount(async () => undefined)
  f.root.querySelector('[data-testid="editor-fixture"]')!.append(editor.view.dom)
  editor.view.focus()
  f.state.draftVimAvailable = true
  await vi.waitFor(() => expect(f.root.textContent).toContain('Vim · INSERT'))

  editor.commands.setContent('/cc-model haiku')
  f.submit()
  await vi.waitFor(() => expect(f.command).toHaveBeenCalledExactlyOnceWith('cc-model', 'haiku', {}))
  expect(f.send).not.toHaveBeenCalled()
  expect(f.root.textContent).toContain('Vim · INSERT')
  const releases = () => native.mock.calls.filter(([, request]) =>
    (request as { operation?: string }).operation === 'release')
  expect(releases()).toHaveLength(0)

  editor.commands.setContent('Start the review')
  f.submit()
  await vi.waitFor(() => expect(f.send).toHaveBeenCalledExactlyOnceWith('Start the review', {}))
  expect(releases()).toHaveLength(0)
  f.state.currentThread.context = { claudeCode: { sessionId: 'accepted-claude-session' } }
  await vi.waitFor(() => expect(releases()).toHaveLength(1))
  expect(f.root.textContent).not.toContain('Vim · INSERT')
})

it('routes an explicitly selected app command through the app while a native owner is attached', async () => {
  const f = mount(async () => undefined), nativeSubmit = vi.fn(async () => {});
  f.state.nativeSubmit = nativeSubmit; await nextTick();
  editor.commands.setContent('/cc-model haiku');
  f.submit();
  await vi.waitFor(() => expect(f.command).toHaveBeenCalledWith('cc-model', 'haiku', {}));
  expect(nativeSubmit).not.toHaveBeenCalled(); expect(f.send).not.toHaveBeenCalled();
  expect(editor.state.doc.textContent).toBe('');
});

it('recalls an app command with its arguments and sends it without opening completion menus', async () => {
  const f = mount(async () => undefined)
  const nativeSubmit = vi.fn(async () => ({ queued: false }))
  f.state.nativeSubmit = nativeSubmit
  await nextTick()
  const text = '/cc-model haiku #'
  const editorKey = (key: string) => f.root.querySelector('[data-testid="editor-fixture"]')!
    .dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
  editor.commands.setContent(text)
  editorKey('Enter')
  await vi.waitFor(() => expect(f.command).toHaveBeenCalledExactlyOnceWith('cc-model', 'haiku #', {}))
  expect(editor.isEmpty).toBe(true)

  editorKey('ArrowUp')
  expect(editor.state.doc.textContent).toBe(text)
  editor.commands.setTextSelection(text.length + 1)
  expect(referenceSuggestionKey.getState(editor.state)?.active).toBe(false)
  expect(commandSuggestionKey.getState(editor.state)?.selectedCommand?.name).toBe('cc-model')
  editorKey('Enter')
  await vi.waitFor(() => expect(f.command).toHaveBeenCalledTimes(2))
  expect(f.command).toHaveBeenLastCalledWith('cc-model', 'haiku #', {})
  expect(nativeSubmit).not.toHaveBeenCalled()
})

it('restores a refused prompt without opening suggestions or changing its route before an edit', async () => {
  const f = await nativeMount(true)
  const nativeSubmit = vi.fn(async () => ({ queued: false }))
  f.state.nativeSubmit = nativeSubmit
  editor.commands.clearContent()
  const ack = async () => {
    const edit = f.prompt.mock.lastCall![0]
    f.state.nativePrompt!.reply = { revision: edit.revision, status: 'applied', frame: { text: edit.text, cursor: edit.cursor } }
    await nextTick()
  }
  await ack()
  f.complete.mockClear()
  const text = '/cc-model haiku #'
  const restore = async () => {
    f.state.nativePrompt!.hostRequest = {
      kind: 'fill', requestId: crypto.randomUUID(), revision: f.prompt.mock.lastCall![0].revision,
      expiresAt: Date.now() + 3000, input: { text, mode: 'replace', ifEmpty: true, focus: true },
    }
    await nextTick()
    expect(f.hostResponse.mock.lastCall![0]).toMatchObject({ kind: 'fill', filled: true })
    expect(editor.state.doc.textContent).toBe(text)
    await ack()
  }
  await restore()
  editor.commands.setTextSelection(3)
  await ack()
  expect(commandSuggestionKey.getState(editor.state)?.active).toBe(false)
  expect(referenceSuggestionKey.getState(editor.state)?.active).toBe(false)
  expect(f.complete).not.toHaveBeenCalled()
  expect(nativeSubmit).not.toHaveBeenCalled()

  f.submit()
  await vi.waitFor(() => expect(nativeSubmit).toHaveBeenCalledExactlyOnceWith(text, {}))
  expect(f.command).not.toHaveBeenCalled()
  await vi.waitFor(() => expect(editor.isEmpty).toBe(true))
  await ack()

  f.complete.mockClear()
  await restore()
  editor.commands.insertContent(' updated')
  await ack()
  expect(f.complete).toHaveBeenCalledOnce()
  expect(commandSuggestionKey.getState(editor.state)?.selectedCommand?.name).toBe('cc-model')
})

it('suppresses the recalled command picker until text changes', async () => {
  const f = mount(async () => undefined)
  const nativeSubmit = vi.fn(async () => ({ queued: false }))
  f.state.nativeSubmit = nativeSubmit
  await nextTick()
  editor.commands.setContent('/native')
  f.submit()
  await vi.waitFor(() => expect(editor.isEmpty).toBe(true))

  f.root.querySelector('[data-testid="editor-fixture"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
  editor.commands.setTextSelection(3)
  expect(editor.state.doc.textContent).toBe('/native')
  expect(commandSuggestionKey.getState(editor.state)?.active).toBe(false)
  editor.commands.insertContent('x')
  expect(commandSuggestionKey.getState(editor.state)?.active).toBe(true)
})

it('announces the current Claude queue after a waiting prompt is removed during work', async () => {
  const f = mount(async () => undefined)
  f.state.isBusy = true
  f.state.nativeSubmit = vi.fn(async () => ({ queued: true }))
  await nextTick()
  f.submit()
  await vi.waitFor(() => expect(editor.state.doc.textContent).toBe(''))

  f.state.nativePromptQueue = {
    revision: 'queue-one',
    count: 1,
    items: [{ id: 'one', text: 'Inspect [Image #4]', imageCount: 2, editable: false, cancellable: true }],
  }
  editor.commands.setContent('Keep this draft')
  editor.commands.setTextSelection(5)
  await nextTick()
  const status = f.root.querySelector('[role="status"].sr-only')
  expect(status?.textContent).toBe('1 prompt in Claude’s queue.')
  const queue = f.root.querySelector('[aria-label="Claude prompt queue"]')
  expect(queue?.textContent).toContain('Inspect [Image #4]')
  expect(queue?.textContent?.match(/2 images/g)).toHaveLength(1)

  f.state.nativePromptQueue = undefined
  await nextTick()
  expect(status?.textContent).toBe('No prompts in Claude’s queue.')
  expect(f.root.querySelector('[aria-label="Claude prompt queue"]')).toBeNull()
  expect(f.root.textContent).not.toContain('Sent to Claude’s queue.')
  expect(editor.state.doc.textContent).toBe('Keep this draft')
  expect(editor.state.selection.from).toBe(5)
})

it('retains the parent draft and explains why a native Agent view holds its composer', async () => {
  const f = mount(vi.fn(async () => undefined))
  editor.commands.setContent('<p>Retained parent draft</p>')
  Object.assign(f.state, { disabled: true, disabledReason: 'Return to the main conversation in the native interface' }); await nextTick()
  await f.submit(); await nextTick()
  expect(f.send).not.toHaveBeenCalled(); expect(editor.state.doc.textContent).toBe('Retained parent draft')
  expect(f.root.textContent).toContain('Return to the main conversation in the native interface')
})


it('keeps native admission review unsent and does not replace typing added during review', async () => {
  const f = mount(async () => undefined)
  f.state.nativeSubmit = vi.fn(async () => ({ review: { text: 'Reviewed text', removed: 1 } }))
  await nextTick(); f.submit()
  await vi.waitFor(() => expect(editor.state.doc.textContent).toBe('Reviewed text'))
  expect(f.send).not.toHaveBeenCalled(); expect(f.root.textContent).toContain('Review and send again')
  let finish!: (result: import('#features/threads/fe/chat/native-submit.ts').ClaudeComposerSubmitResult) => void
  f.state.nativeSubmit = vi.fn(() => new Promise<import('#features/threads/fe/chat/native-submit.ts').ClaudeComposerSubmitResult>(resolve => { finish = resolve }))
  await nextTick(); f.submit(); await vi.waitFor(() => expect(f.state.nativeSubmit).toHaveBeenCalledOnce())
  editor.commands.insertContent(' newer')
  finish({ review: { text: 'Old reviewed response', removed: 1 } })
  await nextTick(); await nextTick()
  expect(editor.state.doc.textContent).toBe('Reviewed text newer')
})
it.each(['confirm', 'cancel'] as const)('clears only a confirmed unchanged native command draft (%s)', async decision => {
  const f = mount(async () => undefined)
  f.state.nativeSubmit = vi.fn(async () => ({ commandPending: true as const, revision: 1 }))
  await nextTick(); f.submit(); await vi.waitFor(() => expect(f.state.nativeSubmit).toHaveBeenCalledOnce()); await nextTick()
  expect(editor.state.doc.textContent).toBe('first')
  f.state.nativeUi = { status: 'connecting', agentInput: { revision: 1, status: 'command_done', decision } }
  await nextTick()
  expect(editor.state.doc.textContent).toBe(decision === 'confirm' ? '' : 'first')
})


it.each([{label:'Claude settings',command:'/config'},{label:'Claude tasks',command:'/tasks'},{label:'Claude MCP servers',command:'/mcp'}])('opens original $label without clearing draft, selection or pending attachments',async({label,command})=>{
  const f=await nativeMount(),upload=vi.spyOn(window.electronAPI!.media,'upload')
  let finish!:()=>void
  f.state.nativeSubmit=vi.fn(()=>new Promise<void>(resolve=>{finish=resolve}))
  attachments.pendingImages.value=[image('review.png')];attachments.pendingFiles.value=[file('review.txt')]
  editor.commands.setTextSelection({from:2,to:4});await nextTick()
  const request=f.prompt.mock.lastCall![0];f.state.nativePrompt!.reply={revision:request.revision,status:'applied',frame:{text:request.text,cursor:request.cursor}};await nextTick()
  const doc=editor.state.doc,selection=editor.state.selection
  const button=f.root.querySelector<HTMLButtonElement>('[aria-label="'+label+'"]')!;button.click();button.click()
  await vi.waitFor(()=>expect(f.state.nativeSubmit).toHaveBeenCalledExactlyOnceWith(command,{}))
  finish();await vi.waitFor(()=>expect(button.disabled).toBe(false))
  expect(editor.state.doc).toBe(doc);expect(editor.state.selection.eq(selection)).toBe(true)
  expect(attachments.pendingImages.value.map(value=>value.name)).toEqual(['review.png']);expect(attachments.pendingFiles.value.map(value=>value.name)).toEqual(['review.txt'])
  expect(upload).not.toHaveBeenCalled();expect(f.send).not.toHaveBeenCalled();expect(localStorage.getItem('chat-sent-history')).toBeNull()
})
it.each(['Claude settings','Claude tasks','Claude MCP servers'])('retains draft on %s refusal and retires the action on attachment change',async(label)=>{
  const f=await nativeMount();f.state.nativeSubmit=vi.fn(async()=>{throw new Error('Native settings refused')});await nextTick()
  f.root.querySelector<HTMLButtonElement>('[aria-label="'+label+'"]')!.click()
  await vi.waitFor(()=>expect(f.root.textContent).toContain('Native settings refused'));expect(editor.state.doc.textContent).toBe('first')
  f.state.nativeSubmit=vi.fn(async()=>{});editor.commands.insertContent(' newer');await nextTick()
  f.root.querySelector<HTMLButtonElement>('[aria-label="'+label+'"]')!.click();f.state.nativePrompt={mountId:'replacement-native-view', attachmentId:'replacement-attachment'}
  await nextTick();await nextTick();expect(f.state.nativeSubmit).not.toHaveBeenCalled();expect(editor.state.doc.textContent).toBe('first newer');expect(f.send).not.toHaveBeenCalled()
})

it.each(['reset','replacement'] as const)('retires an upload on same-thread Claude session %s', async change => {
  let finish!: (url: string) => void
  const upload=vi.fn(()=>new Promise<string>(resolve=>{finish=resolve}))
  const f=mount(upload)
  f.state.currentThread.context={claudeCode:{sessionId:'old-native-session'}}
  await nextTick()
  attachments.pendingImages.value=[image('pending-reset.png')]
  f.submit();await vi.waitFor(()=>expect(upload).toHaveBeenCalledOnce())
  f.state.currentThread.context=change==='reset'?{}:{claudeCode:{sessionId:'replacement-native-session'}}
  await nextTick()
  const sendButton=f.root.querySelector<HTMLButtonElement>('[aria-label="Send"]')!
  expect(sendButton.disabled).toBe(true)
  finish('/media/pending-reset.png')
  await vi.waitFor(()=>expect(sendButton.disabled).toBe(false))
  expect(f.send).not.toHaveBeenCalled()
  expect(f.command).not.toHaveBeenCalled()
  expect(editor.state.doc.textContent).toBe('first')
  expect(attachments.pendingImages.value.map(image=>image.name)).toEqual(['pending-reset.png'])
})

it('keeps backgrounded conversation notes editable but refuses sending to the retired parent', async () => {
  const f = mount(vi.fn().mockResolvedValue(undefined)); f.state.nativeBackgrounded = true; await nextTick()
  editor.commands.setContent('Keep these notes for the background conversation.'); await nextTick(); f.submit(); await nextTick()
  expect(f.send).not.toHaveBeenCalled(); expect(editor.state.doc.textContent).toBe('Keep these notes for the background conversation.')
  expect(f.root.textContent).toContain('This conversation moved to the background.')
  expect(f.root.querySelector<HTMLButtonElement>('[aria-label="Send"]')?.disabled).toBe(true)
})

it('keeps editing and the exact draft while a native quota decision blocks submission',async()=>{
 const f=mount(vi.fn());f.state.nativeDecisionPending=true;editor.commands.setContent('<p><strong>Keep</strong> these notes</p>');editor.commands.setTextSelection({from:1,to:5});const before=editor.getJSON(),selection=editor.state.selection.toJSON();await nextTick()
 const send=f.root.querySelector<HTMLButtonElement>('button[type="submit"]')!;expect(send.disabled).toBe(true);expect(f.root.textContent).toContain('Choose how to continue above')
 f.submit();await nextTick();expect(f.send).not.toHaveBeenCalled();expect(editor.getJSON()).toEqual(before);expect(editor.state.selection.toJSON()).toEqual(selection)
 editor.commands.insertContent('Edited');expect(editor.state.doc.textContent).toContain('Edited')
 f.state.nativeDecisionPending=false;await nextTick();expect(send.disabled).toBe(false);f.submit();await vi.waitFor(()=>expect(f.send).toHaveBeenCalledOnce())
})
it('does not send or clear a draft when a quota offer arrives during attachment collection',async()=>{
 let finish!:(url:string)=>void;const f=mount(vi.fn(()=>new Promise<string>(resolve=>{finish=resolve})));attachments.pendingImages.value=[image('keep.png')];f.submit();await vi.waitFor(()=>expect(finish).toBeTypeOf('function'))
 f.state.nativeDecisionPending=true;finish('/media/keep.png');await nextTick();await nextTick();expect(f.send).not.toHaveBeenCalled();expect(editor.state.doc.textContent).toBe('first');expect(attachments.pendingImages.value).toHaveLength(1)
})
