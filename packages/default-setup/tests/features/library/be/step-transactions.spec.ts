import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { system } from '@apackdev/state';
import { resetTestData } from '@apackdev/testing/harness';
import { librarySystem } from '#features/library/be/system.ts';
import { buildSymlinkId } from '#features/library/be/repository/symlink.ts';
import { repository } from '#generated/repository.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function startInstrumentedLibrary() {
  let txDepth = 0;
  let rollbacks = 0;
  const broadcasts: Array<{ to: string; event: Record<string, unknown> }> = [];
  const defects: unknown[] = [];
  const sys = system({
    side: 'backend',
    transact: (fn) => {
      txDepth += 1;
      try {
        return fn();
      } catch (error) {
        rollbacks += 1;
        throw error;
      } finally {
        txDepth -= 1;
      }
    },
    onDefect: (message) => { defects.push(message); },
  });
  sys.attach({
    tell: (to, event) => { broadcasts.push({ to, event: event as Record<string, unknown> }); },
    ask: (_to, _name, _args, _progress, done) => {
      done({ ok: false, failure: { kind: 'unavailable', message: 'unused' } });
      return () => {};
    },
    follow: (_feature, _view, _args, _updated, failed) => {
      failed({ kind: 'unavailable', message: 'unused' });
      return { stop: () => {} };
    },
  });
  const handle = sys.start('default-setup/library', librarySystem);
  return {
    sys,
    handle,
    broadcasts,
    defects,
    inTransaction: () => txDepth > 0,
    rollbacks: () => rollbacks,
    ask: <K extends string>(name: K, args: Record<string, unknown>) =>
      sys.ask(handle, name as never, args as never) as Promise<
        | { readonly ok: true; readonly value: unknown }
        | { readonly ok: false; readonly failure: { readonly kind: string; readonly message: string } }
      >,
    askCancellable: <K extends string>(name: K, args: Record<string, unknown>) => {
      let resolve!: (outcome: unknown) => void;
      const promise = new Promise<unknown>((r) => { resolve = r; });
      const cancel = sys.port.ask('default-setup/library', name, args, () => {}, (outcome) => resolve(outcome));
      return { promise, cancel };
    },
    stop: () => sys.stop(),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  resetTestData();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('librarySystem step transactions & disconnect-safe commits', () => {
  it('runs sync DB write answers synchronously inside transact and rolls back on throw', async () => {
    const lib = startInstrumentedLibrary();
    try {
      const seenDepths: boolean[] = [];
      const origCreateDoc = repository.libraryCommands.createDocument.bind(repository.libraryCommands);
      vi.spyOn(repository.libraryCommands, 'createDocument').mockImplementation((...args) => {
        seenDepths.push(lib.inTransaction());
        return origCreateDoc(...args);
      });

      const created = await lib.ask('CREATE_DOCUMENT', { name: 'Spec Doc', content: 'hello', tags: [] });
      expect(created.ok).toBe(true);
      expect(seenDepths).toEqual([true]);

      // Sync throw inside CREATE_COLLECTION must abort the savepoint (rollbacks > 0) rather than committing a rejected Promise
      const rollbacksBefore = lib.rollbacks();
      vi.spyOn(repository.libraryCommands, 'createCollection').mockImplementation(() => {
        expect(lib.inTransaction()).toBe(true);
        throw new Error('simulated DB failure');
      });
      const failed = await lib.ask('CREATE_COLLECTION', { name: 'Will Roll Back' });
      expect(failed).toMatchObject({ ok: false, failure: { kind: 'failed', message: 'simulated DB failure' } });
      expect(lib.rollbacks()).toBeGreaterThan(rollbacksBefore);

      // Unresolvable symlink: parent IDs refuse cleanly with 'not-found' without falling through to DB writes
      const badDoc = await lib.ask('CREATE_DOCUMENT', { name: 'Orphan', content: 'x', tags: [], collectionId: 'symlink:missing-col:sub' });
      expect(badDoc).toMatchObject({ ok: false, failure: { kind: 'not-found' } });
      const badCol = await lib.ask('CREATE_COLLECTION', { name: 'Orphan Folder', parentId: 'symlink:missing-col:sub' });
      expect(badCol).toMatchObject({ ok: false, failure: { kind: 'not-found' } });
      expect(lib.defects).toEqual([]);
    } finally {
      lib.stop();
    }
  });

  it('commits mixed symlink+DB DELETE_ITEMS and UPDATE_SYMLINK_PATH inside transact even when the asking client disconnects mid-disk-I/O', async () => {
    const folderA = makeTempDir('lib-sym-a-');
    const folderB = makeTempDir('lib-sym-b-');
    const diskFile = path.join(folderA, 'note.md');
    fs.writeFileSync(diskFile, '# Disk note');

    const lib = startInstrumentedLibrary();
    try {
      const symCol = await lib.ask('CREATE_SYMLINK_COLLECTION', { name: 'Linked', symlinkPath: folderA });
      expect(symCol.ok).toBe(true);
      const collectionId = (symCol as { ok: true; value: { collection: { id: string } } }).value.collection.id;

      // Create a regular DB document too
      const doc = repository.libraryCommands.createDocument('DB Doc', [{ type: 'markdown', text: 'db' }], []);

      // Spy on deleteItems & updateSymlinkPath to assert both execute strictly inside transact
      const deleteInTx: boolean[] = [];
      const origDeleteItems = repository.libraryCommands.deleteItems.bind(repository.libraryCommands);
      vi.spyOn(repository.libraryCommands, 'deleteItems').mockImplementation((ids) => {
        deleteInTx.push(lib.inTransaction());
        return origDeleteItems(ids);
      });

      const updatePathInTx: boolean[] = [];
      const origUpdatePath = repository.libraryCommands.updateSymlinkPath.bind(repository.libraryCommands);
      vi.spyOn(repository.libraryCommands, 'updateSymlinkPath').mockImplementation((id, nextPath) => {
        updatePathInTx.push(lib.inTransaction());
        return origUpdatePath(id, nextPath);
      });

      // Cancel mixed symlink+DB DELETE_ITEMS immediately after sending (while symlink disk delete is in flight)
      const symlinkItemId = buildSymlinkId(collectionId, 'note.md');
      const { cancel } = lib.askCancellable('DELETE_ITEMS', { ids: [symlinkItemId, doc.id] });
      cancel();

      await vi.waitFor(() => {
        expect(repository.libraryQueries.findDocument(doc.id)).toBeNull();
      });
      expect(fs.existsSync(diskFile)).toBe(false);
      expect(deleteInTx).toEqual([true]);
      expect(lib.broadcasts.some((b) => b.event.type === 'FOLDER_CHANGED')).toBe(true);

      // UPDATE_SYMLINK_PATH commits inside transact and broadcasts FOLDER_CHANGED
      lib.broadcasts.length = 0;
      const updated = await lib.ask('UPDATE_SYMLINK_PATH', { collectionId, newPath: folderB });
      expect(updated.ok).toBe(true);
      expect(updatePathInTx).toEqual([true]);
      expect(lib.broadcasts.some((b) => b.event.type === 'FOLDER_CHANGED' && b.event.folderId === collectionId)).toBe(true);
      expect(lib.defects).toEqual([]);
    } finally {
      lib.stop();
    }
  });

  it('rolls back COMMIT_DELETE_ITEMS cleanly without kernel defects on DB failure and refuses missing UPDATE_DOCUMENT with not-found', async () => {
    const folder = makeTempDir('lib-sym-rb-');
    const diskFile = path.join(folder, 'item.md');
    fs.writeFileSync(diskFile, '# Item');

    const lib = startInstrumentedLibrary();
    try {
      const symCol = await lib.ask('CREATE_SYMLINK_COLLECTION', { name: 'Linked', symlinkPath: folder });
      expect(symCol.ok).toBe(true);
      const collectionId = (symCol as { ok: true; value: { collection: { id: string } } }).value.collection.id;

      const docA = repository.libraryCommands.createDocument('Doc A', [{ type: 'markdown', text: 'a' }], []);
      const docB = repository.libraryCommands.createDocument('Doc B', [{ type: 'markdown', text: 'b' }], []);

      // Fail on the second document inside deleteItems; savepoint inside deleteItems must roll back docA too
      const origDeleteDocument = repository.libraryCommands.deleteDocument.bind(repository.libraryCommands);
      let callCount = 0;
      vi.spyOn(repository.libraryCommands, 'deleteDocument').mockImplementation((docId) => {
        callCount += 1;
        if (callCount === 2) throw new Error('disk full on second delete');
        return origDeleteDocument(docId);
      });

      lib.broadcasts.length = 0;
      const symlinkItemId = buildSymlinkId(collectionId, 'item.md');
      const failed = await lib.ask('DELETE_ITEMS', { ids: [symlinkItemId, docA.id, docB.id] });
      expect(failed).toMatchObject({ ok: false, failure: { kind: 'failed', message: 'disk full on second delete' } });
      expect(repository.libraryQueries.findDocument(docA.id)).not.toBeNull();
      expect(repository.libraryQueries.findDocument(docB.id)).not.toBeNull();
      expect(lib.broadcasts).toEqual([]);
      expect(lib.defects).toEqual([]);

      const missingUpdate = await lib.ask('UPDATE_DOCUMENT', {
        id: 'Document-missing',
        name: 'Nope',
        content: [{ type: 'markdown', text: 'x' }],
        tags: [],
      });
      expect(missingUpdate).toMatchObject({ ok: false, failure: { kind: 'not-found' } });
      expect(lib.defects).toEqual([]);
    } finally {
      lib.stop();
    }
  });
});
