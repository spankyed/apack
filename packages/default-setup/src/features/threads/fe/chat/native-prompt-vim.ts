import { ask } from '#generated/events.ts'
import type { ClaudeUiVimEdit, ClaudeUiVimInput, ClaudeUiVimState } from '#features/code/common/native-vim.ts'

type VimState = Extract<ClaudeUiVimState, { enabled: true }>
type Prompt = { text: string; cursor: number; columns: number }

const namedKeys: Record<string, string> = {
  ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down',
  Escape: 'escape', Enter: 'return', Backspace: 'backspace', Delete: 'delete',
  Home: 'home', End: 'end', PageUp: 'pageup', PageDown: 'pagedown', Tab: 'tab',
}

type VimAnswer = { state: ClaudeUiVimState; edit?: ClaudeUiVimEdit }

export type ClaudePromptVimOptions = {
  available(): boolean
  change(state?: VimState): void
} & (
  { target: { threadId: string; mountId: string; attachmentId: string } }
  | { request(input: ClaudeUiVimInput | undefined, signal: AbortSignal): Promise<VimAnswer>; release(): void }
)

export function bindClaudePromptVim(options: ClaudePromptVimOptions, read: () => {
  prompt: Prompt
  apply(edit: ClaudeUiVimEdit, fallback?: string): boolean
} | undefined, problem: (message: string | undefined) => void) {
  const lifetime = new AbortController()
  let state: VimState | undefined
  let queue = Promise.resolve(), pending = 0, pendingKeys = 0
  let retired = 0

  function show(next: ClaudeUiVimState) {
    state = next.enabled ? next : undefined
    options.change(state)
  }

  async function request(input?: ClaudeUiVimInput) {
    if ('request' in options) return options.request(input, lifetime.signal)
    const outcome = await ask('threads', { type: 'CLAUDE_VIM', ...options.target, input }, { signal: lifetime.signal })
    if (!outcome.ok) throw new Error(outcome.failure.message)
    return outcome.value
  }

  function enqueue(work: () => Promise<void>, operation?: ClaudeUiVimInput['operation']) {
    const revision = retired
    if (operation) pending++
    if (operation === 'key') pendingKeys++
    queue = queue.then(async () => {
      if (lifetime.signal.aborted || revision !== retired) return
      try { await work() }
      catch (error) {
        if (!lifetime.signal.aborted && revision === retired && operation) {
          show({ enabled: false })
          problem(error instanceof Error ? error.message : 'Claude Vim editor is unavailable')
        }
      }
    }).finally(() => {
      if (operation) pending--
      if (operation === 'key') pendingKeys--
    })
  }

  function refresh() {
    if ('request' in options && !options.available()) return
    enqueue(async () => {
      const revision = retired
      const result = await request()
      if (!lifetime.signal.aborted && revision === retired) show(result.state)
    })
  }

  refresh()
  return {
    refresh,
    key(event: KeyboardEvent): boolean {
      if (!options.available() || !state || event.defaultPrevented || event.isComposing || event.keyCode === 229
        || event.ctrlKey || event.metaKey || event.altKey) return false
      const name = namedKeys[event.key] ?? event.key
      if (!name || name.length > 32 || !(Object.hasOwn(namedKeys, event.key) || [...event.key].length === 1)) return false
      const ordinaryInsert = state.mode === 'INSERT' && pendingKeys === 0
      if (ordinaryInsert && name !== 'escape') return false
      if (name === 'escape' && state.mode === 'NORMAL' && !state.pending && pendingKeys === 0) return false
      // Preserve editor traversal and submission outside a Visual selection.
      if (name === 'tab' || name === 'return' && state.mode !== 'VISUAL' && state.mode !== 'VISUAL LINE') return false
      const printable = [...event.key].length === 1
      const key = { name, sequence: name === 'escape' ? '\x1b' : printable ? event.key : '',
        ctrl: false, shift: event.shiftKey, alt: false, super: false }
      const revision = retired
      event.preventDefault()
      event.stopImmediatePropagation()
      enqueue(async () => {
        const editor = read()
        if (!editor) return
        const wasInsert = state?.mode === 'INSERT'
        const reply = await request({ ...editor.prompt, operation: 'key', key })
        if (lifetime.signal.aborted || revision !== retired) return
        show(reply.state)
        if (!reply.edit) return
        // The native hook can enter Visual without preventing the event. Only
        // a key queued into Insert can fall through to ordinary text insertion.
        const fallback = wasInsert && reply.edit.mode === 'INSERT' && !reply.edit.consumed && printable
          ? key.sequence : undefined
        editor.apply(reply.edit, fallback)
      }, 'key')
      return true
    },
    insert(inserted: string) {
      if (state?.mode !== 'INSERT' || !inserted || inserted.length > 8192) return
      enqueue(async () => {
        const editor = read()
        if (editor) await request({ ...editor.prompt, operation: 'insert', inserted })
      }, 'insert')
    },
    settle() { return pending ? queue : undefined },
    dispose() {
      lifetime.abort()
      retired++
      if ('release' in options) options.release()
      options.change(undefined)
    },
  }
}
