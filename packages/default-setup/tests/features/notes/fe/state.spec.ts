// The notes surface follows `notes/tree`, `notes/note` (for the open note and selected task), and `notes/recent`
// directly in `@apackdev/state`: no Vue bounce events and no `writes.refreshes` re-subscriptions. While any optimistic
// write is unanswered, view updates are buffered rather than undoing edits on screen; once the last write settles,
// buffered updates (delivered before `ASK_ANSWERED` by the server's `caughtUp` barrier) or rollback snapshots on
// refusal are applied immediately.
import { expect, it } from 'vitest';
import { system, type EventsOf, type Outcome } from '@apackdev/state';
import { defectGuard } from '@apackdev/state/testing';
import type { NoteDTO, NoteSummary } from '#generated/types.ts';
import notesState from '#features/notes/fe/state.ts';

interface RecordedAsk {
  name: string;
  done: (outcome: Outcome<unknown>) => void;
}

interface FollowSub {
  feature: string;
  view: string;
  args: unknown;
  updated: (value: unknown) => void;
  stopped: boolean;
}

const summary = (id: string, title = id, parentId: string | null = null): NoteSummary => ({
  id, parentId, title, icon: null, noteType: 'document', completed: false, hideCompletedChildren: false,
  displayOrder: 0, savedDisplayOrder: null, childCount: 0, createdAt: 1, favorite: false,
});
const full = (id: string, content: string): NoteDTO => ({ ...summary(id), content, updatedAt: 1, lastSeen: 0 });

function start() {
  const asks: RecordedAsk[] = [];
  const follows: FollowSub[] = [];
  const guard = defectGuard();
  const sys = system({ side: 'window', onDefect: guard.onDefect });
  sys.attach({
    tell: () => {},
    ask: (_to, name, _args, _progress, done) => {
      asks.push({ name, done });
      return () => {};
    },
    follow: (feature, view, args, updated) => {
      const sub: FollowSub = { feature, view, args, updated, stopped: false };
      follows.push(sub);
      return { stop: () => { sub.stopped = true; } };
    },
  });
  const handle = sys.start('default-setup/notes', notesState);

  const pushTree = (notes: NoteSummary[]) => {
    const sub = [...follows].reverse().find(f => f.view === 'tree' && !f.stopped);
    if (!sub) throw new Error('No active notes/tree follow');
    sub.updated({ ok: true, value: notes });
  };
  const pushNote = (noteId: string, note: NoteDTO | null) => {
    const sub = [...follows].reverse().find(
      f => f.view === 'note' && !f.stopped && (f.args as { id?: string } | undefined)?.id === noteId,
    );
    if (!sub) throw new Error(`No active notes/note follow for ${noteId}`);
    sub.updated({ ok: true, value: note });
  };

  return {
    asks,
    follows,
    pushTree,
    pushNote,
    read: () => sys.read(handle),
    data: () => sys.read(handle).data,
    send: (event: EventsOf<typeof notesState>) => sys.send(handle, event),
    end: async (name: string, outcome: Outcome<unknown>, nth = 0) => {
      asks.filter(each => each.name === name)[nth].done(outcome);
      await Promise.resolve();
    },
    cleanup: () => {
      guard.assertNone();
      sys.stop();
      guard[Symbol.dispose]();
    },
  };
}

/** A note open in the editor, its text read */
function open(id = 'Note-a', text = 'stored') {
  const ctx = start();
  ctx.pushTree([summary(id)]);
  ctx.send({ type: 'NOTE.SELECT', noteId: id });
  ctx.pushNote(id, full(id, text));
  return ctx;
}

it('opens a note from the tree and takes its text from its view', () => {
  const ctx = open();
  try {
    expect(ctx.read().at).toBe('editor');
    expect(ctx.data().currentNote?.id).toBe('Note-a');
    expect(ctx.data().contents['Note-a']).toBe('stored');
  } finally {
    ctx.cleanup();
  }
});

