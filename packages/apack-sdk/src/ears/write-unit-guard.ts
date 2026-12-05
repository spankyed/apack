import type { Ears, EarsEngine, WriteBuilder } from '@elmdb/ears';

/**
 * Error code thrown when a row write (`create`, `upsert`, `write.*`, `updateRelation`, `removeRelation`,
 * `nextLabel`, `embed`) executes outside an open `@apackdev/state` step or explicit `transact()` unit.
 */
export const WROTE_OUTSIDE_A_STEP = 'WROTE_OUTSIDE_A_STEP';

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
  inUnit(): boolean;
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

  const assertInUnit = (operation: string): void => {
    if (enforced && unitDepth === 0) {
      throw new WriteOutsideUnitError(operation);
    }
  };

  const control: GuardControl = {
    setEnforced(next: boolean) {
      enforced = next;
    },
    isEnforced: () => enforced,
    inUnit: () => unitDepth > 0,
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

  const wrappedTransact = (<T>(fn: () => T, opts?: Parameters<typeof origTransact>[1]): T => {
    unitDepth += 1;
    try {
      return origTransact(fn, opts);
    } finally {
      unitDepth -= 1;
    }
  }) as EarsEngine['transact'];

  const wrappedTransactWithoutHook = (<T>(
    fn: () => T,
    opts?: Parameters<typeof origTransactWithoutHook>[1],
  ): T => {
    unitDepth += 1;
    try {
      return origTransactWithoutHook(fn, opts);
    } finally {
      unitDepth -= 1;
    }
  }) as EarsEngine['admin']['transactWithoutHook'];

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
