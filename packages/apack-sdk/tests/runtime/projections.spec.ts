// Projections run in the unit of a write that changes what they derive from, and catch up on anything else from what
// the database says changed since each last read: what's derived commits with what caused it, a failure undoes both, a
// write to anything else doesn't run them, and nothing but a first run, a new version or an unknowable answer derives
// everything again, a chunk per unit like any backlog.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { EARS, EarsEngine } from '@elmdb/ears';
import { _openTestDatabase, catchUpTestProjections, resetTestData, startTestRuntime, testPacks } from '../../src/testing/index.ts';
import { _installProjections } from '../../src/runtime/projections.ts';
import { boundEars, untypedCreate, untypedQuery, untypedWrite } from '../../src/ears/index.ts';
import { onLog } from '../../src/logger/logger.ts';
import { SDK_ROW_RULES } from '../../src/types/sdk-entities.ts';

// A projection derives from a type kept in change order, which the type's owner declares: here, over the SDK's own
startTestRuntime({ rowRules: { Collection: { ...SDK_ROW_RULES.Collection, changeOrder: true } } });

const applied: string[][] = [];
let resets = 0;
let failing = false;
const projection: { from: string[]; version?: number; apply(ids: readonly string[]): void; reset(): void } = {
  from: ['Collection'],
  apply(ids) {
    if (failing) throw new Error('the projection failed');
    applied.push([...ids]);
  },
  reset() {
    if (failing) throw new Error('the projection failed');
    resets++;
  },
};

beforeEach(async () => {
  resetTestData();
  applied.length = 0;
  resets = 0;
  failing = false;
  delete projection.version;
  testPacks.projections.push({ name: 'test/feature/derived', projection });
  // Its first run, out of the way of what each case asks
  untypedCreate('Collection', { name: 'first' });
  await catchUpTestProjections();
  applied.length = 0;
  resets = 0;
});
afterEach(async () => {
  failing = false;
  await catchUpTestProjections();
  testPacks.projections.length = 0;
});

const engine = () => boundEars() as EarsEngine;
const aCollection = () => untypedCreate('Collection', { name: 'c' }).id() as EARS.EntityId;
const everyApplied = () => applied.flat();

it('derives everything on its first run, and only what changed after', async () => {
  const fresh: string[] = [];
  testPacks.projections.push({ name: 'test/feature/fresh', projection: { ...projection, apply: (ids) => { fresh.push(...ids); }, reset: () => { resets += 10; } } });
  const second = aCollection();
  expect(resets, 'a write applies its own, and leaves a first run to a catch-up').toBe(0);
  await catchUpTestProjections();
  expect(resets).toBe(10);
  expect(new Set(fresh), 'every one, the first included').toEqual(new Set(untypedQuery('Collection').ids()));
  applied.length = 0;
  untypedWrite(second).set('name', 'renamed');
  expect(applied).toEqual([[second]]);
});

it('derives everything again a chunk per unit, and a write meanwhile applies its own and is met again', async () => {
  engine().admin.transactWithoutHook(() => {
    for (let i = 0; i < 1200; i++) untypedCreate('Collection', { name: `held ${i}` });
  });
  await catchUpTestProjections();
  projection.version = 2;
  applied.length = 0;
  const passing = catchUpTestProjections();
  const mine = aCollection();
  await passing;
  await catchUpTestProjections();
  expect(resets).toBe(1);
  expect(applied.every((chunk) => chunk.length <= 500), 'no unit applies more than a chunk').toBe(true);
  expect(new Set(everyApplied()), 'every one, and the write made during it').toEqual(new Set(untypedQuery('Collection').ids()));
  expect(everyApplied().filter((id) => id === mine).length, 'by the write, and again by the pass').toBeGreaterThanOrEqual(2);
});

it('applies, once through a pass, what changed during it: a destroy of one it had already derived included', async () => {
  engine().admin.transactWithoutHook(() => {
    for (let i = 0; i < 1200; i++) untypedCreate('Collection', { name: `held ${i}` });
  });
  await catchUpTestProjections();
  const [earliest] = [...untypedQuery('Collection').ids()] as EARS.EntityId[];
  projection.version = 2;
  applied.length = 0;
  const passing = catchUpTestProjections();
  // The pass's first unit resets, and its next applies the earliest chunk, before this runs
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(everyApplied(), 'already derived by the pass').toContain(earliest);
  const before = applied.length;
  engine().admin.transactWithoutHook(() => { untypedWrite(earliest).destroy(); });
  await passing;
  await catchUpTestProjections();
  expect(applied.slice(before).flat(), 'its destroy, after the pass').toContain(earliest);
});

