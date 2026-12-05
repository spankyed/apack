import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppGitRepository } from '#features/code/be/services/app-git-repository.ts';
import * as githubFeature from '#features/code/be/features/github.ts';
import { featureSettings } from '#generated/settings.ts';
import { cliService } from '#features/code/be/services/cli.ts';

describe('cliService repository lifecycle', () => {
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
      return `main-${this.getWorkingDir()}`;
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

    expect(opened.map((repo) => repo.getWorkingDir())).toEqual(['/repo-a', '/repo-b']);
    expect(closed).toEqual(opened);
  });

  it('closes the AppGitRepository even when the git operation throws', async () => {
    baseDirectory = '/repo-fail';
    await expect(cliService.git.commit('boom')).rejects.toThrow('commit failed');

    expect(opened.map((repo) => repo.getWorkingDir())).toEqual(['/repo-fail']);
    expect(closed).toEqual(opened);
  });

  it('closes the AppGitRepository opened by cliService.github methods before returning', async () => {
    let closedBeforeHttp = false;
    const api = {
      findPRForBranch: vi.fn(async () => {
        closedBeforeHttp = closed.length === opened.length && closed.length > 0;
        return null;
      }),
      getPRDetails: vi.fn(async () => ({ number: 1, comments: [] }) as never),
      getReviewThreads: vi.fn(async () => []),
    };
    vi.spyOn(githubFeature, 'gitHubApiFor').mockImplementation(async (repo) => {
      if (!opened.includes(repo)) opened.push(repo);
      return api as never;
    });

    await cliService.github.findPRForBranch();
    expect(closedBeforeHttp).toBe(true);
    await cliService.github.getPRDetails(1);
    await cliService.github.getReviewThreads(1);

    expect(opened.map((repo) => repo.getWorkingDir())).toEqual(['/repo-a', '/repo-a', '/repo-a']);
    expect(closed).toEqual(opened);
  });
});
