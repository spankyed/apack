import type { ClaudeUiVimEdit } from '#features/code/common/native-vim.ts'

export function readPlainReplySelection(field: HTMLTextAreaElement) {
  const backward = field.selectionDirection === 'backward'
  return {
    text: field.value,
    anchor: backward ? field.selectionEnd : field.selectionStart,
    cursor: backward ? field.selectionStart : field.selectionEnd,
  }
}

export function applyPlainReplyVim(field: HTMLTextAreaElement, previous: ReturnType<typeof readPlainReplySelection>,
  edit: ClaudeUiVimEdit, fallback?: string) {
  const current = readPlainReplySelection(field)
  if (previous.text !== current.text || previous.anchor !== current.anchor || previous.cursor !== current.cursor) return false

  const document = field.ownerDocument
  if (edit.undo) return document.activeElement === field && document.execCommand('undo')
  const start = Math.min(current.anchor, current.cursor), end = Math.max(current.anchor, current.cursor)
  const text = fallback ? current.text.slice(0, start) + fallback + current.text.slice(end) : edit.text
  const cursor = fallback ? start + fallback.length : edit.cursor
  const anchor = fallback ? cursor : edit.anchor ?? cursor
  if (text.length > field.maxLength || cursor < 0 || anchor < 0 || cursor > text.length || anchor > text.length) return false
  if (text !== current.text) {
    let from = 0, oldEnd = current.text.length, newEnd = text.length
    while (from < oldEnd && from < newEnd && current.text[from] === text[from]) from++
    while (oldEnd > from && newEnd > from && current.text[oldEnd - 1] === text[newEnd - 1]) { oldEnd--; newEnd-- }
    const replacement = text.slice(from, newEnd)
    field.setSelectionRange(from, oldEnd)
    // Chromium records edits to the focused native textarea in the browser's undo history.
    if (document.activeElement === field) document.execCommand(replacement ? 'insertText' : 'delete', false, replacement)
    if (field.value !== text) field.value = text
  }
  field.setSelectionRange(Math.min(anchor, cursor), Math.max(anchor, cursor), cursor < anchor ? 'backward' : 'forward')
  return true
}
