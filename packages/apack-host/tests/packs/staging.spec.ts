import { writeInstalledPackFixture } from './runtime/build-fixture.ts';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prepareHostDataDirs, recoverStagingDirs } from '../../src/packs/staging.ts';
import { stagingDirName } from '../../src/replace-dir.ts';
import { readInstalledPackBuild } from '../../src/packs/discovery.ts';
import { readInstalledPacks, writeInstalledPacks, type PackRecord } from '../../src/packs/installed.ts';
import { installPackFromLocal } from '../../src/packs/installer.ts';
import { verifyPack } from '../../src/packs/assets.ts';
import { readHostCompatibility } from '../../src/packs/host-info.ts';
import { PACK_SNAPSHOT_FORMAT } from '@apackdev/pack-format';
import { execFileWhileWorking } from '@apackdev/sdk/progress';

const ID = 'demo-pack';
const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');

let root: string;
let packsDir: string;
let recordFile: string;
const env = { APACK_ENV: process.env.APACK_ENV, APACK_USER_DATA_DIR: process.env.APACK_USER_DATA_DIR };
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'staging-')));
  process.env.APACK_ENV = 'test';
  process.env.APACK_USER_DATA_DIR = root;
  packsDir = path.join(root, 'packs');
  recordFile = path.join(root, 'installed-packs.json');
  fs.mkdirSync(packsDir);
});
afterEach(() => {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.chmodSync(packsDir, 0o755);
  fs.rmSync(root, { recursive: true, force: true });
});

const exitedPid = async () => {
  const exited = execFileWhileWorking(process.execPath, ['-e', '']);
  await exited;
  return exited.child.pid!;
};
const mkdir = (name: string) => fs.mkdirSync(path.join(packsDir, name));
const remaining = () => fs.readdirSync(packsDir).sort();
const installedVersion = () => JSON.parse(fs.readFileSync(path.join(packsDir, ID, 'apack.json'), 'utf-8')).version as string;

function source(version: string): string {
  const dir = path.join(root, `source-${version}`);
  if (!fs.existsSync(dir)) writeInstalledPackFixture(dir, { id: ID, name: 'Demo', version });
  return dir;
}

function writePack(name: string): void {
  writeInstalledPackFixture(path.join(packsDir, name), { id: ID, name: 'Demo', version: '1.0.0' });
}

/** A journal as a placement writes it, for states a real one reaches only by being cut short */
function writeJournal(journal: { operation: 'place' | 'remove'; candidate?: string; previous?: string; retired?: string; writer: { pid: number; machine?: string } }): string {
  const file = path.join(packsDir, `.${ID}.placing.json`);
  fs.writeFileSync(file, JSON.stringify({
    id: ID, ...journal, writer: { machine: os.hostname(), since: new Date().toISOString(), ...journal.writer },
  }));
  return file;
}

/**
 * Where a placement is cut short, as a process that exits on the spot: before the `n`th rename in the packs
 * dir, before its journal is removed, or after that and before the build it replaced is deleted. Each step is
 * synced before the next, so exiting before one is a power loss after the one before it.
 */
type CrashPoint = `rename:${number}` | 'journal' | 'retired';

const CRASHING_PLACEMENT = `
  import fs from 'node:fs';
  import path from 'node:path';
  import { syncBuiltinESMExports } from 'node:module';
  const [operation, packsDir, recordFile, from, crash] = process.argv.slice(1);
  const { renameSync, rmSync } = fs;
  const inPacksDir = file => path.dirname(path.resolve(String(file))) === packsDir;
  let renames = 0, committed = false;
  fs.renameSync = (from, to) => {
    if ((inPacksDir(from) || inPacksDir(to)) && crash === 'rename:' + ++renames) process.exit(70);
    return renameSync(from, to);
  };
  fs.rmSync = (target, options) => {
    if (inPacksDir(target) && String(target).endsWith('.placing.json')) {
      if (crash === 'journal') process.exit(70);
      committed = true;
    } else if (committed && crash === 'retired' && path.basename(String(target)).includes('.retired-')) process.exit(70);
    return rmSync(target, options);
  };
  syncBuiltinESMExports();
  const { installPackFromLocal, uninstallPack } = await import('@apackdev/host/packs');
  if (operation === 'install') await installPackFromLocal(from, packsDir, { installedPacksFile: recordFile });
  else await uninstallPack('${ID}', packsDir, { installedPacksFile: recordFile });
`;

