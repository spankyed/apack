import { bindClaudePromptVim } from '#features/threads/fe/chat/native-prompt-vim.ts'
import type { ClaudeUiVimEdit } from '#features/code/common/native-vim.ts'

const { ask } = vi.hoisted(() => ({ ask: vi.fn() }))
vi.mock('#generated/events.ts', () => ({ ask }))

const prompt = { text: 'open (nested) tail', cursor: 5, columns: 80 }
const target = { threadId: 'thread', mountId: 'mount', attachmentId: 'attachment' }
const key = (name: string) => new KeyboardEvent('keydown', { key: name, cancelable: true })

function report(mode: ClaudeUiVimEdit['mode'], extra: Partial<ClaudeUiVimEdit> = {}) {
  const state = { enabled: true as const, mode, pending: false }
  const edit = { ...state, text: prompt.text, cursor: prompt.cursor, consumed: false, undo: false, ...extra }
  return { ok: true, value: { state, edit } }
}

beforeEach(() => ask.mockReset())

it('keeps an unconsumed Visual transition out of the draft but preserves queued Insert typing', async () => {
  ask.mockResolvedValueOnce(report('NORMAL'))
  const apply = vi.fn(() => true)
  const change = vi.fn()
  const vim = bindClaudePromptVim({ target, available: () => true, change }, () => ({ prompt, apply }), vi.fn())
  try {
    await vi.waitFor(() => expect(change).toHaveBeenCalledWith(report('NORMAL').value.state))
    const visual = report('VISUAL', { anchor: 5 })
    ask.mockResolvedValueOnce(visual)
    expect(vim.key(key('v'))).toBe(true)
    await vim.settle()
    expect(apply).toHaveBeenLastCalledWith(visual.value.edit, undefined)

    ask.mockResolvedValueOnce(report('NORMAL', { consumed: true }))
    expect(vim.key(key('Escape'))).toBe(true)
    await vim.settle()

    const insert = report('INSERT')
    ask.mockResolvedValueOnce(insert).mockResolvedValueOnce(insert)
    expect(vim.key(key('i'))).toBe(true)
    expect(vim.key(key('z'))).toBe(true)
    await vim.settle()
    expect(apply).toHaveBeenNthCalledWith(3, insert.value.edit, undefined)
    expect(apply).toHaveBeenLastCalledWith(insert.value.edit, 'z')
  } finally {
    vim.dispose()
  }
})
