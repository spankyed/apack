/**
 * CC: Update Worktree — persists the user's worktree toggle to thread context.
 */

import type { ActionMeta } from '@apackdev/sdk/build';
import type { EntityId, Services } from '#generated/services.ts';
import { claudeProfileOptions } from '../../../features/code/common/native-profile.ts';
import { persistClaudeState, getClaudeState } from './_helpers/thread-context.ts';

// Native journals record fully qualified paths, including drive and UNC paths.
const absoluteDirectory = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/;

export const meta: ActionMeta = {
  label: 'CC: Update Worktree',
  description: 'Persists the worktree toggle to thread context.',
  category: 'claude-code',
  input: {
    threadId: { type: 'string', description: 'Thread ID', required: true },
    useWorktree: { type: 'boolean', description: 'Whether to use a worktree', required: true },
  },
};

export async function action(
  params: Record<string, any>,
  services: Services,
) {
  const { threadId, useWorktree } = params as { threadId: EntityId; useWorktree: boolean };
  if (!threadId) return { success: false, reason: 'missing threadId' };

  const prior = getClaudeState(services, threadId);
  if ((prior?.useWorktree ?? false) === useWorktree) return { success: true };

  if (!prior?.sessionId) {
    persistClaudeState(services, threadId, { useWorktree });
    return { success: true };
  }

  const refuse = (reason: string) => {
    services.chat.sendBlockMessage({ threadId, text: reason, blocks: [] });
    return { success: false, reason };
  };

  if (!await services.cli.claudeCode.closeIdleConversation(threadId)) {
    return refuse('Pause the current Claude turn before changing Worktree mode.');
  }

  let cwd = prior.cwd;
  if (!useWorktree && prior.sessionWorktree) {
    // Claude records the original directory even when the thread predates this action.
    const rows = cwd ? await services.cli.claudeCode.viewSession(prior.sessionId, {
      cwd, ...claudeProfileOptions(prior),
    }).catch(() => undefined) : undefined;
    const entry = rows?.findLast(row => row.type === 'worktree-state' && row.sessionId === prior.sessionId);
    const state = entry?.worktreeSession as {
      sessionId?: unknown;
      worktreePath?: unknown;
      originalCwd?: unknown;
    } | undefined;
    if (!state || state.sessionId !== prior.sessionId || state.worktreePath !== cwd ||
        typeof state.originalCwd !== 'string' || !absoluteDirectory.test(state.originalCwd) || state.originalCwd === cwd) {
      return refuse('Claude could not verify the original project directory. Open that project in a new thread to edit it directly.');
    }
    cwd = state.originalCwd;
  }

  const current = getClaudeState(services, threadId);
  if (current?.sessionId !== prior.sessionId || current.cwd !== prior.cwd ||
      current.useWorktree !== prior.useWorktree || services.cli.claudeCode.isConversationBusy(threadId)) {
    return refuse('The Claude session changed while updating Worktree mode. Try again once it is idle.');
  }

  // A mode change starts a fresh provider session in the selected directory.
  persistClaudeState(services, threadId, {
    cwd, useWorktree, sessionId: undefined, nativeLaunch: undefined, sessionWorktree: undefined,
  });
  return { success: true };
}
