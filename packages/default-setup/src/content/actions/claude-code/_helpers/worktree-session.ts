// Journals may contain fully qualified POSIX, Windows drive, or UNC paths.
const absoluteDirectory = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/;

export function readClaudeWorktreeOrigin(
  transcript: readonly Record<string, unknown>[], sessionId: string, cwd: string | undefined,
): string | undefined {
  if (!cwd || !absoluteDirectory.test(cwd)) return undefined;
  const record = transcript.findLast(row => row.type === 'worktree-state' && row.sessionId === sessionId);
  const state = record?.worktreeSession;
  if (!state || typeof state !== 'object' || Array.isArray(state)) return undefined;
  const { sessionId: owner, worktreePath, originalCwd } = state as Record<string, unknown>;
  if (owner !== sessionId || worktreePath !== cwd || typeof originalCwd !== 'string' ||
      !absoluteDirectory.test(originalCwd) || originalCwd === cwd) return undefined;
  return originalCwd;
}
