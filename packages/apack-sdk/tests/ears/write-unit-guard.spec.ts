import { describe, expect, it, vi } from 'vitest';
import type { EARS } from '@elmdb/ears';
import { _createTestEngine } from '../../src/testing/index.ts';
import { _bindEars, afterCommit, savepoint, WROTE_OUTSIDE_A_STEP, WriteOutsideUnitError } from '../../src/ears/index.ts';
import { _afterUnitCommit, _guardBareWrites, _setWriteUnitEnforcement } from '../../src/ears/write-unit-guard.ts';

const guardedEngine = (enforced = true) => _guardBareWrites(
  _createTestEngine({
    entityTypes: ['Note'],
    relationKinds: ['links'],
    roles: ['pinned'],
  }),
  { enforced },
);

describe('_guardBareWrites', () => {
  it('refuses bare mutations outside transact() with WROTE_OUTSIDE_A_STEP when enforced', () => {
    const engine = guardedEngine(true);
    const { id, otherId, relId } = engine.transact(() => {
      const a = engine.create('Note', { title: 'a' }).id();
      const b = engine.create('Note', { title: 'b' }).id();
      engine.write(a).link('links', b);
      const [rel] = engine.findRelations({ source: a, target: b, kind: 'links' });
      return { id: a, otherId: b, relId: rel!.id };
    });

    const bareOps: Array<[string, () => unknown]> = [
      ['create', () => engine.create('Note', { title: 'bare' })],
      ['upsert', () => engine.upsert('Note', { id, title: 'bare' })],
      ['write().set', () => engine.write(id).set('title', 'bare')],
      ['write().setMany', () => engine.write(id).setMany({ title: 'bare' })],
      ['write().destroy', () => engine.write(id).destroy()],
      ['write().link', () => engine.write(otherId).link('links', id)],
      ['write().grant', () => engine.write(id).grant('pinned')],
      ['updateRelation', () => engine.updateRelation(relId, { info: { order: 1 } })],
      ['removeRelation', () => engine.removeRelation(relId)],
      ['nextLabel', () => engine.nextLabel('Note', 'Draft')],
      ['embed', () => engine.embed([])],
    ];

    for (const [label, run] of bareOps) {
      let caught: unknown;
      try {
        run();
      } catch (error) {
        caught = error;
      }
      expect(caught, label).toBeInstanceOf(WriteOutsideUnitError);
      expect((caught as WriteOutsideUnitError).code, label).toBe(WROTE_OUTSIDE_A_STEP);
    }
  });

  it('refuses a stashed WriteBuilder mutated after its enclosing transact() exits', () => {
    const engine = guardedEngine(true);
    let stashed!: ReturnType<typeof engine.write<'Note'>>;
    const id = engine.transact(() => {
      const created = engine.create('Note', { title: 'initial' }).id();
      stashed = engine.write(created);
      return created;
    });

    expect(() => stashed.set('title', 'after-await')).toThrow(WriteOutsideUnitError);
    expect(engine.query.ids(id).pickOne()?.title).toBe('initial');
  });

  it('allows nested transact() and admin.transactWithoutHook(), and restores depth on throw', () => {
    const engine = guardedEngine(true);

    const id = engine.transact(() => {
      const created = engine.create('Note', { title: 'outer' }).id();
      engine.transact(() => {
        engine.write(created).set('title', 'inner');
      });
      return created;
    });
    expect(engine.query.ids(id).pickOne()?.title).toBe('inner');

    expect(() => engine.transact(() => {
      engine.write(id).set('title', 'rolled-back');
      throw new Error('boom');
    })).toThrow('boom');
    expect(engine.query.ids(id).pickOne()?.title).toBe('inner');
    // Depth must return to 0 after the thrown transaction so subsequent bare writes are still refused.
    expect(() => engine.write(id).set('title', 'bare-after-throw')).toThrow(WriteOutsideUnitError);

    engine.admin.transactWithoutHook(() => {
      engine.write(id).set('title', 'projection');
    });
    expect(engine.query.ids(id).pickOne()?.title).toBe('projection');
    expect(() => engine.write(id).set('title', 'bare-after-projection')).toThrow(WriteOutsideUnitError);
  });

  it('supports toggling enforcement dynamically for test runtimes', () => {
    const engine = guardedEngine(false);
    const id = engine.create('Note', { title: 'fixture' }).id() as EARS.EntityId;
    expect(engine.query.ids(id).pickOne()?.title).toBe('fixture');

    expect(_setWriteUnitEnforcement(engine, true)).toBe(false);
    expect(() => engine.write(id).set('title', 'blocked')).toThrow(WriteOutsideUnitError);

    expect(_setWriteUnitEnforcement(engine, false)).toBe(true);
    engine.write(id).set('title', 'allowed-again');
    expect(engine.query.ids(id).pickOne()?.title).toBe('allowed-again');
  });

  it('isolates throwing post-commit and rollback callbacks without skipping siblings or masking the transaction error', () => {
    const engine = guardedEngine(true);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // Post-commit isolation: throwing callback does not abort remaining commit callbacks or fail committed transact()
      const commitOrder: string[] = [];
      const createdId = engine.transact(() => {
        const id = engine.create('Note', { title: 'committed' }).id();
        _afterUnitCommit(engine, () => {
          commitOrder.push('first');
          throw new Error('post-commit boom');
        });
        _afterUnitCommit(engine, () => {
          commitOrder.push('second');
        });
        return id;
      });
      expect(engine.query.ids(createdId).pickOne()?.title).toBe('committed');
      expect(commitOrder).toEqual(['first', 'second']);

      // Rollback isolation: throwing LIFO rollback does not skip earlier rollbacks or mask original tx error
      const rollbackOrder: string[] = [];
      expect(() => {
        engine.transact(() => {
          engine.write(createdId).set('title', 'rolled-back');
          _afterUnitCommit(engine, () => {}, () => {
            rollbackOrder.push('outer-first');
          });
          _afterUnitCommit(engine, () => {}, () => {
            rollbackOrder.push('inner-second');
            throw new Error('rollback boom');
          });
          throw new Error('original tx error');
        });
      }).toThrow('original tx error');
      expect(engine.query.ids(createdId).pickOne()?.title).toBe('committed');
      expect(rollbackOrder).toEqual(['inner-second', 'outer-first']);
    } finally {
      consoleError.mockRestore();
    }
  });

  it('savepoint() requires an open unit even when enforcement is off, and rolls back nested writes + afterCommit cleanly', () => {
    const engine = guardedEngine(false);
    const prev = _bindEars(engine);
    try {
      // Fails closed outside a unit even when bare-write enforcement is disabled
      expect(() => savepoint(() => 'nope')).toThrow(WriteOutsideUnitError);
      try {
        savepoint(() => 'nope');
      } catch (err) {
        expect((err as WriteOutsideUnitError).code).toBe(WROTE_OUTSIDE_A_STEP);
      }

      // Inside an outer transact(), a throwing savepoint rolls back only its own writes and afterCommit hooks
      const flushed: string[] = [];
      const outerId = engine.transact(() => {
        const id = engine.create('Note', { title: 'outer' }).id() as EARS.EntityId;
        afterCommit(() => flushed.push('outer'));

        expect(() => {
          savepoint(() => {
            engine.write(id).set('title', 'aborted-savepoint');
            afterCommit(() => flushed.push('aborted-inner'));
            throw new Error('savepoint boom');
          });
        }).toThrow('savepoint boom');

        // A succeeding savepoint merges writes and afterCommit into the outer unit (not flushed until outer commits)
        savepoint(() => {
          engine.write(id).set('title', 'committed-savepoint');
          afterCommit(() => flushed.push('committed-inner'));
        });
        expect(flushed).toEqual([]);
        return id;
      });

      expect(engine.query.ids(outerId).pickOne()?.title).toBe('committed-savepoint');
      expect(flushed).toEqual(['outer', 'committed-inner']);

      // Multi-level nested savepoint: inner abort rolls back only inner writes, outer savepoint survives
      engine.transact(() => {
        savepoint(() => {
          engine.write(outerId).set('title', 'level-1');
          expect(() => {
            savepoint(() => {
              engine.write(outerId).set('title', 'level-2-aborted');
              throw new Error('level-2 boom');
            });
          }).toThrow('level-2 boom');
        });
      });
      expect(engine.query.ids(outerId).pickOne()?.title).toBe('level-1');

      // Calling savepoint() inside afterCommit() must throw because the enclosing unit has already closed
      let afterCommitError: unknown;
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        engine.transact(() => {
          afterCommit(() => {
            try {
              savepoint(() => 'too-late');
            } catch (err) {
              afterCommitError = err;
            }
          });
        });
      } finally {
        consoleError.mockRestore();
      }
      expect(afterCommitError).toBeInstanceOf(WriteOutsideUnitError);

      // Unguarded raw EarsEngine: throws outside transact(), works inside transact() and rolls back on throw
      const rawEngine = _createTestEngine({
        entityTypes: ['Note'],
        relationKinds: ['links'],
        roles: ['pinned'],
      });
      _bindEars(rawEngine);
      expect(() => savepoint(() => 'raw-outside')).toThrow(WriteOutsideUnitError);
      const rawId = rawEngine.transact(() => {
        const id = rawEngine.create('Note', { title: 'raw-outer' }).id() as EARS.EntityId;
        expect(() => {
          savepoint(() => {
            rawEngine.write(id).set('title', 'raw-aborted');
            throw new Error('raw-boom');
          });
        }).toThrow('raw-boom');
        return id;
      });
      expect(rawEngine.query.ids(rawId).pickOne()?.title).toBe('raw-outer');
    } finally {
      _bindEars(prev);
    }
  });
});
