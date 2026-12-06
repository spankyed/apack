export type ClaudeAutoCompactWindow = 'auto' | number

/** Canonical launch value. Claude still resolves model limits and setting precedence. */
export function parseClaudeAutoCompactWindow(value: unknown): ClaudeAutoCompactWindow {
  let tokens = value
  if (typeof value === 'string') {
    const input = value.trim().toLowerCase()
    if (input === 'auto') return input
    const match = /^(\d+(?:\.\d+)?)([km]?)$/.exec(input)
    if (match) {
      const amount = Number(match[1])
      const unit = match[2]
      tokens = amount * (unit === 'm' ? 1_000_000 : unit === 'k' || (amount >= 100 && amount <= 1_000) ? 1_000 : 1)
      if (typeof tokens === 'number' && tokens >= 100_000 && tokens <= 1_000_000) return Math.round(tokens)
    }
  }
  if (typeof tokens === 'number' && Number.isInteger(tokens) && tokens >= 100_000 && tokens <= 1_000_000) return tokens
  throw new Error('autoCompactWindow must be auto or between 100,000 and 1,000,000 tokens')
}
