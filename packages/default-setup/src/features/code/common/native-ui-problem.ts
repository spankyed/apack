export const CLAUDE_NATIVE_UI_TIMEOUT = 'Native UI request timed out';
export const CLAUDE_QUESTION_IMAGE_REFUSAL = 'Claude Code could not prepare an attached image. Remove it or replace it, then submit again.';

/** Keep transport diagnostics intact while describing an unconfirmed native interaction to the user. */
export function describeClaudeUiProblem(problem: string | undefined, purpose: 'request' | 'decision' = 'request'): string | undefined {
  if (problem !== CLAUDE_NATIVE_UI_TIMEOUT) return problem;
  return purpose === 'decision'
    ? 'Claude has not confirmed your decision. Try again when it responds.'
    : 'Claude has not responded yet. You can retry or open the native interface.';
}
