/**
 * What a power loss can take back from an install, an update, a removal or an enable choice once it has
 * returned: nothing. The filesystem the installer and the record see is the real one, wrapped so every change
 * it makes marks a path as not yet on disk — a file's bytes, a directory's entries — and every `fsync` of a
 * descriptor marks that path as on disk again. An operation is durable when, as it returns, no path under the
 * data dir is still marked: that is the state the packs system answers from.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Paths whose latest change has not been synced, which path each open descriptor is, and each moment a step
 * that must follow a synced state ran while something under the packs dir was still unsynced.
 */
const disk = vi.hoisted(() => ({
  recording: false, packsDir: '', unsynced: new Set<string>(), descriptors: new Map<number, string>(), outOfOrder: [] as string[],
  /** Unsynced directories whose only unsynced change is a rename made in them */
  renamedOnly: new Set<string>(),
}));

const recordingFs = vi.hoisted(() => async (importOriginal: () => Promise<typeof import('node:fs')>) => {
  const actual = await importOriginal();
  const path = await import('node:path');
  const { dirname, resolve, sep, join } = path;
  const at = (file: fs.PathLike) => resolve(String(file));
  const mark = (...files: string[]) => {
    if (!disk.recording) return;
    for (const file of files) { disk.unsynced.add(file); disk.renamedOnly.delete(file); }
  };
  const markRenamed = (...dirs: string[]) => {
    if (!disk.recording) return;
    for (const dir of dirs) if (!disk.unsynced.has(dir)) { disk.unsynced.add(dir); disk.renamedOnly.add(dir); }
  };
  const under = (root: string, file: string) => file === root || file.startsWith(root + sep);
  const forget = (root: string) => {
    for (const file of disk.unsynced) if (under(root, file)) { disk.unsynced.delete(file); disk.renamedOnly.delete(file); }
  };
  /**
   * The two moments recovery depends on: a pack's own directory moving, and a file in the packs dir (what
   * records the placement) being removed. Everything written before either must already be on disk, or a
   * power loss could keep the later step and lose an earlier one.
   */
  const requireSynced = (step: string, { renamesMayPend = false } = {}) => {
    if (!disk.recording || !disk.packsDir) return;
    const pending = [...disk.unsynced].filter(file => under(disk.packsDir, file) && !(renamesMayPend && disk.renamedOnly.has(file)));
    if (pending.length) disk.outOfOrder.push(`${step} while unsynced: ${pending.map(file => file.slice(disk.packsDir.length) || '.').sort().join(', ')}`);
  };
  const isPackDir = (file: string) => dirname(file) === disk.packsDir && !file.slice(dirname(file).length + 1).startsWith('.');
  const isPacksDirFile = (file: string) => dirname(file) === disk.packsDir && actual.existsSync(file) && actual.lstatSync(file).isFile();
  const markTree = (root: string): void => {
    mark(root);
    for (const entry of actual.readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory()) markTree(join(root, entry.name));
      else mark(join(root, entry.name));
    }
  };
  const wrapped = {
    ...actual,
    openSync: (file: fs.PathLike, flags: fs.OpenMode = 'r', mode?: fs.Mode) => {
      const existed = actual.existsSync(file);
      const fd = actual.openSync(file, flags, mode);
      disk.descriptors.set(fd, at(file));
      if (!existed) mark(at(file), dirname(at(file)));
      return fd;
    },
    writeSync: ((fd: number, ...rest: unknown[]) => {
      const file = disk.descriptors.get(fd);
      if (file) mark(file);
      return (actual.writeSync as (...args: unknown[]) => number)(fd, ...rest);
    }) as typeof fs.writeSync,
    fsyncSync: (fd: number) => {
      actual.fsyncSync(fd);
      const file = disk.descriptors.get(fd);
      if (file) { disk.unsynced.delete(file); disk.renamedOnly.delete(file); }
    },
    closeSync: (fd: number) => { disk.descriptors.delete(fd); actual.closeSync(fd); },
    writeFileSync: ((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      (actual.writeFileSync as (...args: unknown[]) => void)(file, ...rest);
      if (typeof file !== 'number') mark(at(file as fs.PathLike), dirname(at(file as fs.PathLike)));
    }) as typeof fs.writeFileSync,
    renameSync: (from: fs.PathLike, to: fs.PathLike) => {
      // The first rename of a placement may be followed by its second before either is synced; what may not be
      // pending is anything written
      if (isPackDir(at(from)) || isPackDir(at(to))) requireSynced(`renamed ${path.basename(String(from))} to ${path.basename(String(to))}`, { renamesMayPend: true });
      actual.renameSync(from, to);
      // A snapshot: the loop adds the moved paths to the set it reads
      for (const file of Array.from(disk.unsynced)) {
        if (!under(at(from), file)) continue;
        const moved = at(to) + file.slice(at(from).length);
        disk.unsynced.delete(file);
        disk.unsynced.add(moved);
        if (disk.renamedOnly.delete(file)) disk.renamedOnly.add(moved);
      }
      markRenamed(dirname(at(from)), dirname(at(to)));
    },
    mkdirSync: ((dir: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
      const first = actual.mkdirSync(dir, options);
      const created = options?.recursive ? first : at(dir);
      if (created) for (let d = at(dir); ; d = dirname(d)) { mark(d, dirname(d)); if (d === created || d === dirname(d)) break; }
      return first;
    }) as typeof fs.mkdirSync,
    mkdtempSync: ((prefix: string, options?: unknown) => {
      const dir = (actual.mkdtempSync as (...args: unknown[]) => string)(prefix, options);
      mark(at(dir), dirname(at(dir)));
      return dir;
    }) as typeof fs.mkdtempSync,
    rmSync: (target: fs.PathLike, options?: fs.RmOptions) => {
      if (isPacksDirFile(at(target))) requireSynced(`removed ${path.basename(String(target))}`);
      const existed = actual.existsSync(target);
      actual.rmSync(target, options);
      if (!existed) return;
      forget(at(target));
      mark(dirname(at(target)));
    },
    unlinkSync: (target: fs.PathLike) => {
      if (isPacksDirFile(at(target))) requireSynced(`removed ${path.basename(String(target))}`);
      actual.unlinkSync(target);
      forget(at(target));
      mark(dirname(at(target)));
    },
    cpSync: ((source: string, destination: string, options?: fs.CopySyncOptions) => {
      actual.cpSync(source, destination, options);
      markTree(at(destination));
      mark(dirname(at(destination)));
    }) as typeof fs.cpSync,
    copyFileSync: (source: fs.PathLike, destination: fs.PathLike, mode?: number) => {
      actual.copyFileSync(source, destination, mode);
      mark(at(destination), dirname(at(destination)));
    },
  };
  return { ...wrapped, default: wrapped };
});
vi.mock('node:fs', recordingFs);
vi.mock('fs', recordingFs);