it('holds a read behind an unanswered write, and applies the buffered update once the write is answered', async () => {
  const ctx = open();
  try {
    ctx.send({ type: 'NOTE.UPDATE_CONTENT', noteId: 'Note-a', content: 'typed' });
    // A read arriving while the write is unanswered is buffered rather than undoing optimistic typing
    ctx.pushNote('Note-a', full('Note-a', 'stored'));
    expect(ctx.data().contents['Note-a']).toBe('typed');

    // Server's caughtUp barrier flushes the committed view before answering the ask
    ctx.pushNote('Note-a', full('Note-a', 'typed (server)'));
    expect(ctx.data().contents['Note-a']).toBe('typed');

    await ctx.end('UPDATE_NOTE', { ok: true, value: undefined });
    expect(ctx.data().contents['Note-a']).toBe('typed (server)');
    expect(ctx.data().pendingWrites).toEqual({});
  } finally {
    ctx.cleanup();
  }
});

it('follows the tree: a rename elsewhere reaches the open note, and its deletion returns to the welcome page', () => {
  const ctx = open();
  try {
    ctx.pushTree([summary('Note-a', 'renamed elsewhere')]);
    expect(ctx.data().currentNote?.title).toBe('renamed elsewhere');

    ctx.pushTree([]);
    expect(ctx.read().at).toBe('welcome');
    expect(ctx.data().currentNoteId).toBeNull();
  } finally {
    ctx.cleanup();
  }
});

it('opens the note this window created, by the answer, once, and marks it new', async () => {
  const ctx = start();
  try {
    ctx.pushTree([]);
    ctx.send({ type: 'NOTE.CREATE' });
    await ctx.end('CREATE_NOTE', { ok: true, value: { note: summary('Note-new', 'Untitled') } });
    expect(ctx.read().at).toBe('editor');
    expect(ctx.data()).toMatchObject({ currentNoteId: 'Note-new', createdNoteId: 'Note-new' });

    ctx.pushTree([summary('Note-new', 'Untitled')]);
    expect(ctx.data().notes.map(each => each.id), 'listed once').toEqual(['Note-new']);
  } finally {
    ctx.cleanup();
  }
});

it('rolls back immediately after a refused write from the last authoritative server snapshot', async () => {
  const ctx = open();
  try {
    ctx.send({ type: 'NOTE.UPDATE_TITLE', noteId: 'Note-a', title: 'refused' });
    expect(ctx.data().currentNote?.title).toBe('refused');
    await ctx.end('UPDATE_NOTE', { ok: false, failure: { kind: 'failed', message: 'No note' } });
    expect(ctx.data().currentNote?.title, 'reverts to authoritative serverTree without re-subscribing').toBe('Note-a');
    expect(ctx.data().pendingWrites).toEqual({});
  } finally {
    ctx.cleanup();
  }
});

it('holds its views until the last of several writes has ended, however each ended', async () => {
  const ctx = open();
  try {
    ctx.send({ type: 'NOTE.UPDATE_TITLE', noteId: 'Note-a', title: 'one' });
    ctx.send({ type: 'NOTE.UPDATE_CONTENT', noteId: 'Note-a', content: 'two' });

    await ctx.end('UPDATE_NOTE', { ok: false, failure: { kind: 'failed', message: 'No note' } }, 0);
    ctx.pushNote('Note-a', full('Note-a', 'stored'));
    expect(ctx.data().contents['Note-a'], 'still held behind the second write').toBe('two');
    expect(ctx.data().currentNote?.title, 'title rollback waits for second write too').toBe('one');

    await ctx.end('UPDATE_NOTE', { ok: true, value: undefined }, 1);
    expect(ctx.data().currentNote?.title, 'refused title write rolls back once batch settles').toBe('Note-a');
    expect(ctx.data().contents['Note-a']).toBe('stored');
    expect(Object.keys(ctx.read().pending.updateNote), 'no ask that ended is kept').toEqual([]);
  } finally {
    ctx.cleanup();
  }
});

