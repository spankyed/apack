/** Original remote text APIs measure the draft in UTF-16 units. */
export const CLAUDE_UI_TEXT_MAX_LENGTH = 1_000_000
export const CLAUDE_UI_TEXT_LIMIT_MESSAGE = 'Shorten the Claude draft to 1,000,000 UTF-16 units and try again.'

/** Agent registry input is bounded independently from the main composer. */
export const CLAUDE_BACKGROUND_AGENT_TEXT_MAX_LENGTH = 16_384
