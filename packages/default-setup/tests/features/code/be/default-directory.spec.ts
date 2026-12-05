// The code surface's `defaultBaseDirectory` is where the explorer opens. Changing it moves the explorer there at once;
// any other change to the code settings, `baseDirectory` included (which the explorer writes itself as the user
// browses), leaves the explorer where the user took it.
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileWhileWorking } from '@apackdev/sdk/progress';
import { getTestSettings, startApp } from '@apackdev/testing/harness';
import { repositoryOf, watcherOf } from '../../../../src/features/code/be/services/app-git-repository.ts';
import type { RepositoryHandle, WatcherHandle } from '../../../../src/features/code/be/types.ts';

const dirs: string[] = [];
const tempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-default-dir-'));
  dirs.push(dir);
  return dir;
};
let app: Awaited<ReturnType<typeof startApp>> | undefined;

afterEach(() => {
  app?.stop();
  app = undefined;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const setCodeSetting = (key: string, value: unknown) =>
  app!.send('host/settings', { type: 'UPDATE_SETTINGS', target: { kind: 'feature', featureRef: 'default-setup/code' }, path: [key], value }, { settingsAccess: { kind: 'host', service: getTestSettings() } });
const explorerDirectory = () => (app!.system('code').read().data as { baseDirectory: string | null }).baseDirectory;

describe("the code explorer's directory", () => {
  it('closes real Git watchers when the Code actor stops', async () => {
    const directory = tempDir();
    await execFileWhileWorking('git', ['init', '--quiet', directory]);
    app = await startApp({ systems: ['code', 'host/settings'] });
    await setCodeSetting('defaultBaseDirectory', directory);
    const watcherHandle = app.system('code').read().data.gitWatcher as WatcherHandle;
    const watcher = watcherOf(watcherHandle) as { isActive(): boolean } | undefined;
    expect(watcher).toBeDefined();
    await expect.poll(() => watcher!.isActive()).toBe(true);
    app.stop();
    await expect.poll(() => watcher!.isActive()).toBe(false);
    await expect.poll(() => watcherOf(watcherHandle)).toBeNull();
  });

  it('closes and unregisters repository handles on switch and on Code actor stop', async () => {
    const [dirA, dirB] = [tempDir(), tempDir()];
    await execFileWhileWorking('git', ['init', '--quiet', dirA]);
    await execFileWhileWorking('git', ['init', '--quiet', dirB]);
    app = await startApp({ systems: ['code', 'host/settings'] });
    await setCodeSetting('defaultBaseDirectory', dirA);
    await app.settle();

    const handleA = app.system('code').read().data.gitRepository as RepositoryHandle;
    expect(typeof handleA).toBe('string');
    expect(repositoryOf(handleA)).not.toBeNull();

    await app.send('code', { type: 'SET_BASE_DIRECTORY', path: dirB });
    await app.settle();

    const handleB = app.system('code').read().data.gitRepository as RepositoryHandle;
    expect(typeof handleB).toBe('string');
    expect(handleB).not.toBe(handleA);
    expect(repositoryOf(handleA)).toBeNull();
    expect(repositoryOf(handleB)).not.toBeNull();

    app.stop();
    await expect.poll(() => repositoryOf(handleB)).toBeNull();
  });

  it('retains the repository and watcher for repeated selection while remembering an explicit choice', async () => {
    app = await startApp({ systems: ['code', 'host/settings'] });
    await app.connect();
    const directory = tempDir();
    await setCodeSetting('defaultBaseDirectory', directory);
    await app.settle();
    const before = app.system('code').read().data;
    // Choosing the folder that is already open moves nothing, so no window is told the directory changed
    const refreshes = () => app!.emitted('code').filter(event => event.type === 'BASE_DIRECTORY_CHANGED').length;
    const originalRefreshes = refreshes();
    const revision = getTestSettings().getSnapshot().revision;
    expect(getTestSettings().getOverrides().features?.['default-setup/code']).not.toHaveProperty('baseDirectory');

    for (let i = 0; i < 3; i++) {
      await app.send('code', { type: 'SET_BASE_DIRECTORY', path: directory, fromUserNavigation: false });
    }
    await app.settle();
    expect(getTestSettings().getSnapshot().revision).toBe(revision);

    await app.send('code', { type: 'SET_BASE_DIRECTORY', path: directory });
    await app.settle();
    expect(getTestSettings().getOverrides().features?.['default-setup/code']).toHaveProperty('baseDirectory', directory);
    const after = app.system('code').read().data;
    expect(after.gitRepository).toBe(before.gitRepository);
    expect(after.gitWatcher).toBe(before.gitWatcher);
    expect(refreshes()).toBe(originalRefreshes);
  });

  it('moves when defaultBaseDirectory changes', async () => {
    app = await startApp({ systems: ['code', 'host/settings'] });
    await app.connect();
    const defaultDir = tempDir();

    await setCodeSetting('defaultBaseDirectory', defaultDir);
    await app.settle();

    expect(explorerDirectory()).toBe(defaultDir);
  });

  it('stays where the user browsed when baseDirectory or another setting changes', async () => {
    app = await startApp({ systems: ['code', 'host/settings'] });
    await app.connect();
    const [defaultDir, browsed, elsewhere] = [tempDir(), tempDir(), tempDir()];
    await setCodeSetting('defaultBaseDirectory', defaultDir);
    await app.settle();

    // Browsing writes baseDirectory, so the code system hears its settings changed, with the same default
    await app.send('code', { type: 'SET_BASE_DIRECTORY', path: browsed });
    await app.settle();
    expect(explorerDirectory()).toBe(browsed);

    await setCodeSetting('baseDirectory', elsewhere);
    await setCodeSetting('autoFetchRemote', true);
    await app.settle();

    expect(explorerDirectory()).toBe(browsed);
  });
});
