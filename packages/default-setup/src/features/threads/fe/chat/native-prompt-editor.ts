import { commandSuggestionKey } from '@apackdev/ui/components/tiptap/extensions/command-suggestion'
import { referenceSuggestionKey } from '../../../../extensions/tiptap/reference-suggestion.ts'
import type { Editor } from '@tiptap/core'
import { CLAUDE_UI_TEXT_LIMIT_MESSAGE, CLAUDE_UI_TEXT_MAX_LENGTH } from '#features/code/common/native-prompt-limits.ts'
import { parseClaudePromptMarkdown, rewriteClaudePromptSource } from './native-prompt-source.ts'
import { createClaudePromptSuggestion } from './native-prompt-suggestion.ts'
import { createClaudePromptDecorations, drawClaudePromptDecorations } from './native-prompt-decorations.ts'
import type { ClaudePromptHostRequest } from '#generated/types.ts'
import { TextSelection } from '@tiptap/pm/state'
import { bindClaudePromptVim, type ClaudePromptVimOptions } from './native-prompt-vim.ts'
import type { ClaudePromptEdit, ClaudePromptReply, ClaudePromptCompletionRequest, ClaudePromptCompletionReply, ClaudePromptCompletionRow } from '#generated/types.ts'
import { captureClaudePromptDocument, findClaudePromptPosition, retainClaudePromptSelectionAnchor, rewriteClaudePromptDocument, type ClaudePromptDocument, type ClaudePromptRewrite } from './native-prompt-document.ts'

