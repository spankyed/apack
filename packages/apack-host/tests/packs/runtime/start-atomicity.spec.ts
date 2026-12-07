/**
 * A pack's start — its `onInit`, its pack-line migrations and its content apply — is one unit of data: when
 * it fails, the step the packs system commits it in keeps none of what it wrote. The failure is the apply
 * throwing after it really applied, so every one of the three has written by the time it does.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { _declarationRevision, PACK_SNAPSHOT_FORMAT } from '@apackdev/pack-format';
import { boundEars } from '@apackdev/sdk/ears';
import { _appDirOf } from '@apackdev/sdk/env';
import { resetTestData } from '@apackdev/sdk/testing';
import { eventContractsFixture, sealBuild } from './build-fixture.ts';
import { registry } from './test-host.ts';

const failing = vi.hoisted(() => ({ apply: false }));
vi.mock('../../../src/packs/runtime/apply.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/packs/runtime/apply.ts')>();
  return {
    ...actual,
    applyPacks: (...args: Parameters<typeof actual.applyPacks>) => {
      const applied = actual.applyPacks(...args);
      if (failing.apply) throw new Error('apply failed after writing');
      return applied;
    },
  };
});

const { appState, appliedContent } = await import('../../../src/app-state/index.ts');
const { installPackFromLocal } = await import('../../../src/packs/installer.ts');
const { acceptInstalledPack, activatePack, runPackCommit } = await import('../../../src/packs/runtime/lifecycle.ts');

const PACK_ID = 'atomic-pack';
const INIT_MARK = 'written-by-onInit';

let tmpDir: string;
const env = { APACK_ENV: process.env.APACK_ENV, APACK_USER_DATA_DIR: process.env.APACK_USER_DATA_DIR };
const bus = { send: vi.fn() };

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'start-atomicity-'));
  process.env.APACK_ENV = 'test';
  process.env.APACK_USER_DATA_DIR = tmpDir;
  resetTestData();
  failing.apply = false;
  bus.send.mockReset();
  bus.send.mockImplementation(event => { if (typeof event.afterStop === 'function') event.afterStop(); });
  // What the pack's onInit writes: a row of the app's, since the fixture declares no entities of its own
  Object.assign(globalThis, { atomicPackInit: () => appState.update({ lastActiveSurface: INIT_MARK }) });
});

afterEach(() => {
  if (registry.getPackRegistration(PACK_ID)) registry.unregisterPack(PACK_ID);
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const packsDir = () => path.join(_appDirOf(tmpDir), 'packs');

/** A built pack whose onInit, 1.0.0 migration and one content source each write when it starts */
function writeSource(): string {
  const source = path.join(tmpDir, 'source');
  const manifest = {
    id: PACK_ID, name: 'Atomic Pack', version: '1.0.0',
    lifecycle: { onInit: 'hooks.ts#onInit' },
    content: { sources: { memos: { applier: 'memos.ts' } } },
    migrations: { pack: { '1.0.0': { description: 'memos', up: 'migration.ts#up' } } },
  };
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, 'apack.json'), JSON.stringify(manifest));
  const write = (rel: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(source, 'dist', rel)), { recursive: true });
    fs.writeFileSync(path.join(source, 'dist', rel), content);
  };
  const declarationRevision = _declarationRevision(manifest as never);
  write('runtime/index.cjs', `module.exports = { registration: { id: '${PACK_ID}', features: {}, declarationRevision: '${declarationRevision}', `
    + 'lifecycle: { onInit() { globalThis.atomicPackInit(); } }, '
    + "appliers: [{ key: 'memos', apply: () => ({ created: 1, updated: 0, skipped: 0 }) }], "
    + "migrations: { pack: [{ target: '1.0.0', description: 'memos', up: () => {} }] } } };");
  write('runtime/content/memos.content.json', '[]');
  write('runtime/content/content.json', JSON.stringify({ version: 1, packId: PACK_ID, entries: [] }));
  write('types/snapshot.json', JSON.stringify({
    declarationRevision, format: PACK_SNAPSHOT_FORMAT, manifest, eventContracts: eventContractsFixture(manifest as never),
    types: { entities: {}, relKinds: {}, roles: {} }, entityDestinations: {}, facades: {},
  }));
  sealBuild(source);
  return source;
}

/** What a start writes, each in a place of its own: onInit's row, the migrations' version, the apply's revision */
const written = () => ({
  init: appState.get().lastActiveSurface === INIT_MARK,
  migrated: appState.get().packVersions?.[PACK_ID],
  // No revision reads as an empty one
  applied: appliedContent.get(PACK_ID).revision || undefined,
});

/** Accept an install as the packs system does, then start it in a step's unit as `COMMIT_INSTALL` does */
async function installAndStart(): Promise<boolean> {
  let start!: () => boolean;
  await installPackFromLocal(writeSource(), packsDir(), { accept: candidate => {
    start = acceptInstalledPack(registry, candidate.id, bus);
  } });
  return boundEars().transact(() => runPackCommit(bus, () => start()));
}

describe("a pack's start is one unit", () => {
  it('writes all three when it succeeds, which is what the failing cases undo', async () => {
    expect(await installAndStart()).toBe(true);
    expect(written()).toEqual({ init: true, migrated: '1.0.0', applied: expect.any(String) });
  });

  it('an install whose start fails leaves none of its rows, and says why it is not running', async () => {
    failing.apply = true;
    expect(await installAndStart()).toBe(false);
    expect(written()).toEqual({ init: false, migrated: undefined, applied: undefined });
    expect(registry.getPackRegistration(PACK_ID)).toBeNull();
    expect(registry.loadProblem(PACK_ID)).toContain('apply failed after writing');
  });

  it('an enable whose start fails leaves none of its rows either', async () => {
    await installPackFromLocal(writeSource(), packsDir());
    failing.apply = true;
    expect(boundEars().transact(() => runPackCommit(bus, b => activatePack(registry, PACK_ID, b)))).toBe(false);
    expect(written()).toEqual({ init: false, migrated: undefined, applied: undefined });
  });
});