it('ties pendingSubDocumentInsert to its createNote key, clears on failure/navigation, and never drops valid created notes', async () => {
  const ctx = open('Note-parent', 'hello');
  try {
    ctx.pushTree([summary('Note-parent'), summary('Note-other')]);

    // 1. Failed sub-document insert clears pendingSubDocumentInsert
    ctx.send({ type: 'NOTE.REQUEST_DOCUMENT_INSERT', parentId: 'Note-parent', cursorPos: 5 });
    expect(ctx.data().pendingSubDocumentInsert).toMatchObject({ cursorPos: 5, parentId: 'Note-parent' });
    await ctx.end('CREATE_NOTE', { ok: false, failure: { kind: 'failed', message: 'disk full' } }, 0);
    expect(ctx.data().pendingSubDocumentInsert).toBeNull();
    expect(ctx.data().lastSubDocumentInsertChildId).toBeNull();

    // 2. Concurrent regular NOTE.CREATE while a sub-document insert is pending is NOT hijacked or dropped
    ctx.send({ type: 'NOTE.REQUEST_DOCUMENT_INSERT', parentId: 'Note-parent', cursorPos: 10 });
    ctx.send({ type: 'NOTE.CREATE', title: 'Unrelated Note' });

    // Unrelated NOTE.CREATE finishes first (ask index 2)
    await ctx.end('CREATE_NOTE', { ok: true, value: { note: summary('Note-unrelated', 'Unrelated Note') } }, 2);
    expect(ctx.data().notes.some((n) => n.id === 'Note-unrelated'), 'valid created note added to data.notes').toBe(true);
    expect(ctx.data().pendingSubDocumentInsert, 'unrelated create did not consume pending insert').not.toBeNull();

    // Navigating via NOTE.SELECT clears pendingSubDocumentInsert
    ctx.send({ type: 'NOTE.SELECT', noteId: 'Note-other' });
    expect(ctx.data().pendingSubDocumentInsert).toBeNull();

    // Even when the superseded sub-document create finishes later (ask index 1), it is still added to data.notes
    await ctx.end('CREATE_NOTE', { ok: true, value: { note: summary('Note-sub', 'Untitled', 'Note-parent') } }, 1);
    expect(ctx.data().notes.some((n) => n.id === 'Note-sub')).toBe(true);

    // 3. VIEW_WELCOME also clears pendingSubDocumentInsert
    ctx.send({ type: 'NOTE.SELECT', noteId: 'Note-parent' });
    ctx.send({ type: 'NOTE.REQUEST_DOCUMENT_INSERT', parentId: 'Note-parent', cursorPos: 3 });
    expect(ctx.data().pendingSubDocumentInsert).not.toBeNull();
    ctx.send({ type: 'VIEW_WELCOME' });
    expect(ctx.read().at).toBe('welcome');
    expect(ctx.data().pendingSubDocumentInsert).toBeNull();
  } finally {
    ctx.cleanup();
  }
});

it('clears selectedTaskId and stops openNote/openTask follows when returning to welcome', () => {
  const ctx = start();
  try {
    const tasklist: NoteSummary = { ...summary('Note-list', 'Tasks'), noteType: 'tasklist' };
    const task: NoteSummary = { ...summary('Note-task', 'Do thing', 'Note-list'), noteType: 'task' };
    ctx.pushTree([tasklist, task]);
    ctx.send({ type: 'NOTE.SELECT', noteId: 'Note-list' });
    ctx.send({ type: 'TASK.SELECT', taskId: 'Note-task' });
    const noteSub = ctx.follows.find(f => f.view === 'note' && !f.stopped && (f.args as { id?: string })?.id === 'Note-list')!;
    const taskSub = ctx.follows.find(f => f.view === 'note' && !f.stopped && (f.args as { id?: string })?.id === 'Note-task')!;
    expect(noteSub).toBeDefined();
    expect(taskSub).toBeDefined();

    ctx.send({ type: 'VIEW_WELCOME' });
    expect(ctx.read().at).toBe('welcome');
    expect(ctx.data().selectedTaskId).toBeNull();
    expect(ctx.data().selectedTask).toBeNull();
    expect(noteSub.stopped).toBe(true);
    expect(taskSub.stopped).toBe(true);
  } finally {
    ctx.cleanup();
  }
});