/** Run an install or an uninstall in a process that dies at `crash`, failing unless it died exactly there */
async function crashDuring(operation: 'install' | 'uninstall', crash: CrashPoint, from = ''): Promise<void> {
  let failure: { code?: unknown; stderr?: string } | undefined;
  try {
    await execFileWhileWorking(process.execPath, ['--conditions=@apackdev/source', '--import', 'tsx', '--input-type=module',
      '-e', CRASHING_PLACEMENT, operation, packsDir, recordFile, from, crash], {
      cwd: REPO_ROOT,
      env: { ...process.env, NODE_OPTIONS: undefined, APACK_ENV: 'test', APACK_USER_DATA_DIR: root },
    });
  } catch (error) {
    failure = error as { code?: unknown; stderr?: string };
  }
  expect(failure?.code, failure?.stderr ?? 'the placement ran to the end').toBe(70);
}

describe('an install, update or removal cut short is put back at boot', () => {
  const other: PackRecord = { id: 'other-pack', enabled: false };
  const installed = async (row: Partial<PackRecord> = {}) => {
    await installPackFromLocal(source('1.0.0'), packsDir, { installedPacksFile: recordFile });
    writeInstalledPacks([...readInstalledPacks(recordFile).map(record => ({ ...record, ...row })), other], recordFile);
    return readInstalledPacks(recordFile);
  };

  it.each(['rename:1', 'rename:2', 'rename:3', 'journal'] as const)('an update cut short at %s comes back as the build it replaced', async crash => {
    // A row the reinstall changes, so the row coming back is something this case can see
    const before = await installed({ enabled: false, suppressAppInstall: true });
    await crashDuring('install', crash, source('2.0.0'));
    if (fs.existsSync(path.join(packsDir, ID))) {
      expect(() => readInstalledPackBuild(path.join(packsDir, ID))).toThrow('in progress or was interrupted');
    }

    expect(recoverStagingDirs(packsDir)).toMatchObject({ restored: [ID], failed: [] });
    expect(remaining()).toEqual([ID]);
    expect(installedVersion()).toBe('1.0.0');
    expect(() => verifyPack(path.join(packsDir, ID))).not.toThrow();
    expect(readInstalledPacks(recordFile)).toEqual(expect.arrayContaining(before));
    expect(readInstalledPacks(recordFile)).toHaveLength(before.length);
  });

  it('an update whose journal was removed was answered for, and only its replaced build is swept', async () => {
    await installed();
    await crashDuring('install', 'retired', source('2.0.0'));

    const result = recoverStagingDirs(packsDir);
    expect(result).toMatchObject({ restored: [], failed: [] });
    expect(result.removed).toEqual([expect.stringMatching(new RegExp(`^\\.${ID}\\.retired-`))]);
    expect(remaining()).toEqual([ID]);
    expect(installedVersion()).toBe('2.0.0');
    expect(readInstalledPacks(recordFile)).toEqual(expect.arrayContaining([other, expect.objectContaining({ id: ID, updatesWith: 'user' })]));
  });

  it.each(['rename:1', 'journal'] as const)('a first install cut short at %s leaves no build and no row', async crash => {
    writeInstalledPacks([other], recordFile);
    await crashDuring('install', crash, source('1.0.0'));

    expect(recoverStagingDirs(packsDir)).toMatchObject({ restored: [ID], failed: [] });
    expect(remaining()).toEqual([]);
    expect(readInstalledPacks(recordFile)).toEqual([other]);
  });

  it.each(['rename:1', 'rename:2', 'journal'] as const)('an uninstall cut short at %s comes back installed, without its removal marker', async crash => {
    const before = await installed();
    await crashDuring('uninstall', crash);

    expect(recoverStagingDirs(packsDir)).toMatchObject({ restored: [ID], failed: [] });
    expect(remaining()).toEqual([ID]);
    expect(installedVersion()).toBe('1.0.0');
    expect(readInstalledPacks(recordFile)).toEqual(expect.arrayContaining(before));
    expect(readInstalledPacks(recordFile).find(row => row.id === ID)?.suppressAppInstall).toBeUndefined();
  });

  it('an uninstall whose journal was removed stays removed, and keeps its removal marker', async () => {
    await installed();
    await crashDuring('uninstall', 'retired');

    expect(recoverStagingDirs(packsDir)).toMatchObject({ restored: [], failed: [] });
    expect(remaining()).toEqual([]);
    expect(readInstalledPacks(recordFile)).toEqual(expect.arrayContaining([expect.objectContaining({ id: ID, suppressAppInstall: true })]));
  });

  it('refuses a second placement of a pack while a journal for it is on disk', async () => {
    writeJournal({ operation: 'place', writer: { pid: process.ppid } });
    await expect(installPackFromLocal(source('1.0.0'), packsDir, { installedPacksFile: recordFile }))
      .rejects.toThrow('in progress or was interrupted');
    expect(remaining()).toEqual([`.${ID}.placing.json`]);
  });
});

