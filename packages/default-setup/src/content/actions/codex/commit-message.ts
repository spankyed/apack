/**
 * CDX: Commit Message — generates a commit message from a git diff using Codex CLI.
 *
 * Triggered by the `commit.generate` brain event when the user's default
 * mode is set to Codex. Mirrors CC: Commit Message but uses `codex exec`.
 */

import type { ActionMeta } from '@apackdev/sdk/build';
import type { Services } from '#generated/services.ts';
import { formatProviderError } from '../_helpers/format-provider-error.ts';

export const meta: ActionMeta = {
  label: 'CDX: Commit Message',
  description: 'Generate a git commit message from a diff using Codex CLI',
  category: 'codex',
  input: {
    client: { type: 'string', description: 'The connection of the window that asked, which the result answers alone' },
    diff: { type: 'string', description: 'Git diff to generate a commit message from', required: true },
    branch: { type: 'string', description: 'Current branch name', required: false },
    repoName: { type: 'string', description: 'Repository name', required: false },
  },
};

/**
 * Clean up model output into a usable commit message.
 */
function postprocess(raw: string): string {
  let msg = raw.trim();

  // Strip markdown code fences
  msg = msg.replace(/^```(?:\w+)?\n?/, '').replace(/\n?```$/, '').trim();

  // Strip preamble like "Here is a commit message:" or "Sure, here's..."
  msg = msg.replace(/^(?:here(?:'s| is) (?:a |the )?(?:commit )?message[:\s]*)/i, '').trim();
  msg = msg.replace(/^(?:sure[,!.]?\s*)/i, '').trim();

  // Strip surrounding quotes
  if ((msg.startsWith('"') && msg.endsWith('"')) || (msg.startsWith("'") && msg.endsWith("'"))) {
    msg = msg.slice(1, -1).trim();
  }

  return msg;
}

export async function action(
  params: Record<string, any>,
  services: Services,
) {
  const { diff, branch, repoName, client } = params;
  // The window that asked: a flow run has no return address, so the ask carried its connection. With none, no
  // window asked, and there is nobody to tell what this would make
  if (!client) return { success: false, error: 'No window asked' };

  if (!diff?.trim()) {
    services.emitter.sendToWindow(client, 'default-setup/code', {
      type: 'commit.MESSAGE_GENERATION',
      status: 'failed',
      data: { message: 'No diff provided' },
    });
    return { success: false, error: 'Empty diff' };
  }

  services.emitter.sendToWindow(client, 'default-setup/code', { type: 'commit.MESSAGE_GENERATION', status: 'generating' });

  try {
    const fullPrompt = services.prompt.usePrompt('Commit Message', {
      diff,
      branch: branch || '',
      repoName: repoName || '',
    });

    if (!fullPrompt) {
      services.emitter.sendToWindow(client, 'default-setup/code', {
        type: 'commit.MESSAGE_GENERATION',
        status: 'failed',
        data: { message: 'Commit Message prompt template not found. Import the pack content.' },
      });
      return { success: false, error: 'Prompt not found' };
    }

    // Codex CLI has no --system-prompt flag, so embed instructions in the prompt
    const prompt = `Output ONLY the commit message. No preamble, no markdown, no backticks, no quotes.\n\n${fullPrompt}`;

    const result = await services.cli.codex.exec(
      ['exec', prompt, '--sandbox', 'read-only', '--ask-for-approval', 'never', '--skip-git-repo-check', '--ephemeral'],
      { timeoutMs: 60_000, cwd: '/tmp' },
    );

    const message = postprocess(result.stdout);

    if (!message) {
      services.emitter.sendToWindow(client, 'default-setup/code', {
        type: 'commit.MESSAGE_GENERATION',
        status: 'failed',
        data: { message: 'Codex returned an empty response.' },
      });
      return { success: false, error: 'Empty response' };
    }

    services.emitter.sendToWindow(client, 'default-setup/code', {
      type: 'commit.MESSAGE_GENERATION',
      status: 'generated',
      data: { message },
    });

    return { success: true };
  } catch (error: any) {
    const errorMessage = formatProviderError(error, 'Codex');
    services.emitter.sendToWindow(client, 'default-setup/code', {
      type: 'commit.MESSAGE_GENERATION',
      status: 'failed',
      data: { message: errorMessage },
    });
    return { success: false, error: errorMessage };
  }
}
