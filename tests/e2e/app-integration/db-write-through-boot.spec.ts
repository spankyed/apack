// Offline row-writing tools hold `db-write.lock` by default so an app does not race them; passing
// `--allow-running-app` opts out. This keeps a real `apack db script --allow-running-app` writing
// across a restart of the real app: both have to come through it, and the app has to end up told.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { test, expect } from '@playwright/test';
import { launchApp, waitForAppReady, type LaunchedApp } from '@apackdev/testing';

const root = path.resolve(import.meta.dirname, '../../..');
const CLI = path.join(root, 'packages/apack-cli/bin/apack.mjs');

test('an app starts while a script writes rows, and both come through', async () => {
  const testInfo = test.info();
  // Each close is bounded by the app's work rather than this clock (`launchApp`'s, which is `closeApp`). None keeps
  // Chromium's profile: every launch after one reads what the backend stored
  test.setTimeout(0);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apack-write-through-boot-'));
  const stop = path.join(userDataDir, 'stop');
  const script = path.join(userDataDir, 'writes.mjs');
  let app: LaunchedApp | undefined;
  const launch = async () => {
    app = await launchApp({ userDataDir, logFile: testInfo.outputPath(`app-${Date.now()}.log`) });
    await waitForAppReady(app.page);
    return app.page;
  };
  try {
    // Once, so the data dir holds a schema a tool can be held to
    await launch();
    await app!.close({ keepProfile: false });
    app = undefined;

    // A note written with no app running gets its references when one next starts
    const env = { ...process.env, APACK_ENV: 'test' };
    const fields = "{ completed: false, displayOrder: 0, hideCompletedChildren: false, icon: '', lastSeen: 0, noteType: 'document' }";
    const { stdout: created } = await promisify(execFile)(process.execPath, [CLI, 'db', 'exec', `
      const target = create(EARS.Entity.Note, { ...${fields}, title: 'target', content: '' }).id();
      return create(EARS.Entity.Note, { ...${fields}, title: 'source', content: '[t](apack-ref://note/' + target + ')' }).id();`,
    '--data-dir', userDataDir, '-o', 'json'], { env });
    const source = JSON.parse(created.trim().split('\n').at(-1)!) as string;
    const references = `return findRelations({ source: ${JSON.stringify(source)}, kind: 'references' }).length`;
    const countReferences = async () => (await promisify(execFile)(process.execPath, [CLI, 'db', 'query', references, '--data-dir', userDataDir], { env })).stdout.trim().split('\n').at(-1);
    expect(await countReferences(), 'no pack code ran in the tool').toBe('0');
    await launch();
    expect(await countReferences()).toBe('1');
    await app!.close({ keepProfile: false });
    app = undefined;

    fs.writeFileSync(script, `import fs from 'node:fs';
      export default async ({ db, EARS, log }) => {
        let written = 0;
        while (!fs.existsSync(${JSON.stringify(stop)})) {
          db.ears.create(EARS.Entity.Note, {
            title: 'written through boot ' + written, completed: false, content: '', displayOrder: written,
            hideCompletedChildren: false, icon: '', lastSeen: 0, noteType: 'document',
          });
          written++;
          if (written === 1) log('writing');
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        return written;
      };`);
    const tool = spawn(process.execPath, [CLI, 'db', 'script', script, '--allow-running-app', '--data-dir', userDataDir],
      { env: { ...process.env, APACK_ENV: 'test' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    tool.stderr.on('data', (chunk) => { stderr += chunk; });
    const exited = new Promise<number | null>((resolve) => tool.once('close', resolve));
    // Writing before the app starts, so its boot runs entirely beside the tool
    await new Promise<void>((resolve, reject) => {
      tool.stdout.on('data', (chunk) => { stdout += chunk; if (stdout.includes('writing')) resolve(); });
      void exited.then(() => reject(new Error(`The script ended before writing: ${stderr}`)));
    });

    const page = await launch();
    fs.writeFileSync(stop, '');
    // 0 rather than 4: the app that started during the script was told of it
    expect(await exited, stderr).toBe(0);
    const written = Number(stdout.trim().split('\n').at(-1));
    expect(written, stderr).toBeGreaterThan(0);

    await expect(page.getByRole('heading', { name: 'Settings need attention' })).toHaveCount(0);
    const { stdout: counted } = await promisify(execFile)(process.execPath, [CLI, 'db', 'query',
      "return query(EARS.Entity.Note).pickAll(['title']).filter((note) => String(note.title).startsWith('written through boot')).length",
      '--data-dir', userDataDir], { env: { ...process.env, APACK_ENV: 'test' } });
    expect(Number(counted.trim().split('\n').at(-1)), 'every commit landed').toBe(written);
  } finally {
    fs.writeFileSync(stop, '');
    await app?.close({ keepProfile: false });
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});