/** A mounted view owns its revisions and listeners; it never owns the editor's lifetime. */
export function bindClaudePromptEditor(editor: Editor, send: ((edit: ClaudePromptEdit) => void) | undefined, onProblem: (message: string | undefined) => void, initialRevision = 0, completion?: { initialRevision?: number; available?(): boolean; ownsMenuFocus?(element: Element): boolean; request(event: ClaudePromptCompletionRequest): void; update(rows: ClaudePromptCompletionRow[], offerId?: string): void }, host?: { canSuggest(): boolean; viewport?: HTMLElement | null }, vimOptions?: ClaudePromptVimOptions) {
  const serialize = (doc: import('@tiptap/pm/model').Node): string =>
    (editor.storage as unknown as { markdown: { serializer: { serialize(doc: import('@tiptap/pm/model').Node): string } } }).markdown.serializer.serialize(doc)
  const parse = (text: string) => parseClaudePromptMarkdown(editor, text)
  const decorations = createClaudePromptDecorations()
  editor.registerPlugin(decorations.plugin)
  const suggestion = createClaudePromptSuggestion()
  editor.registerPlugin(suggestion.plugin)
  let revision = initialRevision, applying = false, disposed = false
  let completionRevision = completion?.initialRevision ?? 0
  let completionPending: { revision: number; templateOfferId?: string; snapshot: ClaudePromptDocument; selection: import('@tiptap/pm/state').Selection } | undefined
  let completionOffer: NonNullable<typeof completionPending> & { id: string; result: Extract<ClaudePromptCompletionReply, { status: 'ready' }>['result'] } | undefined
  function retireCompletions() { completionPending = undefined; completionOffer = undefined; completion?.update([]) }
  function ownsCompletionFocus(element: EventTarget | null): boolean {
    return element instanceof Element && (dom.contains(element) || completion?.ownsMenuFocus?.(element) === true)
  }
  let nativeRestoration = false
  function hasCompletionFocus(): boolean {
    return !nativeRestoration && completion?.available?.() !== false && dom.ownerDocument.hasFocus() && ownsCompletionFocus(dom.ownerDocument.activeElement)
  }
  function askCompletions(templateOfferId?: string) {
    if (!completion || disposed || editor.isDestroyed || editor.view.composing || !hasCompletionFocus()) return
    const snapshot = captureClaudePromptDocument(editor.state.doc, editor.state.selection.head, serialize, editor.state.storedMarks ?? undefined)
    if (!snapshot) return
    const revision = ++completionRevision
    completionPending = { revision, templateOfferId, snapshot, selection: editor.state.selection }
    try { completion.request({ revision, text: snapshot.text, cursor: snapshot.cursor, ...(templateOfferId ? { templateOfferId } : {}) }) } catch { retireCompletions() }
  }
  function applyCompletion(snapshot: ClaudePromptDocument, start: number, row: ClaudePromptCompletionRow): boolean {
    const range = row.replacement ?? { start, end: snapshot.cursor }
    const next = rewriteClaudePromptDocument(snapshot, {
      text: snapshot.text.slice(0, range.start) + row.text + snapshot.text.slice(range.end),
      cursor: range.start + row.text.length,
    }, serialize, parse)
    retireCompletions()
    if (!next) { onProblem('Claude completion cannot replace this token without changing editor structure'); return false }
    const tr = rewriteTransaction(next)
    tr.setSelection(TextSelection.create(tr.doc, next.position)).setStoredMarks(next.storedMarks ?? null).setMeta('claude-prompt-by', 'app')
    editor.view.dispatch(tr)
    editor.view.focus()
    return true
  }
  let fillPaint: { revision: number; text: string; drawn: ReturnType<typeof drawClaudePromptDecorations> } | undefined
  let settled = false
  let pending: { revision: number; snapshot: ClaudePromptDocument; selection: import('@tiptap/pm/state').Selection; done: Promise<boolean>; finish: (accepted: boolean) => void } | undefined
  let person = false, clearPerson: ReturnType<typeof setTimeout> | undefined
  let key: ClaudePromptEdit['key'], selectionKey: ClaudePromptEdit['key']
  const nativeKeys: Record<string, string> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right', Enter: 'return', Escape: 'escape', Tab: 'tab', Backspace: 'backspace', Delete: 'delete', PageUp: 'pageup', PageDown: 'pagedown', Home: 'home', End: 'end', Insert: 'insert' }
  const intent = (event?: Event) => {
    person = true
    if (event?.type === 'keydown') {
      const keyboard = event as KeyboardEvent
      key = keyboard.key && keyboard.key.length <= 32 ? { key: nativeKeys[keyboard.key] ?? (/^F\d{1,2}$/.test(keyboard.key) ? keyboard.key.toLowerCase() : keyboard.key), ...(keyboard.ctrlKey ? { ctrl: true as const } : {}), ...(keyboard.shiftKey ? { shift: true as const } : {}), ...(keyboard.metaKey ? { meta: true as const } : {}) } : undefined
      selectionKey = key
    } else if (event?.type !== 'beforeinput') { key = undefined; selectionKey = undefined }
    if (clearPerson) clearTimeout(clearPerson)
    clearPerson = setTimeout(() => { person = false; key = undefined }, 0)
  }
  const dom = editor.view.dom
  let revealFrame: number | undefined
  const revealFocusedCaret = () => {
    if (!disposed && !editor.isDestroyed && editor.isFocused && dom.ownerDocument.hasFocus() && !editor.view.composing) {
      // Chromium may move the caret before its deferred selectionchange reaches ProseMirror.
      synchronizeSelection(true)
    }
  }
  const caretResize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => {
    if (revealFrame !== undefined) cancelAnimationFrame(revealFrame)
    revealFrame = requestAnimationFrame(() => { revealFrame = undefined; revealFocusedCaret() })
  })
  caretResize?.observe(dom)
  if (dom.parentElement) caretResize?.observe(dom.parentElement)
  if (host?.viewport) caretResize?.observe(host.viewport)
  const stopCaretReveal = () => { caretResize?.disconnect(); if (revealFrame !== undefined) cancelAnimationFrame(revealFrame) }
  const events = ['beforeinput', 'keydown', 'paste', 'drop', 'pointerdown'] as const
  for (const event of events) dom.addEventListener(event, intent, true)
  // A native reply can arrive between browser caret movement and selectionchange delivery.
  // Adopt that visible selection before any acknowledgement transaction paints the old one.
  function synchronizeSelection(reveal = false): void {
    if (disposed || applying || editor.isDestroyed || editor.view.composing || dom.ownerDocument.activeElement !== dom) return
    const selection = dom.ownerDocument.getSelection()
    if (!selection?.anchorNode || !selection.focusNode || !dom.contains(selection.anchorNode) || !dom.contains(selection.focusNode)) return
    let anchor: number, head: number
    try {
      anchor = editor.view.posAtDOM(selection.anchorNode, selection.anchorOffset)
      head = editor.view.posAtDOM(selection.focusNode, selection.focusOffset)
    } catch { return } // Leave an unfinished browser content mutation to ProseMirror's observer.
    if (anchor < 0 || head < 0 || anchor > editor.state.doc.content.size || head > editor.state.doc.content.size) return
    const { state } = editor
    const changed = anchor !== state.selection.anchor || head !== state.selection.head
    if (!changed && !reveal) return
    const tr = state.tr
    if (changed) {
      const observedKey = selectionKey
      intent(); key = observedKey; selectionKey = observedKey
      const next = TextSelection.between(state.doc.resolve(anchor), state.doc.resolve(head))
      tr.setSelection(next).setMeta('claude-prompt-by', 'person')
    }
    if (reveal) tr.scrollIntoView()
    editor.view.dispatch(tr)
  }
  function currentCompletion(offerId: string) {
    const offer = completionOffer
    if (!offer || offer.id !== offerId || disposed || editor.isDestroyed || editor.view.composing || editor.state.doc !== offer.snapshot.doc || !editor.state.selection.eq(offer.selection)) return
    if (!hasCompletionFocus()) { retireCompletions(); return }
    // Accepting the browser's newer caret retires the offer before focus or text can move.
    synchronizeSelection()
    if (completionOffer === offer) return offer
  }
  // Chromium on macOS can scroll a constrained composer on Home/End without moving its caret.
  const moveToLineBoundary = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || editor.view.composing || !editor.isEditable
      || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !/^(Home|End)$/.test(event.key)
      || dom.ownerDocument.activeElement !== dom || !dom.ownerDocument.defaultView?.navigator.platform.startsWith('Mac')) return
    const selection = dom.ownerDocument.getSelection()
    if (!selection?.focusNode || !selection.anchorNode || !selection.modify
      || !dom.contains(selection.focusNode) || !dom.contains(selection.anchorNode)) return
    // Navigate from the active end of a range, including a backwards selection.
    if (!selection.isCollapsed) selection.collapse(selection.focusNode, selection.focusOffset)
    selection.modify('move', event.key === 'Home' ? 'backward' : 'forward', 'lineboundary')
    event.preventDefault()
    synchronizeSelection(true)
  }
  dom.addEventListener('keydown', moveToLineBoundary, true)
  // ProseMirror's deferred focus repair can paint an earlier range before Chromium
  // delivers selectionchange. Adopt the browser's navigation result at keyup.
  const navigationFinished = (event: KeyboardEvent) => {
    if (!event.isComposing && /^(Arrow(Up|Down|Left|Right)|Home|End|Page(Up|Down))$/.test(event.key)) synchronizeSelection()
  }
  dom.addEventListener('keyup', navigationFinished, true)
  // Browser selection changes can arrive in a later task than their key/pointer event.
  // Capture before ProseMirror's document observer publishes the resulting selection.
  const selectionChanged = () => {
    const selection = dom.ownerDocument.getSelection()
    if (dom.ownerDocument.activeElement !== dom || !selection?.anchorNode || !selection.focusNode || !dom.contains(selection.anchorNode) || !dom.contains(selection.focusNode)) {
      person = false; key = undefined; selectionKey = undefined; return
    }
    const observedKey = selectionKey
    intent(); key = observedKey; selectionKey = observedKey
    synchronizeSelection()
  }
  // Formatting may precede Chromium's deferred selectionchange after Shift+Arrow.
  // Use the visible range before a mark shortcut consumes the model selection.
  const formattingKey = (event: KeyboardEvent) => {
    if (!event.isComposing && !event.altKey && (event.ctrlKey || event.metaKey) && ['b', 'i'].includes(event.key.toLowerCase())) synchronizeSelection()
  }
  dom.addEventListener('keydown', formattingKey, true)
  dom.ownerDocument.addEventListener('selectionchange', selectionChanged, true)

  function finishPending(accepted: boolean) {
    settled = accepted
    pending?.finish(accepted)
    pending = undefined
  }
  function publish(by?: 'app' | 'person') {
    if (applying) selectionKey = undefined
    if (disposed || applying || editor.isDestroyed) return
    finishPending(false)
    retireCompletions()
    if (editor.view.composing) return
    if (!send) { revision++; finishPending(true); return }
    const snapshot = captureClaudePromptDocument(editor.state.doc, editor.state.selection.head, serialize, editor.state.storedMarks ?? undefined)
    revision++
    if (fillPaint?.revision !== revision) fillPaint = undefined
    if (!snapshot) { onProblem('Claude prompt hooks cannot map this editor selection'); return }
    if (snapshot.text.length > CLAUDE_UI_TEXT_MAX_LENGTH) { onProblem(CLAUDE_UI_TEXT_LIMIT_MESSAGE); return }
    let finish!: (accepted: boolean) => void
    const done = new Promise<boolean>(resolve => { finish = resolve })
    pending = { revision, snapshot, selection: editor.state.selection, done, finish }
    onProblem(undefined)
    const origin = by ?? (person ? 'person' : 'app')
    selectionKey = undefined
    try { send({ revision, text: snapshot.text, cursor: snapshot.cursor, by: origin, ...(origin === 'person' && key ? { key } : {}) }) }
    catch (error) { finishPending(false); onProblem(error instanceof Error ? error.message : 'Claude input could not be sent') }
  }
  type DraftFill = Extract<ClaudePromptHostRequest, { kind: 'fill' }>['input']
  function prepareDraft(input: DraftFill, expectedRevision: number, prepend = false) {
    if (disposed || editor.isDestroyed || editor.view.composing || revision !== expectedRevision) return
    const snapshot = captureClaudePromptDocument(editor.state.doc, editor.state.selection.head, serialize, editor.state.storedMarks ?? undefined)
    if (!snapshot || input.ifEmpty && snapshot.text !== '') return
    const offset = prepend || input.mode === 'replace' ? 0 : input.mode === 'append' ? snapshot.text.length : snapshot.cursor
    const text = input.mode === 'replace' ? input.text : snapshot.text.slice(0, offset) + input.text + snapshot.text.slice(offset)
    const cursor = prepend ? 0 : offset + input.text.length
    let runs = (input.decorations ?? []).map(run => ({ ...run, start: run.start + offset, end: run.end + offset }))
    const hints = runs.filter(run => run.start === run.end && run.virtualText)
    if (hints.length) {
      // Use the whole draft, since insert and append can join adjacent Unicode.
      let from = 0
      const projection = hints.map(run => {
        const prefix = text.slice(from, run.start)
        from = run.start
        return prefix + run.virtualText
      }).join('') + text.slice(from)
      if (text !== text.normalize('NFC') || projection !== projection.normalize('NFC')) runs = runs.filter(run => run.start !== run.end)
    }
    let parserRefused = false
    const parseFill = (value: string) => { try { return parse(value) } catch (error) { parserRefused = true; throw error } }
    // Replacing a literal draft must also release reference metadata from its former text.
    const startsWithSource = snapshot.doc.firstChild?.type.name === 'claudePromptSource'
    const replacesSource = input.mode === 'replace' && startsWithSource
    // Equal reference tokens can make a text diff place this insertion at the wrong occurrence.
    const literalSource = startsWithSource && snapshot.doc.firstChild?.textContent === snapshot.text
    const sourceInsertion = literalSource && input.mode !== 'replace' ? offset : undefined
    let next: ReturnType<typeof rewriteClaudePromptDocument> = replacesSource ? rewriteClaudePromptSource(snapshot, { text, cursor }, serialize, parseFill, true) : undefined
    next ??= rewriteClaudePromptDocument(snapshot, { text, cursor, sourceInsertion }, serialize, parseFill, runs.flatMap(run => [run.start, run.end]))
    if (parserRefused || sourceInsertion !== undefined && !next) return
    if (!next && input.mode === 'replace') {
      // A full replacement may release old atoms; prefer a rich result when its caret is representable.
      try {
        const empty = parseFill(''), blank = captureClaudePromptDocument(empty, 1, serialize)
        if (blank) next = rewriteClaudePromptDocument(blank, { text, cursor }, serialize, parseFill, runs.flatMap(run => [run.start, run.end]))
      } catch { return }
      if (parserRefused) return
    }
    next ??= rewriteClaudePromptSource(snapshot, { text, cursor }, serialize, parseFill, input.mode === 'replace')
    if (!next) {
      let atoms = false
      snapshot.doc.descendants(node => { if (node.isAtom && !node.isText) atoms = true })
      if (atoms && input.mode !== 'replace') return
      try {
        const doc = parse(text)
        const position = findClaudePromptPosition(doc, cursor, serialize)
        if (serialize(doc) !== text || position === undefined) return
        next = { doc, position }
      } catch { return }
    }
    return { next, text, offset, runs, before: snapshot.text }
  }
  function rewriteTransaction(next: ClaudePromptRewrite) {
    const tr = editor.state.tr
    if (next.sourceEdit?.before === tr.doc) return tr.step(next.sourceEdit.step)
    if (next.doc !== tr.doc) tr.replaceWith(0, tr.doc.content.size, next.doc.content)
    return tr
  }
  function retainNativeRestoration(tr: import('@tiptap/pm/state').Transaction) {
    tr.setMeta(commandSuggestionKey, { restoredPrompt: 'native' })
      .setMeta(referenceSuggestionKey, { restoredPrompt: 'native' })
  }
  function placeDraft(input: DraftFill, expectedRevision: number, origin: 'app' | 'person', prepend = false): boolean {
    const prepared = prepareDraft(input, expectedRevision, prepend)
    if (!prepared) return false
    const { next, runs } = prepared
    const drawn = drawClaudePromptDecorations(next.doc, runs, serialize, next.sourcePositions, next.sourceOffsets)
    fillPaint = origin === 'app' ? { revision: revision + 1, text: serialize(next.doc), drawn } : undefined
    const tr = rewriteTransaction(next)
    tr.setSelection(TextSelection.create(tr.doc, next.position)).setStoredMarks(next.storedMarks ?? null).setMeta('claude-prompt-by', origin)
    tr.setMeta(decorations.key, drawn)
    if (input.focus && origin === 'app') retainNativeRestoration(tr)
    if (next.doc.firstChild?.type.name === 'claudePromptSource' && dom.ownerDocument.hasFocus()) tr.scrollIntoView()
    editor.view.dispatch(tr)
    if (fillPaint?.revision === revision) fillPaint = { ...fillPaint, text: serialize(editor.state.doc), drawn: decorations.key.getState(editor.state) ?? drawn }
    if (input.focus && origin === 'app' && dom.ownerDocument.hasFocus()) {
      const active = dom.ownerDocument.activeElement
      // A restored prompt may reclaim the dismissed notice, never a newly selected control.
      if (active === dom.ownerDocument.body || active === dom || active?.closest('[data-native-notice="refusal_fallback_prompt"]')) editor.view.focus()
    }
    return true
  }
  function dismissSuggestion() {
    if (!disposed && !editor.isDestroyed && suggestion.key.getState(editor.state)) editor.view.dispatch(editor.state.tr.setMeta(suggestion.key, null))
  }
  function acceptSuggestion(event: KeyboardEvent) {
    if (disposed || editor.isDestroyed || event.defaultPrevented || event.isComposing || editor.view.composing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || !['Tab', 'ArrowRight'].includes(event.key) || (host && !host.canSuggest())) return
    const text = suggestion.key.getState(editor.state)
    if (text && editor.isEmpty && placeDraft({ mode: 'replace', text }, revision, 'person')) {
      event.preventDefault(); event.stopImmediatePropagation()
    }
  }
  const transaction = ({ transaction }: { transaction: import('@tiptap/pm/state').Transaction }) => {
    if (transaction.docChanged && !applying) nativeRestoration = transaction.getMeta(commandSuggestionKey)?.restoredPrompt === 'native'
    if (transaction.docChanged || transaction.selectionSet) publish(transaction.getMeta('claude-prompt-by'))
  }
  // Preedit can begin before ProseMirror publishes a document or selection change.
  const compositionStart = () => { dismissSuggestion(); retireCompletions() }
  const compositionEnd = () => { intent(); publish() }
  const destroyed = () => { stopCaretReveal(); finishPending(false) }
  editor.on('destroy', destroyed)
  editor.on('transaction', transaction)
  dom.addEventListener('compositionend', compositionEnd)
  dom.addEventListener('compositionstart', compositionStart)
  const vim = vimOptions ? bindClaudePromptVim({
    ...vimOptions,
    available: () => !disposed && !editor.isDestroyed && editor.isFocused && dom.ownerDocument.hasFocus() && vimOptions.available(),
  }, () => {
    synchronizeSelection()
    const { doc, selection, storedMarks } = editor.state
    const paragraph = doc.firstChild
    // Claude's Vim editor works on the visible text. A plain Apack draft
    // doesn't need Markdown escapes that have no caret positions on screen.
    const plain = doc.childCount === 1 && paragraph?.type.name === 'paragraph' && !storedMarks?.length
      && (paragraph.childCount === 0 || paragraph.childCount === 1 && paragraph.firstChild?.isText && !paragraph.firstChild.marks.length)
    const vimSerialize: typeof serialize = plain ? value => value.textContent : serialize
    const snapshot = captureClaudePromptDocument(doc, selection.head, vimSerialize, storedMarks ?? undefined)
    if (!snapshot || snapshot.text.length > CLAUDE_UI_TEXT_MAX_LENGTH || editor.view.composing) return
    const columns = Math.min(500, Math.max(1, Math.floor(dom.clientWidth / 8)))
    return {
      prompt: { text: snapshot.text, cursor: snapshot.cursor, columns },
      apply(edit, fallback) {
        if (disposed || editor.isDestroyed || editor.view.composing || editor.state.doc !== doc || !editor.state.selection.eq(selection)) return false
        if (fallback) {
          editor.view.dispatch(editor.state.tr.insertText(fallback).setMeta('claude-prompt-by', 'person'))
          vim?.insert(fallback)
          return true
        }
        if (edit.undo) return editor.commands.undo()
        if (!edit.consumed && edit.anchor === undefined && edit.text === snapshot.text && edit.cursor === snapshot.cursor) return false
        const motionOnly = edit.text === snapshot.text
        const next = plain || motionOnly
          ? rewriteClaudePromptDocument(snapshot, edit, vimSerialize)
          : rewriteClaudePromptDocument(snapshot, edit, serialize, parse) ?? rewriteClaudePromptSource(snapshot, edit, serialize, parse)
        const anchor = edit.anchor === undefined ? next?.position : next && findClaudePromptPosition(next.doc, edit.anchor, vimSerialize)
        if (!next || anchor === undefined) {
          onProblem('Claude Vim edit cannot be represented without changing the draft structure')
          return false
        }
        const tr = rewriteTransaction(next)
        tr.setSelection(TextSelection.create(tr.doc, anchor, next.position))
          .setStoredMarks(next.storedMarks ?? null).setMeta('claude-prompt-by', 'person')
        editor.view.dispatch(tr.scrollIntoView())
        return true
      },
    }
  }, onProblem) : undefined
  const vimKey = (event: KeyboardEvent) => { vim?.key(event) }
  const vimFocus = () => { vim?.refresh() }
  const vimInput = (event: InputEvent) => {
    if (event.inputType === 'insertText' && !event.isComposing && event.data) vim?.insert(event.data)
  }
  if (vim) {
    dom.addEventListener('keydown', vimKey, true)
    dom.addEventListener('focus', vimFocus)
    dom.addEventListener('input', vimInput)
  }
  dom.addEventListener('keydown', acceptSuggestion, true)
  const onCompletionFocusOut = (event: FocusEvent) => {
    if ((completionPending || completionOffer) && ownsCompletionFocus(event.target) && !ownsCompletionFocus(event.relatedTarget)) retireCompletions()
  }
  if (completion) dom.ownerDocument.addEventListener('focusout', onCompletionFocusOut, true)
  const onWindowBlur = () => { dismissSuggestion(); retireCompletions() }
  const ownerWindow = dom.ownerDocument.defaultView
  ownerWindow?.addEventListener('blur', onWindowBlur)
  publish()
  function currentDraft() {
    if (disposed || editor.isDestroyed || editor.view.composing) return
    const snapshot = captureClaudePromptDocument(editor.state.doc, editor.state.selection.head, serialize, editor.state.storedMarks ?? undefined)
    return snapshot ? { text: snapshot.text, cursor: snapshot.cursor } : undefined
  }
  return {
    get revision() { return revision },
    readDraft() {
      synchronizeSelection()
      return currentDraft()
    },
    fillHostDraft(input: DraftFill, expectedRevision: number) {
      if (revision !== expectedRevision) return { filled: false }
      // A delayed selectionchange must retire the revision that authorized this fill.
      synchronizeSelection()
      const before = currentDraft()
      const filled = placeDraft(input, expectedRevision, 'app')
      const change = filled && before ? currentDraft() : undefined
      return change && change.text !== before?.text ? { filled, change } : { filled }
    },
    fillDraft(input: Extract<ClaudePromptHostRequest, { kind: 'fill' }>['input'], expectedRevision: number): boolean {
      return placeDraft(input, expectedRevision, 'app')
    },
    restoreQueuedText(text: string): boolean {
      const snapshot = captureClaudePromptDocument(editor.state.doc, editor.state.selection.head, serialize, editor.state.storedMarks ?? undefined)
      if (!snapshot || !text) return false
      // Keep the returned text separate from the existing draft in Markdown's block layout.
      return placeDraft({mode: 'insert', text: snapshot.text ? text + '\n\n' : text}, revision, 'person', true)
    },
    showSuggestion(text: string, expectedRevision: number): boolean {
      if (disposed || editor.isDestroyed || editor.view.composing || revision !== expectedRevision || !editor.isEmpty || !text.trim() || text.length > CLAUDE_UI_TEXT_MAX_LENGTH || (host && !host.canSuggest())) return false
      const prepared = prepareDraft({ mode: 'replace', text }, expectedRevision)
      if (!prepared || prepared.before !== '') return false
      editor.view.dispatch(editor.state.tr.setMeta(suggestion.key, text))
      return true
    },
    dismissSuggestion() { dismissSuggestion() },
    handleVimKey(event: KeyboardEvent) { return vim?.key(event) ?? false },
    /** Settle this edit only; newer edits retire this send intent instead of joining it. */
    settle(): Promise<boolean> {
      const current = () => pending?.done ?? Promise.resolve(settled && !disposed && !editor.isDestroyed && !editor.view.composing)
      return vim?.settle()?.then(current) ?? current()
    },
    /** Staging keeps the local caption editable. Only the later native Send submits it. */
    settleLocalDraft(): Promise<boolean> {
      const current = () => Promise.resolve(!disposed && !editor.isDestroyed && !editor.view.composing)
      return vim?.settle()?.then(current) ?? current()
    },
    receive(reply: ClaudePromptReply) {
      if (disposed || !pending || reply.revision !== pending.revision || editor.isDestroyed) return
      if (editor.view.composing) { finishPending(false); return }
      synchronizeSelection()
      if (!pending || reply.revision !== pending.revision) return
      const { snapshot, selection } = pending
      if (editor.state.doc !== snapshot.doc || !editor.state.selection.eq(selection)) { finishPending(false); return }
      if (reply.status === 'error') { onProblem(reply.message); finishPending(false); return }
      if (reply.frame.superseded) { finishPending(false); return }
      const next = rewriteClaudePromptDocument(snapshot, reply.frame, serialize, parse, reply.frame.decorations?.flatMap(run => [run.start, run.end])) ?? rewriteClaudePromptSource(snapshot, reply.frame, serialize, parse)
      if (!next) { onProblem('Claude prompt rewrite cannot be represented without changing editor structure'); finishPending(false); return }
      applying = true
      try {
        const tr = rewriteTransaction(next)
        // A text/cursor acknowledgment carries no selection-range change.
        if (next.doc !== snapshot.doc || reply.frame.cursor !== snapshot.cursor) {
          const anchor = retainClaudePromptSelectionAnchor(snapshot, selection, next, serialize)
          tr.setSelection(TextSelection.create(tr.doc, anchor ?? next.position, next.position)).setStoredMarks(anchor === undefined ? next.storedMarks ?? null : null)
        }
        // Native app adoption returns only text/cursor. It acknowledges this fill, not a new edit.
        const drawn = reply.frame.decorations ? drawClaudePromptDecorations(tr.doc, reply.frame.decorations, serialize, next.sourcePositions, next.sourceOffsets) : fillPaint?.revision === reply.revision && fillPaint.text === reply.frame.text ? fillPaint.drawn : drawClaudePromptDecorations(tr.doc, [], serialize)
        const currentPaint = decorations.key.getState(editor.state)
        fillPaint = next.normalized ? { revision: revision + 1, text: serialize(tr.doc), drawn } : undefined
        // An acknowledgement without document, selection or paint changes needs no transaction. Redrawing during a key sequence
        // can restore the model selection before Chromium delivers its latest selectionchange.
        if (tr.docChanged || tr.selectionSet || drawn !== currentPaint) {
          tr.setMeta(decorations.key, drawn)
          if (tr.docChanged && nativeRestoration) retainNativeRestoration(tr)
          if (next.doc.firstChild?.type.name === 'claudePromptSource' && editor.isFocused && dom.ownerDocument.hasFocus()) tr.scrollIntoView()
          editor.view.dispatch(tr)
        }
        if (fillPaint) fillPaint = { ...fillPaint, text: serialize(editor.state.doc), drawn: decorations.key.getState(editor.state) ?? drawn }
        onProblem(undefined)
        finishPending(true)
        if (!next.normalized) askCompletions()
      } catch (error) {
        finishPending(false)
        onProblem(error instanceof Error ? error.message : 'Claude input could not be applied')
      } finally { applying = false }
      // Rich Markdown has one canonical spelling; adopt it without another person-hook pass.
      if (next.normalized) publish('app')
    },
    receiveCompletions(reply: ClaudePromptCompletionReply) {
      const pending = completionPending
      if (!pending || disposed || editor.isDestroyed || reply.revision !== pending.revision) return
      if (editor.view.composing || !hasCompletionFocus() || reply.status !== 'ready' || reply.result.superseded || editor.state.doc !== pending.snapshot.doc || !editor.state.selection.eq(pending.selection)) { retireCompletions(); return }
      synchronizeSelection()
      if (completionPending !== pending) return
      completionPending = undefined
      if (pending.templateOfferId) {
        const [row] = reply.result.suggestions
        if (row?.templateOfferId === pending.templateOfferId && reply.result.start !== undefined) applyCompletion(pending.snapshot, reply.result.start, row)
        return
      }
      completionOffer = { ...pending, id: crypto.randomUUID(), result: reply.result }
      completion?.update(reply.result.suggestions, completionOffer.id)
    },
    dismissCompletions() { retireCompletions() },
    canFocusCompletion(offerId: string): boolean { return currentCompletion(offerId) !== undefined },
    selectCompletion(index: number, offerId: string): boolean {
      const offer = currentCompletion(offerId), row = offer?.result.suggestions[index]
      if (!offer || !row || offer.result.start === undefined) return false
      if (row.templateOfferId) {
        editor.view.focus()
        retireCompletions()
        askCompletions(row.templateOfferId)
        return true
      }
      return applyCompletion(offer.snapshot, offer.result.start, row)
    },
    dispose() {
      vim?.dispose()
      dom.removeEventListener('keydown', vimKey, true)
      dom.removeEventListener('focus', vimFocus)
      dom.removeEventListener('input', vimInput)
      stopCaretReveal()
      disposed = true; selectionKey = undefined; fillPaint = undefined; finishPending(false); retireCompletions()
      if (clearPerson) clearTimeout(clearPerson)
      editor.off('transaction', transaction)
      editor.off('destroy', destroyed)
      if (!editor.isDestroyed) { editor.unregisterPlugin(decorations.key); editor.unregisterPlugin(suggestion.key) }
      for (const event of events) dom.removeEventListener(event, intent, true)
      dom.ownerDocument.removeEventListener('selectionchange', selectionChanged, true)
      dom.ownerDocument.removeEventListener('focusout', onCompletionFocusOut, true)
      dom.removeEventListener('keydown', formattingKey, true)
      dom.removeEventListener('keydown', moveToLineBoundary, true)
      dom.removeEventListener('keyup', navigationFinished, true)
      dom.removeEventListener('compositionend', compositionEnd)
      dom.removeEventListener('compositionstart', compositionStart)
      dom.removeEventListener('keydown', acceptSuggestion, true)
      ownerWindow?.removeEventListener('blur', onWindowBlur)
    },
  }
}
