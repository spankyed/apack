import { createApp, h, nextTick, type App } from 'vue'
import { startFeTestRuntime, stopFeTestRuntime } from '@apackdev/sdk/testing'
import { Editor } from '@tiptap/vue-3'
import StarterKit from '@tiptap/starter-kit'
import { Plugin } from '@tiptap/pm/state'
import CommandPopup from '@apackdev/ui/components/tiptap/CommandSuggestionPopup'
import ReferencePopup from '#extensions/tiptap/ReferenceSuggestionPopup.vue'
import { commandSuggestionKey } from '@apackdev/ui/components/tiptap/extensions/command-suggestion'
import { referenceSuggestionKey } from '#extensions/tiptap/reference-suggestion.ts'
import { setEditorCompletionOffer } from '@apackdev/sdk/fe'

const fixture = vi.hoisted(() => ({ empty: false }))
vi.mock('@apackdev/ui/components/tiptap/composables/useCommandItems', async () => {
  const { ref } = await import('vue')
  return { useCommandItems: () => ({ commands: ref(fixture.empty ? [] : [{ name: 'host-command', description: 'Host' }]) }) }
})
vi.mock('#extensions/tiptap/useReferenceItems.ts', async () => {
  const { ref } = await import('vue')
  return { useReferenceItems: () => ({ categories: ref(fixture.empty ? [] : [{ featureRef: 'test/notes', id: 'notes', declaration: { label: 'Notes' } }]), items: ref([]) }) }
})
let app: App, editor: Editor
beforeEach(() => { fixture.empty = false; startFeTestRuntime({ catalog: { status: () => 'ready', problem: () => undefined, frontend: () => [], artifacts: () => [], blocks: () => [], events: () => [], dsl: () => [], steps: () => [], references: () => [], subscribe: () => () => {} } }); HTMLElement.prototype.scrollIntoView = vi.fn() })
afterEach(() => { app?.unmount(); editor?.destroy(); document.body.replaceChildren(); stopFeTestRuntime() })

function mount(kind: 'command' | 'reference', anchorTop?: number, referenceLevel: 'category' | 'items' = 'category') {
  editor = new Editor({ extensions: [StarterKit], content: kind === 'command' ? '/h' : '@n' })
  if (kind === 'command') editor.registerPlugin(new Plugin({ key: commandSuggestionKey, state: { init: () => ({ active: true, query: 'h', selectedCommand: null, previousCommand: null }), apply: (_tr, state) => state } }))
  else editor.registerPlugin(new Plugin({ key: referenceSuggestionKey, state: { init: () => ({ active: true, query: 'n', triggerPos: 1, level: referenceLevel, selectedCategory: referenceLevel === 'items' ? 'notes' : null, categoryQuery: '' }), apply: (_tr, state) => state } }))
  const select = vi.fn(() => true), dismiss = vi.fn()
  setEditorCompletionOffer(editor, { id: 'offer-one', rows: [{ text: 'native-result', label: 'Native row', select }], dismiss })
  const root = document.createElement('div')
  const card = document.createElement('div')
  card.append(editor.view.dom)
  document.body.append(root, card)
  vi.spyOn(editor.view, 'coordsAtPos').mockReturnValue({ top: 510, bottom: 530, left: 130, right: 130 })
  if (anchorTop !== undefined) {
    card.setAttribute('data-composer-suggestion-anchor', '')
    vi.spyOn(card, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, anchorTop, 540, 215))
  }
  app = createApp({ render: () => h(kind === 'command' ? CommandPopup : ReferencePopup, { editor }) }); app.mount(root)
  return { select, dismiss }
}

it.each(['command', 'reference'] as const)('appends native rows after %s rows without taking the initial selection', async kind => {
  const f = mount(kind); await nextTick()
  const popup = document.querySelector(kind === 'command' ? '.command-suggestion-popup' : '.reference-suggestion-popup')!
  expect(popup.textContent).toContain(kind === 'command' ? '/host-command' : 'Notes')
  const native = popup.querySelector('[data-native-completion-rows] button')!
  expect(native.textContent).toContain('Native row')
  expect(native.classList.contains('is-selected')).toBe(false)
  expect(popup.querySelector('.is-selected')?.textContent).toContain(kind === 'command' ? '/host-command' : 'Notes')
  editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })); await nextTick()
  expect(native.classList.contains('is-selected')).toBe(true)
  editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  expect(f.select).toHaveBeenCalledOnce()
})

it('retires the native offer when escaping the host popup', async () => {
  const f = mount('command'); await nextTick()
  editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  expect(f.dismiss).toHaveBeenCalledOnce()
})