it('reaches the end of a pass once when it writes the type it derives from, applying each once', async () => {
  engine().admin.transactWithoutHook(() => {
    for (let i = 0; i < 1200; i++) untypedCreate('Collection', { name: `held ${i}` });
  });
  await catchUpTestProjections();
  const count = untypedQuery('Collection').count();
  const writing: string[] = [];
  const rewriting = {
    from: ['Collection'],
    // What it derives is written back onto what it derives from, as notes write a note's link targets
    apply(ids: readonly string[]) {
      writing.push(...ids);
      if (writing.length > 3 * count) throw new Error('meeting its own writes again');
      for (const id of ids) untypedWrite(id as EARS.EntityId).set('description', 'derived');
    },
  };
  testPacks.projections.push({ name: 'test/feature/rewriting', projection: rewriting });
  await catchUpTestProjections();
  expect(writing.length, 'each once').toBe(count);
  writing.length = 0;
  await catchUpTestProjections();
  expect(writing, 'and nothing after').toEqual([]);
});

it('takes a chunk\'s unit for its own only once it commits, so a commit that takes its sequence after a refusal is applied', async () => {
  engine().admin.transactWithoutHook(() => {
    for (let i = 0; i < 1200; i++) untypedCreate('Collection', { name: `backlog ${i}` });
  });
  const admin = engine().admin as unknown as { transactWithoutHook: <T>(fn: () => T) => T };
  const original = admin.transactWithoutHook.bind(admin);
  let refuse = true;
  // The first chunk's unit refused as it commits, as a replacement elsewhere or a full disk would
  admin.transactWithoutHook = <T>(fn: () => T): T => original(() => {
    const value = fn();
    if (refuse) { refuse = false; throw new Error('the commit was refused'); }
    return value;
  });
  try {
    await catchUpTestProjections();
  } finally {
    admin.transactWithoutHook = original;
  }
  applied.length = 0;
  // The next commit takes the sequence the refused unit would have had
  let later: EARS.EntityId | undefined;
  original(() => { later = aCollection(); });
  await catchUpTestProjections();
  expect(everyApplied(), 'applied, not taken for the projection\'s own').toContain(later);
});

it('applies in the write what the write changed, and nothing for a write to anything else', () => {
  const second = aCollection();
  expect(applied).toEqual([[second]]);
  untypedCreate('Flow', { label: 'f', flowType: 'root' });
  expect(applied).toEqual([[second]]);
  expect(resets).toBe(0);
});

it('undoes the write when it fails', () => {
  failing = true;
  expect(() => aCollection()).toThrow('the projection failed');
  expect(untypedQuery('Collection').count()).toBe(1);
});

it('has nothing to catch up on after writes it ran in', async () => {
  aCollection();
  aCollection();
  applied.length = 0;
  await catchUpTestProjections();
  expect([resets, applied.length]).toEqual([0, 0]);
});

it('applies a write it never saw, an admin load, without deriving everything', async () => {
  const loaded = 'Collection-loaded' as EARS.EntityId;
  engine().admin.bulkLoadAttr(loaded, 'name' as EARS.AttrKind, 'loaded');
  expect(applied, 'no hook sees a load').toEqual([]);
  await catchUpTestProjections();
  expect([resets, everyApplied()]).toEqual([0, [loaded]]);
});

it('catches up on a backlog in chunks, and a write behind one applies only its own', async () => {
  engine().admin.transactWithoutHook(() => {
    for (let i = 0; i < 1200; i++) untypedCreate('Collection', { name: `backlog ${i}` });
  });
  const mine = aCollection();
  expect(applied, 'its own, the backlog left to the catch-up').toEqual([[mine]]);
  applied.length = 0;
  await catchUpTestProjections();
  expect(resets).toBe(0);
  expect(applied.every((chunk) => chunk.length <= 500), 'no unit applies more than a chunk').toBe(true);
  expect(new Set(everyApplied()).size).toBe(1201);
});

it('derives everything again when its version changes', async () => {
  projection.version = 2;
  await catchUpTestProjections();
  expect(resets).toBe(1);
  expect(everyApplied(), 'every one again').toEqual([...untypedQuery('Collection').ids()]);
  applied.length = 0;
  await catchUpTestProjections();
  expect([resets, applied.length], 'once').toEqual([1, 0]);
});

