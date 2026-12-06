import { CLAUDE_UI_TEXT_MAX_LENGTH } from '../../../common/native-prompt-limits.ts'
export { CLAUDE_UI_TEXT_LIMIT_MESSAGE, CLAUDE_UI_TEXT_MAX_LENGTH } from '../../../common/native-prompt-limits.ts'

export const CLAUDE_UI_CONTROL_RESPONSE_MAX_BYTES = 2 * 1048576

// JSON.stringify can escape each unit as six ASCII bytes (controls or lone surrogates).
// Leave bounded room for session/client identity and the surrounding protocol envelope.
export const CLAUDE_UI_TEXT_MESSAGE_MAX_BYTES = 6 * CLAUDE_UI_TEXT_MAX_LENGTH + 65_536

/** Forward composer RPCs that carry native-limit text in requests and replies. */
export const CLAUDE_UI_PROMPT_RPC_SUBTYPES = [
  'ui_prompt_edit', 'ui_prompt_autocomplete', 'apack_ui_parent_command', 'apack_ui_vim',
  'apack_ui_agent_dispatch', 'apack_prepare_prompt', 'apack_terminal_draft', 'apack_prompt_outcome',
  'apack_prepare_background_media',
] as const