it.each(['command', 'reference'] as const)('leaves native rows unhighlighted when the %s list is empty', async kind => {
  fixture.empty = true
  const f = mount(kind); await nextTick()
  const row = document.querySelector('[data-native-completion-rows] button')!
  expect(row.classList.contains('is-selected')).toBe(false)
  editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })); await nextTick()
  expect(row.classList.contains('is-selected')).toBe(true)
  editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  expect(f.select).toHaveBeenCalledOnce()
})

it('shows the empty command state only when there are no Apack commands or Claude suggestions', async () => {
  fixture.empty = true
  mount('command')
  await nextTick()
  const popup = document.querySelector('.command-suggestion-popup')!
  expect(popup.querySelector('[data-native-completion-rows] button')?.textContent).toContain('Native row')
  expect(popup.querySelector('.command-suggestion-empty')).toBeNull()

  setEditorCompletionOffer(editor, undefined)
  await nextTick()
  expect(popup.querySelector('.command-suggestion-empty')?.textContent).toContain('No matching commands')
})

it('positions slash suggestions above the whole composer when its card is the anchor', async () => {
  mount('command', 345)
  await nextTick()
  const popup = document.querySelector<HTMLElement>('.command-suggestion-popup')!
  expect(popup.style.bottom).toBe(`${window.innerHeight - 345 + 6}px`)
  expect(popup.style.width).toBe('320px')
})

it('keeps caret positioning in editors without a composer anchor', async () => {
  mount('command')
  await nextTick()
  const popup = document.querySelector<HTMLElement>('.command-suggestion-popup')!
  expect(popup.style.bottom).toBe(`${window.innerHeight - 510 + 4}px`)
  expect(popup.style.left).toBe('130px')
})

it.each([
  { level: 'category', emptyMessage: 'No matching categories' },
  { level: 'items', emptyMessage: 'No matching items' },
] as const)('shows the reference empty state at the $level level only when both sources are empty', async ({ level, emptyMessage }) => {
  fixture.empty = true
  mount('reference', 345, level)
  await nextTick()
  const popup = document.querySelector<HTMLElement>('.reference-suggestion-popup')!
  expect(popup.style.bottom).toBe(`${window.innerHeight - 345 + 6}px`)
  expect(popup.querySelector('[data-native-completion-rows] button')?.textContent).toContain('Native row')
  expect(popup.querySelector('.reference-suggestion-empty')).toBeNull()

  setEditorCompletionOffer(editor, undefined)
  await nextTick()
  expect(popup.querySelector('.reference-suggestion-empty')?.textContent).toContain(emptyMessage)
})

it.each(['command', 'reference'] as const)('leaves IME keys with the editor while the %s picker is open', async kind => {
  const f = mount(kind)
  await nextTick()
  const popup = document.querySelector(kind === 'command' ? '.command-suggestion-popup' : '.reference-suggestion-popup')!
  const editorDom = editor.view.dom
  // Observe the picker's capture listener without letting jsdom run ProseMirror's
  // default editing. A real input method handles those keys in the desktop test.
  editorDom.addEventListener('keydown', event => event.stopImmediatePropagation(), { capture: true })
  const draft = editor.state.doc
  const selection = editor.state.selection
  const initial = popup.querySelector('.is-selected')
  const composingArrow = new KeyboardEvent('keydown', { key: 'ArrowDown', isComposing: true, bubbles: true, cancelable: true })
  editorDom.dispatchEvent(composingArrow)
  expect(composingArrow.defaultPrevented).toBe(false)
  expect(popup.querySelector('.is-selected')).toBe(initial)

  for (const input of [{ key: 'Enter', isComposing: true }, { key: 'Enter', keyCode: 229 }, { key: 'Escape', keyCode: 229 }]) {
    const event = new KeyboardEvent('keydown', { ...input, bubbles: true, cancelable: true })
    editorDom.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
  }
  expect(editor.state.doc).toBe(draft)
  expect(editor.state.selection.eq(selection)).toBe(true)
  expect(f.select).not.toHaveBeenCalled()
  expect(f.dismiss).not.toHaveBeenCalled()
})

it.each(['command', 'reference'] as const)('hides the %s picker during preedit and restores the fresh offer', async kind => {
  fixture.empty = true
  mount(kind)
  await nextTick()
  const selector = kind === 'command' ? '.command-suggestion-popup' : '.reference-suggestion-popup'
  expect(document.querySelector(selector)?.textContent).toContain('Native row')
  const editorDom = editor.view.dom
  editorDom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
  setEditorCompletionOffer(editor, undefined)
  await nextTick()
  expect(document.querySelector(selector)).toBeNull()

  editorDom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
  setEditorCompletionOffer(editor, {
    id: 'offer-after-composition',
    rows: [{ text: 'next-result', label: 'Fresh native row', select: () => true }],
    dismiss: () => {},
  })
  await nextTick()
  expect(document.querySelector(selector)?.textContent).toContain('Fresh native row')
  expect(document.querySelector(selector)?.querySelector('.is-selected')).toBeNull()
})