describe('recoverStagingDirs', () => {
  it("sweeps a gone process's candidates and retired builds and keeps a running process's", async () => {
    const exited = await exitedPid();
    const running = process.ppid;
    mkdir(ID);
    mkdir(`.${ID}.installing-${exited}-a1B2c3`);
    mkdir(`.${ID}.retired-${exited}-9f8e7d6c`);
    mkdir(`.base-pack.installing-${exited}`);
    mkdir(`.other-pack.installing-${running}-d4E5f6`);

    const result = recoverStagingDirs(packsDir);
    expect(result.removed.sort()).toEqual([
      `.base-pack.installing-${exited}`,
      `.${ID}.installing-${exited}-a1B2c3`,
      `.${ID}.retired-${exited}-9f8e7d6c`,
    ]);
    expect(result).toMatchObject({ restored: [], failed: [] });
    expect(remaining()).toEqual([`.other-pack.installing-${running}-d4E5f6`, ID].sort());
  });

  it("sweeps a leftover naming this process's pid unless the caller holds it: a pid is not ownership", () => {
    const held = `.${ID}.installing-${process.pid}-a1b2c3d4`;
    const leftover = `.${ID}.retired-${process.pid}-e5f6a7b8`;
    mkdir(held);
    mkdir(leftover);

    expect(recoverStagingDirs(packsDir, { held: new Set([held]) })).toMatchObject({ removed: [leftover], failed: [] });
    expect(remaining()).toEqual([held]);
  });

  it('reports and keeps a previous build no journal names, and the pack does not load while it is there', async () => {
    const previous = `.${ID}.previous-${await exitedPid()}-1a2b3c4d`;
    writePack(previous);
    writePack(ID);

    const result = recoverStagingDirs(packsDir);
    expect(result).toMatchObject({ restored: [], removed: [], failed: [{ name: previous }] });
    expect(remaining()).toEqual([previous, ID].sort());
    expect(() => readInstalledPackBuild(path.join(packsDir, ID))).toThrow('Interrupted replacement');
  });

  it("leaves the directories a running placement's journal names, even ones a gone pid made", async () => {
    const exited = await exitedPid();
    const candidate = `.${ID}.installing-${exited}-a1b2c3`, previous = `.${ID}.previous-${exited}-d4e5f6`;
    writePack(candidate);
    writePack(previous);
    const journal = writeJournal({ operation: 'place', candidate, previous, writer: { pid: process.ppid } });

    expect(recoverStagingDirs(packsDir)).toEqual({ restored: [], removed: [], failed: [] });
    expect(remaining()).toEqual([path.basename(journal), candidate, previous].sort());
  });

  it("leaves another machine's placement alone, whatever its pid is here", async () => {
    const candidate = `.${ID}.installing-${await exitedPid()}-a1b2c3`;
    writePack(candidate);
    writePack(ID);
    writeJournal({ operation: 'place', candidate, writer: { pid: await exitedPid(), machine: `${os.hostname()}-elsewhere` } });

    expect(recoverStagingDirs(packsDir)).toEqual({ restored: [], removed: [], failed: [] });
    expect(() => readInstalledPackBuild(path.join(packsDir, ID))).toThrow('in progress or was interrupted');
  });

  it('removes a journal cut short while it was written, which nothing had moved behind', () => {
    writePack(ID);
    fs.writeFileSync(path.join(packsDir, `.${ID}.placing.json`), '{"id":"demo-');

    expect(recoverStagingDirs(packsDir)).toMatchObject({ restored: [], removed: [`.${ID}.placing.json`], failed: [] });
    expect(remaining()).toEqual([ID]);
    expect(readInstalledPackBuild(path.join(packsDir, ID)).snapshot.manifest.id).toBe(ID);
  });

  it('keeps the journal and every directory it names when putting them back fails', async () => {
    const pid = await exitedPid();
    const previous = `.${ID}.previous-${pid}-1a2b3c4d`;
    writePack(previous);
    writePack(ID);
    writeJournal({ operation: 'place', previous, retired: `.${ID}.retired-${pid}-5e6f7a8b`, writer: { pid } });
    fs.chmodSync(packsDir, 0o555);

    const result = recoverStagingDirs(packsDir);
    expect(result).toMatchObject({ restored: [], removed: [], failed: [{ name: `.${ID}.placing.json` }] });
    fs.chmodSync(packsDir, 0o755);
    expect(remaining()).toEqual([`.${ID}.placing.json`, previous, ID].sort());

    expect(recoverStagingDirs(packsDir)).toMatchObject({ restored: [ID], failed: [] });
    expect(remaining()).toEqual([ID]);
  });

  it('leaves a directory whose name carries no process id', () => {
    mkdir('.other-pack.installing-Xy12Zw');

    expect(recoverStagingDirs(packsDir)).toMatchObject({ restored: [], removed: [], failed: [] });
    expect(remaining()).toEqual(['.other-pack.installing-Xy12Zw']);
  });

  it('treats a dir written before this boot as stale, whatever process holds its id now', () => {
    // A crashed install's dir whose PID a running process now has: only its age says the install is gone
    const reused = process.ppid;
    mkdir(`.${ID}.installing-${reused}-a1B2c3`);
    const beforeBoot = new Date(Date.now() - os.uptime() * 1000 - 60_000);
    fs.utimesSync(path.join(packsDir, `.${ID}.installing-${reused}-a1B2c3`), beforeBoot, beforeBoot);

    expect(recoverStagingDirs(packsDir)).toMatchObject({ removed: [`.${ID}.installing-${reused}-a1B2c3`], failed: [] });
    expect(remaining()).toEqual([]);
  });

  it('ignores a packs dir that does not exist yet', () => {
    expect(recoverStagingDirs(path.join(packsDir, 'missing'))).toEqual({ restored: [], removed: [], failed: [] });
  });

  it('names staging dirs uniquely per process and call, in the owned format', () => {
    const name = stagingDirName(ID, 'previous');
    expect(name).toMatch(new RegExp(`^\\.${ID}\\.previous-${process.pid}-[0-9a-f]{8}$`));
    expect(stagingDirName(ID, 'previous')).not.toBe(name);
  });
});

