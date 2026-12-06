// What no file event reported is found by reading again, when something says a change is likely. A directory
// that is not a repository has no watch at all, so whatever these cases see was found by the reconcile.
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileWhileWorking } from '@apackdev/sdk/progress';
import { getTestSettings, resetTestData, startApp } from '@apackdev/testing/harness';
import { watcherOf } from '../../../../src/features/code/be/services/app-git-repository.ts';
import type { WatcherHandle } from '../../../../src/features/code/be/types.ts';
import { recordingBroker } from './_support/recording-broker.ts';

const dirs: string[] = [];
let app: Awaited<ReturnType<typeof startApp>> | undefined;
afterEach(async () => {
  await app?.stop();
  app = undefined;
  resetTestData();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** The code system over a directory that is in no repository */
async function codeOverPlainDirectory() {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'code-external-')));
  dirs.push(directory);
  const broker = recordingBroker();
  app = await startApp({ systems: ['code', 'host/settings'] });
  await app.connect();
  await app.send('host/settings', { type: 'UPDATE_SETTINGS', target: { kind: 'feature', featureRef: 'default-setup/code' }, path: ['defaultBaseDirectory'], value: directory }, { settingsAccess: { kind: 'host', service: getTestSettings() } });
  await app.settle();
  await expect.poll(() => (watcherOf(app!.system('code').read().data.gitWatcher as WatcherHandle | null) as { isActive(): boolean } | undefined)?.isActive()).toBe(true);
  return { directory, broker };
}
const announcements = () => app!.emitted('code').filter(event => event.type === 'commit.REPOSITORY_CHANGED').length;

describe('a change no file event reported', () => {
  it('is announced when the code system is asked to check', async () => {
    const { directory } = await codeOverPlainDirectory();
    await execFileWhileWorking('git', ['init', '--quiet', directory]);
    expect(announcements()).toBe(0);

    await app!.send('code', { type: 'CHECK_FOR_EXTERNAL_CHANGES' });
    // Waited for as the event it is: the check reads the directory through git, which a busy machine can make
    // take longer than a poll's second
    await app!.nextEmit('code', 'commit.REPOSITORY_CHANGED');
    expect(announcements()).toBe(1);
  });

  it('to a file open in an editor is announced under the path it was opened by', async () => {
    const { directory } = await codeOverPlainDirectory();
    const file = path.join(directory, 'notes.txt');
    fs.writeFileSync(file, 'one\n');
    expect(await app!.ask('code', { type: 'explorer.READ_FILE', path: file }, { client: 'c-main' })).toMatchObject({ ok: true });

    // Each round is a change of its own, so the round the watcher first looked at the file in does not matter
    await expect.poll(async () => {
      fs.appendFileSync(file, 'more\n');
      await app!.send('code', { type: 'CHECK_FOR_EXTERNAL_CHANGES' });
      return app!.emitted('code').filter(event => event.type === 'explorer.FILE_CHANGED_EXTERNALLY')
        .map(event => event.data).at(-1);
    }).toMatchObject({ path: file, changeType: 'change' });
  });

  it('is looked for when a terminal command finishes, and not at every prompt', async () => {
    const { directory, broker } = await codeOverPlainDirectory();
    await app!.send('code', { type: 'terminal.CREATE_TERMINAL', title: 'one' });
    await app!.nextEmit('code', 'terminal.CREATED');
    const session = broker.opened[0]!.id;
    await execFileWhileWorking('git', ['init', '--quiet', directory]);

    // A command starting, a directory changing, a title: none of them is a command having finished
    broker.happens(session, { kind: 'commandStarted', command: 'make' });
    broker.happens(session, { kind: 'title', title: 'make' });
    await app!.settle();
    expect(announcements()).toBe(0);

    // The shell says a command ended, which is the moment its files may have moved
    broker.reportsCommandFinished(session);
    await app!.nextEmit('code', 'commit.REPOSITORY_CHANGED');
  });
});