await import('./runtime/test-host.ts');
const { writeInstalledPackFixture } = await import('./runtime/build-fixture.ts');
const { installPackFromLocal, uninstallPack } = await import('../../src/packs/installer.ts');
const { readInstalledPacks, setPackEnabled, recordInstalled } = await import('../../src/packs/installed.ts');
const { _appDirOf, resolveAppEnvironment } = await import('@apackdev/sdk/env');

let root: string;
const env = { APACK_ENV: process.env.APACK_ENV, APACK_USER_DATA_DIR: process.env.APACK_USER_DATA_DIR };
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'install-durability-')));
  process.env.APACK_ENV = 'test';
  process.env.APACK_USER_DATA_DIR = root;
  disk.unsynced.clear();
});
afterEach(() => {
  disk.recording = false;
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

const packsDir = () => resolveAppEnvironment().packsDir;
const installedPacksFile = () => resolveAppEnvironment().installedPacksFile;

function source(version: string): string {
  const dir = path.join(root, `source-${version}`);
  writeInstalledPackFixture(dir, { id: 'durable-pack', name: 'Durable', version });
  return dir;
}

/**
 * Run `operation` and answer which paths under the data dir it left changed and not yet on disk, failing the
 * test when it moved a pack directory or removed a file in the packs dir before what preceded it was synced.
 */
async function unsyncedAfter(operation: () => unknown): Promise<string[]> {
  disk.unsynced.clear();
  disk.renamedOnly.clear();
  disk.outOfOrder.length = 0;
  disk.packsDir = packsDir();
  disk.recording = true;
  try { await operation(); }
  finally { disk.recording = false; }
  expect(disk.outOfOrder).toEqual([]);
  const dataDir = _appDirOf(root);
  return [...disk.unsynced].filter(file => file === dataDir || file.startsWith(dataDir + path.sep)).map(file => path.relative(dataDir, file));
}

describe('what the packs system answers for is on disk first', () => {
  it('notices a change that was never synced, so a pass means the syncs were there', async () => {
    fs.mkdirSync(packsDir(), { recursive: true });
    const unsynced = await unsyncedAfter(() => {
      fs.writeFileSync(`${installedPacksFile()}.tmp`, '{"packs":[]}');
      fs.renameSync(`${installedPacksFile()}.tmp`, installedPacksFile());
    });
    expect(unsynced.sort()).toEqual(['', 'installed-packs.json'].sort());
  });

  it('a first install: the pack directory, its files and its record', async () => {
    const from = source('1.0.0');
    fs.mkdirSync(packsDir(), { recursive: true });
    expect(await unsyncedAfter(() => installPackFromLocal(from, packsDir(), { installedPacksFile: installedPacksFile() }))).toEqual([]);
    expect(readInstalledPacks(installedPacksFile())).toMatchObject([{ id: 'durable-pack', updatesWith: 'user' }]);
    expect(fs.readdirSync(packsDir())).toEqual(['durable-pack']);
  });

  it('an update over an installed build, which retires the old one', async () => {
    await installPackFromLocal(source('1.0.0'), packsDir(), { installedPacksFile: installedPacksFile() });
    const from = source('2.0.0');
    expect(await unsyncedAfter(() => installPackFromLocal(from, packsDir(), { installedPacksFile: installedPacksFile() }))).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(packsDir(), 'durable-pack', 'apack.json'), 'utf-8')).version).toBe('2.0.0');
    expect(fs.readdirSync(packsDir())).toEqual(['durable-pack']);
  });

  it('an update with no record to change', async () => {
    await installPackFromLocal(source('1.0.0'), packsDir());
    const from = source('2.0.0');
    expect(await unsyncedAfter(() => installPackFromLocal(from, packsDir()))).toEqual([]);
  });

  it('an uninstall, and the removal marker it records', async () => {
    await installPackFromLocal(source('1.0.0'), packsDir(), { installedPacksFile: installedPacksFile() });
    expect(await unsyncedAfter(() => uninstallPack('durable-pack', packsDir(), { installedPacksFile: installedPacksFile() }))).toEqual([]);
    expect(fs.readdirSync(packsDir())).toEqual([]);
    expect(readInstalledPacks(installedPacksFile())).toMatchObject([{ id: 'durable-pack', suppressAppInstall: true }]);
  });

  it('an enable choice, and the install source recorded after an install', async () => {
    await installPackFromLocal(source('1.0.0'), packsDir(), { installedPacksFile: installedPacksFile() });
    expect(await unsyncedAfter(() => expect(setPackEnabled('durable-pack', false)).toBe(true))).toEqual([]);
    expect(await unsyncedAfter(() => expect(recordInstalled('durable-pack', 'owner/repo')).toBe(true))).toEqual([]);
  });
});
