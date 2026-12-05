import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppGitRepository } from '#features/code/be/services/app-git-repository.ts';
import { featureSettings } from '#generated/settings.ts';
import { cliService } from '#features/code/be/services/cli.ts';

describe('cliService.git repository lifecycle', () => {
  let baseDirectory: string | null = '/repo-a';
  const opened: AppGitRepository[] = [];
  const closed: AppGitRepository[] = [];

  beforeEach(() => {
    baseDirectory = '/repo-a';
    opened.length = 0;
    closed.length = 0;

    const realForFeature = featureSettings.forFeature.bind(featureSettings);
    vi.spyOn(featureSettings, 'forFeature').mockImplementation(((feature: string) => {
      if (feature === 'code') {
        return {
          ...realForFeature('code'),
          get: () => ({
            ...realForFeature('code').get(),
            baseDirectory,
            defaultBaseDirectory: null,
          }),
        };
      }
      return realForFeature(feature as never);
    }) as typeof featureSettings.forFeature);

    vi.spyOn(AppGitRepository.prototype, 'readCurrentBranch').mockImplementation(async function (this: AppGitRepository) {
      opened.push(this);
      return `main-${this.workingDirectory}`;
    });
    vi.spyOn(AppGitRepository.prototype, 'commit').mockImplementation(async function (this: AppGitRepository) {
      opened.push(this);
      throw new Error('commit failed');
    });
    vi.spyOn(AppGitRepository.prototype, 'close').mockImplementation(async function (this: AppGitRepository) {
      closed.push(this);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('closes every opened AppGitRepository after each call, including across directory changes', async () => {
    expect(await cliService.git.readCurrentBranch()).toBe('main-/repo-a');
    baseDirectory = '/repo-b';
    expect(await cliService.git.readCurrentBranch()).toBe('main-/repo-b');

    expect(opened.map((repo) => repo.workingDirectory)).toEqual(['/repo-a', '/repo-b']);
    expect(closed).toEqual(opened);
  });

  it('closes the AppGitRepository even when the git operation throws', async () => {
    baseDirectory = '/repo-fail';
    await expect(cliService.git.commit('boom')).rejects.toThrow('commit failed');

    expect(opened.map((repo) => repo.workingDirectory)).toEqual(['/repo-fail']);
    expect(closed).toEqual(opened);
  });
});