it('hears a relation at either end, and a destroy', async () => {
  const [a, b] = [aCollection(), aCollection()];
  applied.length = 0;
  engine().admin.transactWithoutHook(() => { untypedWrite(a).link('parent_of' as EARS.RelKind, b); });
  await catchUpTestProjections();
  expect(everyApplied().sort()).toEqual([a, b].sort());
  applied.length = 0;
  engine().admin.transactWithoutHook(() => { untypedWrite(b).destroy(); });
  await catchUpTestProjections();
  expect(everyApplied()).toContain(b);
});

it('keeps catching up the others when one fails, and its cursor where it was', async () => {
  const other = { ...projection, apply: () => {} };
  testPacks.projections.push({ name: 'test/feature/other', projection: other });
  failing = true;
  engine().admin.transactWithoutHook(() => { aCollection(); });
  await expect(catchUpTestProjections()).resolves.toBeUndefined();
  failing = false;
  applied.length = 0;
  await catchUpTestProjections();
  expect(applied.length, 'the one that failed still had it to apply').toBe(1);
});

it('stops catching up silently when the database is closed mid-pass', async () => {
  const { database, engine: isolated } = _openTestDatabase({
    rowRules: { Collection: { ...SDK_ROW_RULES.Collection, changeOrder: true } },
  });
  const runner = _installProjections(isolated);
  // Register a second projection and track how many transactWithoutHook calls fire: hitting CLOSED on the first
  // projection must return immediately without logging an error or attempting the remaining projections.
  testPacks.projections.push({ name: 'test/feature/second', projection: { ...projection } });
  const transactSpy = vi.spyOn(isolated.admin, 'transactWithoutHook');
  const loggedErrors: string[] = [];
  const offLog = onLog((event) => {
    if (event.level === 'error') loggedErrors.push(event.message);
  });
  const consoleErrors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    database.close();
    await expect(runner.catchUp()).resolves.toBeUndefined();
    expect(transactSpy).toHaveBeenCalledTimes(1);
    expect(loggedErrors).toEqual([]);
    expect(consoleErrors).not.toHaveBeenCalled();
  } finally {
    offLog();
    consoleErrors.mockRestore();
    transactSpy.mockRestore();
  }
});

it('refuses installing projections twice on the same engine', () => {
  const { database, engine: isolated } = _openTestDatabase({
    rowRules: { Collection: { ...SDK_ROW_RULES.Collection, changeOrder: true } },
  });
  try {
    _installProjections(isolated);
    expect(() => _installProjections(isolated)).toThrow(/already installed/i);
  } finally {
    database.close();
  }
});

it('immediately retries CURSOR_MOVED and WRITE_CONFLICT without logging an error', async () => {
  const created = [aCollection(), aCollection()];
  applied.length = 0;
  engine().admin.transactWithoutHook(() => {
    untypedWrite(created[0]!).set('name', 'retry-1');
    untypedWrite(created[1]!).set('name', 'retry-2');
  });

  const admin = engine().admin as unknown as { transactWithoutHook: <T>(fn: () => T) => T };
  const original = admin.transactWithoutHook.bind(admin);
  const injected = ['CURSOR_MOVED', 'WRITE_CONFLICT'];
  let attempts = 0;
  admin.transactWithoutHook = <T>(fn: () => T): T => {
    attempts++;
    const code = injected.shift();
    if (code) throw Object.assign(new Error(`simulated ${code}`), { code });
    return original(fn);
  };

  const loggedErrors: string[] = [];
  const offLog = onLog((event) => {
    if (event.level === 'error') loggedErrors.push(event.message);
  });
  const consoleErrors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await catchUpTestProjections();
    expect(attempts).toBeGreaterThanOrEqual(3);
    expect(everyApplied()).toEqual(expect.arrayContaining(created));
    expect(loggedErrors).toEqual([]);
    expect(consoleErrors).not.toHaveBeenCalled();
  } finally {
    admin.transactWithoutHook = original;
    offLog();
    consoleErrors.mockRestore();
  }
});