it('syncs currentNote and returns to welcome if a held server tree renamed or deleted it before createNote settled', async () => {
  const ctx = open('Note-parent', 'hello');
  try {
    ctx.send({ type: 'NOTE.REQUEST_DOCUMENT_INSERT', parentId: 'Note-parent', cursorPos: 5 });
    // Another window renames Note-parent while createNote is in flight
    ctx.pushTree([summary('Note-parent', 'Renamed Elsewhere')]);
    await ctx.end('CREATE_NOTE', { ok: true, value: { note: summary('Note-child', 'Untitled', 'Note-parent') } }, 0);
    expect(ctx.data().currentNote?.title).toBe('Renamed Elsewhere');

    // Another window deletes Note-parent while a second sub-doc insert is in flight
    ctx.send({ type: 'NOTE.REQUEST_DOCUMENT_INSERT', parentId: 'Note-parent', cursorPos: 6 });
    ctx.pushTree([]);
    await ctx.end('CREATE_NOTE', { ok: true, value: { note: summary('Note-child-2', 'Untitled', 'Note-parent') } }, 1);
    expect(ctx.read().at).toBe('welcome');
    expect(ctx.data().currentNoteId).toBeNull();
    expect(ctx.data().pendingSubDocumentInsert).toBeNull();

    // Regular NOTE.CREATE while the previously open note is deleted still opens the new note
    ctx.pushTree([summary('Note-old', 'Old')]);
    ctx.send({ type: 'NOTE.SELECT', noteId: 'Note-old' });
    ctx.send({ type: 'NOTE.CREATE', title: 'Brand New' });
    ctx.pushTree([]);
    await ctx.end('CREATE_NOTE', { ok: true, value: { note: summary('Note-new', 'Brand New') } }, 2);
    expect(ctx.read().at).toBe('editor');
    expect(ctx.data().currentNoteId).toBe('Note-new');
  } finally {
    ctx.cleanup();
  }
});

it('rolls back only the refused note content without clobbering an earlier succeeded write on another note', async () => {
  const ctx = start();
  try {
    ctx.pushTree([summary('Note-a'), summary('Note-b')]);
    ctx.send({ type: 'NOTE.SELECT', noteId: 'Note-a' });
    ctx.pushNote('Note-a', full('Note-a', 'A old'));
    ctx.send({ type: 'NOTE.UPDATE_CONTENT', noteId: 'Note-a', content: 'A new' });

    // Switch to Note-b before Note-a's write settles
    ctx.send({ type: 'NOTE.SELECT', noteId: 'Note-b' });
    ctx.pushNote('Note-b', full('Note-b', 'B old'));
    ctx.send({ type: 'NOTE.UPDATE_CONTENT', noteId: 'Note-b', content: 'B broken' });

    // Note-a succeeds; Note-b is refused
    await ctx.end('UPDATE_NOTE', { ok: true, value: undefined }, 0);
    await ctx.end('UPDATE_NOTE', { ok: false, failure: { kind: 'failed', message: 'refused' } }, 1);

    expect(ctx.data().contents['Note-a'], 'succeeded write on Note-a must not be reverted to stale serverContents').toBe('A new');
    expect(ctx.data().contents['Note-b'], 'refused write on Note-b rolls back to authoritative content').toBe('B old');
  } finally {
    ctx.cleanup();
  }
});
