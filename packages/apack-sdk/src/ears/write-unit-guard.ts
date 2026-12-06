import type { Ears, EarsEngine, WriteBuilder } from '@elmdb/ears';

/**
 * Error code thrown when a row write (`create`, `upsert`, `write.*`, `updateRelation`, `removeRelation`,
 * `nextLabel`, `embed`) executes outside an open `@apackdev/state` step or explicit `transact()` unit.
 */
export const WROTE_OUTSIDE_A_STEP = 'WROTE_OUTSIDE_A_STEP';

let flushingUnitCommitDepth = 0;
const enforcedScopeReaders = new Set<() => boolean>();

function isScopeEnforced(): boolean {
  for (const read of enforcedScopeReaders) {
    if (read()) return true;
  }
  return false;
}

export class WriteOutsideUnitError extends Error {
  readonly code = WROTE_OUTSIDE_A_STEP;

  constructor(operation: string) {
    super(
      `${WROTE_OUTSIDE_A_STEP}: Cannot call ${operation}() outside a @apackdev/state step or explicit transact() unit.`,
    );
    this.name = 'WriteOutsideUnitError';
  }
}

interface GuardControl {
  setEnforced(enforced: boolean): void;
  isEnforced(): boolean;
  isInUnit(): boolean;
  afterCommit(commit: () => void, rollback?: () => void): void;
}

const GUARD_CONTROL = Symbol('apack.ears.writeUnitGuard');

type GuardedEngine = EarsEngine & { [GUARD_CONTROL]?: GuardControl };

const WRITE_BUILDER_MUTATORS = new Set<PropertyKey>([
  'set',
  'setMany',
  'append',
  'merge',
  'delete',
  'removeAt',
  'removeValue',
  'link',
  'unlink',
  'unlinkAll',
  'grant',
  'revoke',
  'grantExclusive',
  'trash',
  'restore',
  'destroy',
]);

function guardBuilder<E extends string>(
  builder: WriteBuilder<E>,
  assertInUnit: (operation: string) => void,
): WriteBuilder<E> {
  const proxy: WriteBuilder<E> = new Proxy(builder, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      if (WRITE_BUILDER_MUTATORS.has(prop)) {
        return (...args: unknown[]) => {
          assertInUnit(`write.${String(prop)}`);
          const result = Reflect.apply(value, target, args);
          return result === target ? proxy : result;
        };
      }
      return value.bind(target);
    },
  });
  return proxy;
}

/**
 * Guards an `EarsEngine` in place so every row mutation — through any reference to `engine` — requires
 * an open `transact()` (or `admin.transactWithoutHook()`) unit when enforcement is enabled.
 * Preserves `engine` object identity (`runtime.ears === engine`) and prevents callers holding the
 * original reference from bypassing the guard.
 *
 * @internal
 */
export function _guardBareWrites(
  engine: EarsEngine,
  options: { readonly enforced?: boolean } = {},
): EarsEngine {
  const target = engine as GuardedEngine;
  const existing = target[GUARD_CONTROL];
  if (existing) {
    if (options.enforced !== undefined) existing.setEnforced(options.enforced);
    return engine;
  }

  let unitDepth = 0;
  let enforced = options.enforced ?? true;
  const postCommitLevels: Array<Array<{ readonly commit: () => void; readonly rollback?: () => void }>> = [];

  const assertInUnit = (operation: string): void => {
    if ((enforced || isScopeEnforced()) && unitDepth === 0) {
      throw new WriteOutsideUnitError(operation);
    }
  };

  const control: GuardControl = {
    setEnforced(next: boolean) {
      enforced = next;
    },
    isEnforced: () => enforced,
    isInUnit: () => unitDepth > 0,
    afterCommit(commit: () => void, rollback?: () => void) {
      const current = postCommitLevels.at(-1);
      if (current) current.push({ commit, rollback });
      else commit();
    },
  };

  const origTransact = engine.transact.bind(engine);
  const origTransactWithoutHook = engine.admin.transactWithoutHook.bind(engine.admin);
  const origCreate = engine.create.bind(engine);
  const origUpsert = engine.upsert.bind(engine);
  const origWrite = engine.write.bind(engine);
  const origUpdateRelation = engine.updateRelation.bind(engine);
  const origRemoveRelation = engine.removeRelation.bind(engine);
  const origNextLabel = engine.nextLabel.bind(engine);
  const origEmbed = engine.embed.bind(engine);

  const runUnit = <T>(exec: () => T): T => {
    unitDepth += 1;
    postCommitLevels.push([]);
    let committed = false;
    try {
      const result = exec();
      committed = true;
      return result;
    } finally {
      unitDepth -= 1;
      const level = postCommitLevels.pop()!;
      if (committed) {
        const parent = postCommitLevels.at(-1);
        if (parent) {
          parent.push(...level);
        } else {
          flushingUnitCommitDepth += 1;
          try {
            for (const entry of level) {
              try {
                entry.commit();
              } catch (error) {
                console.error('[ears] Post-commit callback failed:', error);
              }
            }
          } finally {
            flushingUnitCommitDepth -= 1;
          }
        }
      } else {
        for (let i = level.length - 1; i >= 0; i -= 1) {
          try {
            level[i]!.rollback?.();
          } catch (error) {
            console.error('[ears] Rollback callback failed:', error);
          }
        }
      }
    }
  };

  const wrappedTransact = (<T>(fn: () => T, opts?: Parameters<typeof origTransact>[1]): T =>
    runUnit(() => origTransact(fn, opts))) as EarsEngine['transact'];

  const wrappedTransactWithoutHook = (<T>(
    fn: () => T,
    opts?: Parameters<typeof origTransactWithoutHook>[1],
  ): T => runUnit(() => origTransactWithoutHook(fn, opts))) as EarsEngine['admin']['transactWithoutHook'];

  const wrappedCreate = ((...args: Parameters<typeof origCreate>) => {
    assertInUnit('create');
    return guardBuilder(origCreate(...args), assertInUnit);
  }) as EarsEngine['create'];

  const wrappedUpsert = ((...args: Parameters<typeof origUpsert>) => {
    assertInUnit('upsert');
    return guardBuilder(origUpsert(...args), assertInUnit);
  }) as EarsEngine['upsert'];

  const wrappedWrite = ((...args: Parameters<typeof origWrite>) => {
    assertInUnit('write');
    return guardBuilder(origWrite(...args), assertInUnit);
  }) as EarsEngine['write'];

  const wrappedUpdateRelation = ((...args: Parameters<typeof origUpdateRelation>) => {
    assertInUnit('updateRelation');
    return origUpdateRelation(...args);
  }) as EarsEngine['updateRelation'];

  const wrappedRemoveRelation = ((...args: Parameters<typeof origRemoveRelation>) => {
    assertInUnit('removeRelation');
    return origRemoveRelation(...args);
  }) as EarsEngine['removeRelation'];

  const wrappedNextLabel = ((...args: Parameters<typeof origNextLabel>) => {
    assertInUnit('nextLabel');
    return origNextLabel(...args);
  }) as EarsEngine['nextLabel'];

  const wrappedEmbed = ((...args: Parameters<typeof origEmbed>) => {
    assertInUnit('embed');
    return origEmbed(...args);
  }) as EarsEngine['embed'];

  Object.defineProperty(target, GUARD_CONTROL, { value: control, enumerable: false });
  const mutableEngine = target as unknown as Record<string, unknown>;
  mutableEngine.transact = wrappedTransact;
  mutableEngine.create = wrappedCreate;
  mutableEngine.upsert = wrappedUpsert;
  mutableEngine.write = wrappedWrite;
  mutableEngine.updateRelation = wrappedUpdateRelation;
  mutableEngine.removeRelation = wrappedRemoveRelation;
  mutableEngine.nextLabel = wrappedNextLabel;
  mutableEngine.embed = wrappedEmbed;
  (engine.admin as unknown as Record<string, unknown>).transactWithoutHook = wrappedTransactWithoutHook;

  return engine;
}