describe('a refused placement', () => {
  it('puts the build and the row back, and keeps the journal for the next boot when the row cannot be', async () => {
    const recordsDir = path.join(root, 'records');
    fs.mkdirSync(recordsDir);
    const installedPacksFile = path.join(recordsDir, 'installed-packs.json');
    await installPackFromLocal(source('1.0.0'), packsDir, { installedPacksFile });
    // A row the reinstall changes, so there is one to put back
    writeInstalledPacks(readInstalledPacks(installedPacksFile).map(row => ({ ...row, enabled: false, suppressAppInstall: true })), installedPacksFile);
    const before = readInstalledPacks(installedPacksFile);
    try {
      await expect(installPackFromLocal(source('2.0.0'), packsDir, { installedPacksFile, accept: () => {
        // Restoring the record now fails, as a full or read-only disk would make it
        fs.chmodSync(recordsDir, 0o555);
        throw new Error('acceptance refused');
      } })).rejects.toThrow('rollback failed');
    } finally { fs.chmodSync(recordsDir, 0o755); }
    expect(installedVersion()).toBe('1.0.0');
    expect(() => verifyPack(path.join(packsDir, ID))).not.toThrow();
    expect(remaining()).toEqual([`.${ID}.placing.json`, ID]);

    expect(recoverStagingDirs(packsDir)).toMatchObject({ restored: [ID], failed: [] });
    expect(readInstalledPacks(installedPacksFile)).toEqual(before);
    expect(remaining()).toEqual([ID]);
  });
});

describe('prepareHostDataDirs', () => {
  it('logs instead of failing when staging dirs or host.json cannot be written', async () => {
    const staging = `.${ID}.installing-${await exitedPid()}-a1B2c3`;
    mkdir(staging);
    fs.writeFileSync(path.join(packsDir, staging, 'file'), '');
    fs.chmodSync(packsDir, 0o555);
    const log = { info: vi.fn(), warn: vi.fn() };

    expect(() => prepareHostDataDirs({ userDataDir: path.join(packsDir, 'unwritable'), packsDir, version: '1.0.0' }, log)).not.toThrow();
    expect(log.warn.mock.calls.flat().join('\n')).toMatch(new RegExp(`Could not record the host version[\\s\\S]*Could not recover \\.${ID}\\.installing-`));
  });

  it('records the host version and the pack format it reads, atomically', () => {
    prepareHostDataDirs({ userDataDir: root, packsDir, version: '2.1.0' }, { info: vi.fn(), warn: vi.fn() });
    expect(readHostCompatibility(root)).toEqual({ version: '2.1.0', packFormat: PACK_SNAPSHOT_FORMAT });
    expect(fs.readdirSync(root).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
});