it('bounds consecutive conflict retries, logs once on exhaustion, and lets other projections catch up', async () => {
  const otherApplied: string[] = [];
  testPacks.projections.push({
    name: 'test/feature/other',
    projection: {
      from: ['Collection'],
      apply(ids) { otherApplied.push(...ids); },
    },
  });
  const item = aCollection();
  applied.length = 0;
  otherApplied.length = 0;
  engine().admin.transactWithoutHook(() => {
    untypedWrite(item).set('name', 'starved');
  });

  const admin = engine().admin as unknown as { transactWithoutHook: <T>(fn: () => T) => T };
  const original = admin.transactWithoutHook.bind(admin);
  let firstProjectionAttempts = 0;
  admin.transactWithoutHook = <T>(fn: () => T): T => {
    if (firstProjectionAttempts < 9) {
      firstProjectionAttempts++;
      throw Object.assign(new Error('persistent CURSOR_MOVED'), { code: 'CURSOR_MOVED' });
    }
    return original(fn);
  };

  const loggedErrors: string[] = [];
  const offLog = onLog((event) => {
    if (event.level === 'error') loggedErrors.push(event.message);
  });
  const consoleErrors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await catchUpTestProjections();
    // 1 initial attempt + 8 immediate retries = 9 attempts, then breaks and lets the next projection run
    expect(firstProjectionAttempts).toBe(9);
    expect(loggedErrors).toHaveLength(1);
    expect(otherApplied).toContain(item);
  } finally {
    admin.transactWithoutHook = original;
    offLog();
    consoleErrors.mockRestore();
  }
});

it('runs a composed beforeCommit guard before projections and rolls back on refusal', () => {
  const { database, engine: isolated } = _openTestDatabase({
    rowRules: { Collection: { ...SDK_ROW_RULES.Collection, changeOrder: true } },
  });
  const seen: string[] = [];
  let shouldRefuse = true;
  try {
    _installProjections(isolated, {
      wants: (type) => type === 'Collection',
      run: () => {
        seen.push('guard');
        if (shouldRefuse) throw new Error('guard refused');
      },
    });
    applied.length = 0;
    expect(() => {
      isolated.create('Collection', { id: 'Collection-blocked' as never, name: 'bad' });
    }).toThrow('guard refused');
    expect(seen).toEqual(['guard']);
    expect(applied).toEqual([]);
    expect(isolated.getRow('Collection-blocked' as never)).toBeUndefined();

    shouldRefuse = false;
    isolated.create('Collection', { id: 'Collection-ok' as never, name: 'good' });
    expect(seen).toEqual(['guard', 'guard']);
    expect(isolated.getRow('Collection-ok' as never)).toBeDefined();
  } finally {
    database.close();
  }
});

it('preserves projection own-units when inWrite rolls back in beforeCommit and clears them only after commit', async () => {
  const seenByA: string[][] = [];
  let createdByA: EARS.EntityId | undefined;
  let failB = false;

  testPacks.projections.length = 0;
  // On its first pass, proj-a writes a Collection entity (`createdByA`) in unit `here` while its cursor
  // lands at `{ sequence: began }` (< `here`) and `here` is recorded in proj-a's `own` set.
  testPacks.projections.push({
    name: 'test/feature/proj-a',
    projection: {
      from: ['Collection'],
      apply(ids) {
        seenByA.push([...ids]);
        if (!createdByA) {
          createdByA = untypedCreate('Collection', { name: 'written-by-proj-a' }).id() as EARS.EntityId;
        }
      },
      reset() {},
    },
  });
  testPacks.projections.push({
    name: 'test/feature/proj-b',
    projection: {
      from: ['Collection'],
      apply() {
        if (failB) throw new Error('proj-b failed in beforeCommit');
      },
      reset() {},
    },
  });

  await catchUpTestProjections();
  expect(createdByA).toBeDefined();
  seenByA.length = 0;

  // Trigger a write where proj-a runs inWrite (skipping createdByA via `own` and deferring `own.clear()`)
  // and proj-b throws in the same beforeCommit, rolling back the transaction.
  failB = true;
  expect(() => {
    engine().transact(() => {
      untypedCreate('Collection', { name: 'will-roll-back' });
    });
  }).toThrow('proj-b failed in beforeCommit');

  // After rollback, `own` must STILL contain `here` so proj-a does not re-apply `createdByA` on the next committed write.
  failB = false;
  seenByA.length = 0;
  const committed = aCollection();
  expect(seenByA.flat()).toContain(committed);
  expect(seenByA.flat(), 'own unit must survive rolled-back inWrite').not.toContain(createdByA);
});