/**
 * Enables or disables bare-write refusal on a guarded engine (returns previous state).
 *
 * @internal
 */
export function _setWriteUnitEnforcement(engine: Ears, enforced: boolean): boolean {
  const control = (engine as GuardedEngine)[GUARD_CONTROL];
  if (!control) return false;
  const previous = control.isEnforced();
  control.setEnforced(enforced);
  return previous;
}

/**
 * Registers an external async-context reader (such as Node's `AsyncLocalStorage` in `apack-host`)
 * without introducing a `node:async_hooks` import into browser-bundled `@apackdev/sdk/ears`.
 *
 * @internal
 */
export function _registerEnforcedWriteUnitReader(read: () => boolean): () => void {
  enforcedScopeReaders.add(read);
  return () => {
    enforcedScopeReaders.delete(read);
  };
}

/**
 * Returns `true` while outermost `transact()` post-commit callbacks are flushing.
 * Allows `@apackdev/state` actors notified synchronously on commit to defer `raise()` until
 * `host.transact()` returns and the kernel clears `stepping`.
 *
 * @internal
 */
export function _isFlushingUnitCommit(): boolean {
  return flushingUnitCommitDepth > 0;
}

/**
 * Defers `fn` until the enclosing outermost `transact()` commits cleanly; invokes optional `onRollback`
 * in LIFO order if the current unit or savepoint rolls back, and invokes `fn` immediately when no unit is open.
 *
 * @internal
 */
export function _afterUnitCommit(
  engine: Pick<Ears, 'query' | 'upsert'>,
  fn: () => void,
  onRollback?: () => void,
): void {
  const control = (engine as GuardedEngine)[GUARD_CONTROL];
  if (control) control.afterCommit(fn, onRollback);
  else fn();
}

/**
 * Ensures `engine` tracks open write units (`unitDepth`, `afterCommit`, `savepoint`) without
 * altering `enforced` on an already-guarded engine or enabling bare-write refusal on raw engines.
 *
 * @internal
 */
export function _ensureUnitTracking(engine: Ears): void {
  const target = engine as GuardedEngine;
  if (target[GUARD_CONTROL]) return;
  const candidate = engine as Partial<EarsEngine>;
  if (candidate.admin && typeof candidate.admin.transactWithoutHook === 'function') {
    _guardBareWrites(engine as EarsEngine, { enforced: false });
  }
}

/**
 * Runs `fn` inside a nested savepoint of the currently open `transact()` unit on `engine`.
 * Always throws `WriteOutsideUnitError` (`WROTE_OUTSIDE_A_STEP`) if no write unit is open — even when
 * bare-write enforcement is disabled — so `savepoint()` can never start a top-level transaction or
 * smuggle post-`await` writes past the write-unit guard.
 *
 * @internal
 */
export function _runSavepoint<T>(engine: Ears, fn: () => T): T {
  const control = (engine as GuardedEngine)[GUARD_CONTROL];
  if (!control || !control.isInUnit()) {
    throw new WriteOutsideUnitError('savepoint');
  }
  return engine.transact(fn);
}
