export const claudeVimModes = ['INSERT', 'NORMAL', 'VISUAL', 'VISUAL LINE'] as const

type ClaudeUiVimDisabled = { enabled: false }
type ClaudeUiVimEnabled = { enabled: true; mode: typeof claudeVimModes[number]; pending: boolean }
type ClaudeUiVimPrompt = { text: string; cursor: number; columns: number }
type ClaudeUiVimKey = { name: string; sequence: string; ctrl: boolean; shift: boolean; alt: boolean; super: boolean }

export type ClaudeUiVimState = ClaudeUiVimDisabled | ClaudeUiVimEnabled
export type ClaudeUiVimInput = ClaudeUiVimPrompt & (
  { operation: 'key'; key: ClaudeUiVimKey } | { operation: 'insert'; inserted: string }
)
export type ClaudeUiVimEdit = ClaudeUiVimEnabled & {
  consumed: boolean
  undo: boolean
  text: string
  cursor: number
  anchor?: number
}
export type ClaudeUiVimResult = ClaudeUiVimDisabled | ClaudeUiVimEdit
