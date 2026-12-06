import type { OutcomeOf, Read, Value } from '@apackdev/state';
import type { OpenEntity } from '@apackdev/sdk/events';
import {
  canGoBack,
  canGoForward,
  createNavHistory,
  entityIs,
  freshKey,
  goBack,
  goForward,
  pushNavHistory,
  type NavHistory,
  type SurfaceChrome,
  type TrailClickEvent,
} from '@apackdev/sdk/fe';
import { Trash2 } from 'lucide-vue-next';
import type { EARS } from '#generated/ears.ts';
import { state, type PackNet } from '#generated/state.ts';
import type { NoteDTO, NoteSummary, RecentNote } from '#generated/types.ts';
import type { Contract, NotesContext, NotesInboxEvent } from './contract.ts';

export const id = 'notes' as const;

type NotesAsks = PackNet['systems']['notes']['asks'];

type UIEvent =
  | { type: 'NOTE.SELECT'; noteId: string }
  | NotesInboxEvent
  | { type: 'NOTE.CREATE'; parentId?: string; title?: string; content?: string; displayOrder?: number }
  | { type: 'NOTE.CREATE_TASKLIST'; parentId?: string }
  | { type: 'NOTE.DELETE'; noteId: string }
  | { type: 'NOTE.SOFT_DELETE'; noteId: string }
  | { type: 'NOTE.RESTORE'; noteId: string }
  | { type: 'NOTE.UPDATE_CONTENT'; noteId: string; content: string }
  | { type: 'NOTE.UPDATE_TITLE'; noteId: string; title: string }
  | { type: 'NOTE.UPDATE_ICON'; noteId: string; icon: string | null }
  | { type: 'NOTE.TOGGLE_EXPAND'; nodeId: string }
  | { type: 'NOTE.LINK_CLICKED'; noteId: string }
  | { type: 'NOTE.REQUEST_DOCUMENT_INSERT'; parentId: string; cursorPos: number }
  | { type: 'NOTE.TOGGLE_SELECT'; noteId: string }
  | { type: 'NOTE.RANGE_SELECT'; noteIds: string[] }
  | { type: 'NOTE.CLEAR_SELECTION' }
  | { type: 'NOTE.MOVE'; noteIds: string[]; newParentId: string | null }
  | { type: 'NOTE.REORDER'; noteId: string; newParentId: string | null; newIndex: number }
  | { type: 'TASK.SELECT'; taskId: string }
  | { type: 'TASK.DESELECT' }
  | { type: 'TASK.CREATE'; parentId: string }
  | { type: 'TASK.DELETE'; taskId: string }
  | { type: 'TASK.TOGGLE_COMPLETE'; taskId: string }
  | { type: 'TASK.UPDATE_CONTENT'; taskId: string; content: string }
  | { type: 'TASK.UPDATE_TITLE'; taskId: string; title: string }
  | { type: 'TASK.TOGGLE_SHOW_COMPLETED' }
  | { type: 'TASK.TOGGLE_HIDE_COMPLETED_CHILDREN'; nodeId: string }
  | { type: 'TASK.TOGGLE_EXPAND'; nodeId: string }
  | { type: 'NOTE.TOGGLE_FAVORITE'; noteId: string }
  | { type: 'VIEW_WELCOME' }
  | { type: 'NOTE.SHOW_TRASH' }
  | { type: 'NOTE.HIDE_TRASH' }
  | { type: 'NOTE.PERMANENTLY_DELETE'; noteId: string }
  | { type: 'NOTE.EMPTY_TRASH' }
  | { type: 'NOTE.SAVE_SCROLL'; noteId: string; scrollTop: number }
  | { type: 'NOTE.TOGGLE_PANEL_SEARCH' }
  | { type: 'NAVIGATE_BACK' }
  | { type: 'NAVIGATE_FORWARD' }
  /** The settings form's import and export, and the result of each no longer shown */
  | { type: 'NOTES.IMPORT'; directory: string }
  | { type: 'NOTES.FORGET_IMPORT' }
  | { type: 'NOTES.EXPORT'; directory: string; format: 'markdown' | 'json' }
  | { type: 'NOTES.FORGET_EXPORT' };

export type NotesEvents = OpenEntity | UIEvent | TrailClickEvent<string>;

type PendingSubDocumentInsert = { key: string; cursorPos: number; parentId: string };

type NotesData = Omit<NotesContext, 'pendingSubDocumentInsert'> & {
  pendingSubDocumentInsert: PendingSubDocumentInsert | null;
  /** Optimistic note write keys still unanswered; value is the target noteId for content writes or `true` otherwise. */
  pendingWrites: Record<string, string | true>;
  /** True if any write in the current batch was refused (rolls back optimistic edits when the batch empties). */
  writeRefused: boolean;
  /** Target note ids of refused content writes in the current batch. */
  refusedContentIds: string[];
  /** Latest authoritative `notes/tree` snapshot received from `follows.tree`. */
  serverTree: NoteSummary[] | undefined;
  /** True if `follows.tree` delivered an update while `pendingWrites` was non-empty. */
  heldTree: boolean;
  /** Latest authoritative `notes/note` content for active/pending notes received from `follows.openNote` / `follows.openTask`. */
  serverContents: Record<string, string>;
  /** Note ids whose `follows.openNote` / `follows.openTask` content arrived while `pendingWrites` was non-empty. */
  heldContentIds: string[];
  /** Welcome page recent & favorite notes followed while in `welcome`. */
  recentNotes: RecentNote[];
  favoriteNotes: RecentNote[];
  /** How the last import ended, until another folder is picked */
  imported: OutcomeOf<NotesAsks['IMPORT_NOTES']> | undefined;
  /** How the last export ended, until another is made */
  exported: OutcomeOf<NotesAsks['EXPORT_NOTES']> | undefined;
};

type NotesShape = {
  data: NotesData;
  calls: {
    createNote: { readonly each: NotesAsks['CREATE_NOTE']['args'] };
    updateNote: { readonly each: NotesAsks['UPDATE_NOTE']['args'] };
    deleteNote: { readonly each: NotesAsks['DELETE_NOTE']['args'] };
    softDeleteNote: { readonly each: NotesAsks['SOFT_DELETE_NOTE']['args'] };
    restoreNote: { readonly each: NotesAsks['RESTORE_NOTE']['args'] };
    moveNote: { readonly each: NotesAsks['MOVE_NOTE']['args'] };
    reorderNote: { readonly each: NotesAsks['REORDER_NOTE']['args'] };
    permanentlyDeleteNote: { readonly each: NotesAsks['PERMANENTLY_DELETE_NOTE']['args'] };
    emptyTrash: 'each';
    importNotes: { readonly single: NotesAsks['IMPORT_NOTES']['args'] };
    exportNotes: { readonly single: NotesAsks['EXPORT_NOTES']['args'] };
  };
  states: {
    welcome: {};
    editor: {};
  };
};

function findNearestTaskList(notes: readonly Read<NoteSummary>[], noteId: string): NoteSummary | null {
  let currentId: string | null = noteId;
  while (currentId) {
    const note = notes.find(n => n.id === currentId);
    if (!note || !note.parentId) return null;
    const parent = notes.find(n => n.id === note.parentId);
    if (!parent) return null;
    if (parent.noteType === 'tasklist') return parent;
    currentId = parent.id;
  }
  return null;
}

function getAncestorChain(notes: readonly Read<NoteSummary>[], noteId: string): NoteSummary[] {
  const chain: NoteSummary[] = [];
  let currentId: string | null = noteId;

  while (currentId) {
    const note = notes.find(n => n.id === currentId);
    if (!note || !note.parentId) break;
    const parent = notes.find(n => n.id === note.parentId);
    if (!parent) break;
    chain.unshift(parent);
    currentId = parent.id;
  }

  return chain;
}

/** `notes` with `note` in it once, whether or not the tree view has brought it already */
const withNote = (notes: readonly Read<NoteSummary>[], note: NoteSummary): NoteSummary[] =>
  (notes.some(n => n.id === note.id) ? [...notes] : [...notes, note]);

/** The open note and selected task as `notes` now holds them, so the copies follow the tree */
const followed = (data: Read<NotesData>, notes: NoteSummary[]) => ({
  notes,
  currentNote: data.currentNoteId ? notes.find(n => n.id === data.currentNoteId) ?? data.currentNote : null,
  selectedTask: data.selectedTaskId ? notes.find(n => n.id === data.selectedTaskId) ?? data.selectedTask : null,
});

function trackWrite(pending: Read<Record<string, string | true>>, key: string, contentNoteId?: string): Record<string, string | true> {
  return { ...pending, [key]: contentNoteId ?? true };
}

function hasPendingWrites(pending: Read<Record<string, string | true>>): boolean {
  return Object.keys(pending).length > 0;
}

function pruneServerContents(
  serverContents: Read<Record<string, string>>,
  currentNoteId: string | null,
  selectedTaskId: string | null,
): Record<string, string> {
  const next: Record<string, string> = {};
  if (currentNoteId && currentNoteId in serverContents) next[currentNoteId] = serverContents[currentNoteId];
  if (selectedTaskId && selectedTaskId in serverContents) next[selectedTaskId] = serverContents[selectedTaskId];
  return next;
}

function applyServerTree(data: Read<NotesData>, notes: readonly Read<NoteSummary>[]) {
  const list = notes as NoteSummary[];
  // The open note is gone — deleted here or in another window
  if (data.currentNoteId !== null && !list.some(n => n.id === data.currentNoteId)) {
    return {
      at: 'welcome' as const,
      data: {
        ...followed(data, list),
        serverTree: list,
        heldTree: false,
        currentNoteId: null,
        currentNote: null,
        selectedTaskId: null,
        selectedTask: null,
        navHistory: pushNavHistory(data.navHistory as NavHistory<string | null>, null),
      },
    };
  }
  const taskGone = data.selectedTaskId !== null && !list.some(n => n.id === data.selectedTaskId);
  return {
    data: {
      ...followed(data, list),
      ...(taskGone ? { selectedTaskId: null, selectedTask: null } : {}),
      serverTree: list,
      heldTree: false,
    },
  };
}

function applyOrHoldNoteContent(data: Read<NotesData>, noteId: string | null, note: Read<NoteDTO> | null) {
  if (!noteId || !note) return;
  const baseServer = hasPendingWrites(data.pendingWrites)
    ? data.serverContents
    : pruneServerContents(data.serverContents, data.currentNoteId, data.selectedTaskId);
  const serverContents = { ...baseServer, [noteId]: note.content };
  if (hasPendingWrites(data.pendingWrites)) {
    return {
      data: {
        serverContents,
        heldContentIds: data.heldContentIds.includes(noteId)
          ? [...data.heldContentIds]
          : [...data.heldContentIds, noteId],
      },
    };
  }
  return {
    data: {
      serverContents,
      contents: { ...data.contents, [noteId]: note.content },
    },
  };
}

function reconcileContentsAfterWrites(
  data: Read<NotesData>,
  refusedContentIds: readonly string[],
): Record<string, string> | undefined {
  const ids = new Set<string>(refusedContentIds);
  for (const noteId of data.heldContentIds) {
    if (noteId === data.currentNoteId || noteId === data.selectedTaskId) ids.add(noteId);
  }
  if (ids.size === 0) return undefined;
  let changed = false;
  const next = { ...data.contents };
  for (const noteId of ids) {
    if (noteId in data.serverContents) {
      next[noteId] = data.serverContents[noteId];
      changed = true;
    }
  }
  return changed ? next : undefined;
}

function settleNoteWrite(
  data: Read<NotesData>,
  key: string,
  outcome: { readonly ok: boolean },
) {
  if (!(key in data.pendingWrites)) return;
  const writeTarget = data.pendingWrites[key];
  const { [key]: _removed, ...remaining } = data.pendingWrites;
  const refused = data.writeRefused || !outcome.ok;
  const refusedContentIds = !outcome.ok && typeof writeTarget === 'string' && !data.refusedContentIds.includes(writeTarget)
    ? [...data.refusedContentIds, writeTarget]
    : [...data.refusedContentIds];
  if (hasPendingWrites(remaining)) {
    return {
      data: {
        pendingWrites: remaining,
        writeRefused: refused,
        refusedContentIds,
      },
    };
  }
  const nextContents = reconcileContentsAfterWrites(data, refusedContentIds);
  if ((data.heldTree || refused) && data.serverTree !== undefined) {
    const applied = applyServerTree(data, data.serverTree);
    const nextCurrentId = 'currentNoteId' in applied.data ? applied.data.currentNoteId : data.currentNoteId;
    const nextTaskId = 'selectedTaskId' in applied.data ? applied.data.selectedTaskId : data.selectedTaskId;
    return {
      ...('at' in applied ? { at: applied.at } : {}),
      data: {
        ...applied.data,
        ...(nextContents ? { contents: nextContents } : {}),
        serverContents: pruneServerContents(data.serverContents, nextCurrentId ?? null, nextTaskId ?? null),
        pendingWrites: remaining,
        writeRefused: false,
        refusedContentIds: [],
        heldContentIds: [],
      },
    };
  }
  return {
    data: {
      ...(nextContents ? { contents: nextContents } : {}),
      serverContents: pruneServerContents(data.serverContents, data.currentNoteId, data.selectedTaskId),
      pendingWrites: remaining,
      writeRefused: false,
      refusedContentIds: [],
      heldTree: false,
      heldContentIds: [],
    },
  };
}

function selectNoteData(data: Read<NotesData>, noteId: string, isHistoryNav = false): Partial<NotesData> {
  const note = data.notes.find(n => n.id === noteId) || null;
  const nav = data.navHistory as NavHistory<string | null>;

  // If selecting a note inside a tasklist, open the tasklist with this note selected
  if (note && note.noteType !== 'tasklist') {
    const taskList = findNearestTaskList(data.notes, noteId);
    if (taskList) {
      const ancestorIds = getAncestorChain(data.notes, taskList.id).map(n => n.id);
      const taskAncestors = getAncestorChain(data.notes, noteId);
      const taskListIndex = taskAncestors.findIndex(a => a.id === taskList.id);
      const intermediateIds = taskAncestors.slice(taskListIndex + 1).map(a => a.id);
      return {
        currentNoteId: taskList.id,
        currentNote: taskList,
        viewedNoteId: noteId,
        selectedNoteIds: [],
        selectedTaskId: noteId,
        selectedTask: note,
        pendingSubDocumentInsert: null,
        lastSubDocumentInsertChildId: null,
        expandedNodeIds: [...new Set([...data.expandedNodeIds, ...ancestorIds])],
        taskExpandedNodeIds: [...new Set([...data.taskExpandedNodeIds, ...intermediateIds, taskList.id])],
        ...(!isHistoryNav ? { navHistory: pushNavHistory(nav, taskList.id) } : {}),
      };
    }
  }

  const ancestorIds = getAncestorChain(data.notes, noteId).map(n => n.id);
  return {
    currentNoteId: noteId,
    currentNote: note,
    viewedNoteId: noteId,
    selectedNoteIds: [],
    selectedTaskId: null,
    selectedTask: null,
    pendingSubDocumentInsert: null,
    lastSubDocumentInsertChildId: null,
    expandedNodeIds: [...new Set([...data.expandedNodeIds, ...ancestorIds, noteId])],
    ...(!isHistoryNav ? { navHistory: pushNavHistory(nav, noteId) } : {}),
  };
}

function openNoteData(data: Read<NotesData>, noteId: string): Partial<NotesData> {
  const note = data.notes.find(n => n.id === noteId) || null;
  const ancestorIds = getAncestorChain(data.notes, noteId).map(n => n.id);
  return {
    currentNoteId: noteId,
    currentNote: note,
    viewedNoteId: noteId,
    selectedNoteIds: [],
    selectedTaskId: null,
    selectedTask: null,
    pendingSubDocumentInsert: null,
    lastSubDocumentInsertChildId: null,
    expandedNodeIds: [...new Set([...data.expandedNodeIds, ...ancestorIds, noteId])],
    navHistory: pushNavHistory(data.navHistory as NavHistory<string | null>, noteId),
  };
}

export const notesChrome: SurfaceChrome<Value<NotesShape>> = {
  default: { label: 'Notes', target: 'welcome' },
  states: {
    welcome: {
      breadcrumb: { label: 'Notes', target: 'welcome' },
    },
    editor: {
      breadcrumb: ({ data }) => {
        if (!data.currentNoteId || !data.currentNote) return [];
        const ancestors = getAncestorChain(data.notes, data.currentNoteId);
        const crumbs = [
          ...ancestors.map(a => ({ label: (a.icon ? a.icon + ' ' : '') + a.title, target: 'editor', info: a.id })),
          { label: (data.currentNote.icon ? data.currentNote.icon + ' ' : '') + data.currentNote.title, target: 'editor', info: data.currentNoteId },
        ];
        if (data.selectedTask) {
          // Build full path from tasklist to selected task (including intermediate parent tasks)
          const taskAncestors = getAncestorChain(data.notes, data.selectedTask.id);
          const taskListIndex = taskAncestors.findIndex(a => a.id === data.currentNoteId);
          const intermediates = taskAncestors.slice(taskListIndex + 1);
          for (const t of intermediates) {
            crumbs.push({ label: (t.icon ? t.icon + ' ' : '') + t.title, target: 'editor', info: t.id });
          }
          crumbs.push({
            label: (data.selectedTask.icon ? data.selectedTask.icon + ' ' : '') + data.selectedTask.title,
            target: 'editor',
            info: data.selectedTask.id,
          });
        }
        return crumbs;
      },
      menu: ({ data }) => {
        const deleteId = data.selectedTaskId ?? data.currentNoteId;
        if (!deleteId) return [];
        const deleteTitle = (data.selectedTask ?? data.currentNote)?.title || 'this note';
        return [
          {
            label: 'Delete Note',
            icon: Trash2,
            iconColor: 'text-red-400',
            event: { type: 'NOTE.DELETE' as const, noteId: deleteId },
            confirm: `Are you sure you want to delete "${deleteTitle}"?`,
          },
        ];
      },
    },
  },
};

const notesState = state<NotesShape, NotesEvents>()({
  initial: 'welcome',
  data: {
    notes: [],
    contents: {},
    pendingWrites: {},
    writeRefused: false,
    refusedContentIds: [],
    serverTree: undefined,
    heldTree: false,
    serverContents: {},
    heldContentIds: [],
    recentNotes: [],
    favoriteNotes: [],
    createdNoteId: null,
    currentNoteId: null,
    currentNote: null,
    expandedNodeIds: [],
    taskExpandedNodeIds: [],
    pendingSubDocumentInsert: null,
    lastSubDocumentInsertChildId: null,
    selectedNoteIds: [],
    selectedTaskId: null,
    selectedTask: null,
    showTrash: false,
    noteScrollPositions: {},
    panelSearchActive: false,
    navHistory: createNavHistory<string | null>(null),
    viewedNoteId: null,
    imported: undefined,
    exported: undefined,
  },
  follows: (follow) => ({
    tree: follow('notes', 'tree', {
      updated: (update, { data }) => {
        if (!update.ok) return;
        const notes = update.value;
        if (hasPendingWrites(data.pendingWrites)) {
          return { data: { serverTree: notes, heldTree: true } };
        }
        return applyServerTree(data, notes);
      },
    }),
  }),
  calls: ({ single, each }) => ({
    createNote: each('notes', 'CREATE_NOTE', {
      args: (_key, input) => input,
      done: (outcome, { key, data, snapshot, tell }) => {
        const matchesPendingInsert = data.pendingSubDocumentInsert?.key === key;
        if (!outcome.ok || !outcome.value.note) {
          const settled = settleNoteWrite(data, key, { ok: false });
          if (!settled) {
            return matchesPendingInsert
              ? { data: { pendingSubDocumentInsert: null, lastSubDocumentInsertChildId: null } }
              : undefined;
          }
          return {
            ...('at' in settled ? { at: settled.at } : {}),
            data: {
              ...settled.data,
              ...(matchesPendingInsert ? { pendingSubDocumentInsert: null, lastSubDocumentInsertChildId: null } : {}),
            },
          };
        }
        const note = outcome.value.note;
        const { [key]: _removed, ...remaining } = data.pendingWrites;
        const writesDone = !hasPendingWrites(remaining);
        const reconciledFromServer = writesDone && (data.heldTree || data.writeRefused) && data.serverTree !== undefined;
        const baseNotes = reconciledFromServer ? data.serverTree! : data.notes;
        const updatedNotes = withNote(baseNotes, note);
        const nextContents = writesDone ? reconcileContentsAfterWrites(data, data.refusedContentIds) : undefined;
        const writePatch = {
          pendingWrites: remaining,
          ...(nextContents ? { contents: nextContents } : {}),
          ...(writesDone ? { writeRefused: false, refusedContentIds: [], heldTree: false, heldContentIds: [] } : {}),
        };
        const finalizeServerContents = (currentNoteId: string | null, selectedTaskId: string | null) =>
          (writesDone ? { serverContents: pruneServerContents(data.serverContents, currentNoteId, selectedTaskId) } : {});

        if (snapshot.at === 'welcome') {
          const taskList = findNearestTaskList(updatedNotes, note.id);
          if (taskList) {
            const ancestorIds = getAncestorChain(updatedNotes, taskList.id).map(n => n.id);
            tell(id, { type: 'VIEW_NOTE', id: note.id });
            return {
              at: 'editor',
              data: {
                ...writePatch,
                ...finalizeServerContents(taskList.id, note.id),
                notes: updatedNotes,
                currentNoteId: taskList.id,
                currentNote: taskList,
                viewedNoteId: note.id,
                createdNoteId: note.id,
                selectedTaskId: note.id,
                selectedTask: note,
                taskExpandedNodeIds: [...new Set([...data.taskExpandedNodeIds, ...ancestorIds, taskList.id])],
              },
            };
          }
          const ancestorIds = getAncestorChain(updatedNotes, note.id).map(n => n.id);
          return {
            at: 'editor',
            data: {
              ...writePatch,
              ...finalizeServerContents(note.id, null),
              notes: updatedNotes,
              createdNoteId: note.id,
              currentNoteId: note.id,
              currentNote: note,
              selectedTaskId: null,
              selectedTask: null,
              expandedNodeIds: [...new Set([...data.expandedNodeIds, ...ancestorIds])],
              navHistory: pushNavHistory(data.navHistory as NavHistory<string | null>, note.id),
            },
          };
        }

        // In editor state
        if (matchesPendingInsert) {
          // If a held server tree deleted the open note while inserting a sub-document, return to welcome
          if (reconciledFromServer && data.currentNoteId !== null && !updatedNotes.some(n => n.id === data.currentNoteId)) {
            const applied = applyServerTree(data, updatedNotes);
            return {
              ...('at' in applied ? { at: applied.at } : {}),
              data: {
                ...applied.data,
                ...writePatch,
                ...finalizeServerContents(null, null),
                pendingSubDocumentInsert: null,
                lastSubDocumentInsertChildId: null,
              },
            };
          }
          const pending = data.pendingSubDocumentInsert!;
          const validParentId = data.selectedTaskId ?? data.currentNoteId;
          const synced = reconciledFromServer ? followed(data, updatedNotes) : { notes: updatedNotes };
          if (!note.parentId || note.parentId !== pending.parentId || note.parentId !== validParentId) {
            return {
              data: {
                ...writePatch,
                ...finalizeServerContents(data.currentNoteId, data.selectedTaskId),
                ...synced,
                pendingSubDocumentInsert: null,
                lastSubDocumentInsertChildId: null,
              },
            };
          }
          return {
            data: {
              ...writePatch,
              ...finalizeServerContents(data.currentNoteId, data.selectedTaskId),
              ...synced,
              pendingSubDocumentInsert: null,
              lastSubDocumentInsertChildId: note.id,
            },
          };
        }

        // If the new note's parent is the current tasklist, add to list but don't navigate
        const nearestTaskList = findNearestTaskList(updatedNotes, note.id);
        if (data.currentNote?.noteType === 'tasklist' && nearestTaskList?.id === data.currentNoteId) {
          const taskAncestors = getAncestorChain(updatedNotes, note.id);
          const taskListIndex = taskAncestors.findIndex(a => a.id === data.currentNoteId);
          const intermediateIds = taskAncestors.slice(taskListIndex + 1).map(a => a.id);
          const synced = reconciledFromServer ? followed(data, updatedNotes) : { notes: updatedNotes };
          return {
            data: {
              ...writePatch,
              ...finalizeServerContents(data.currentNoteId, note.id),
              ...synced,
              createdNoteId: note.id,
              selectedTaskId: note.id,
              selectedTask: note,
              taskExpandedNodeIds: [...new Set([...data.taskExpandedNodeIds, ...intermediateIds, ...(data.currentNoteId ? [data.currentNoteId] : [])])],
            },
          };
        }

        // Note created for a tasklist that isn't currently viewed — navigate to it
        if (nearestTaskList) {
          const ancestorIds = getAncestorChain(updatedNotes, nearestTaskList.id).map(n => n.id);
          const taskAncestors = getAncestorChain(updatedNotes, note.id);
          const taskListIndex = taskAncestors.findIndex(a => a.id === nearestTaskList.id);
          const intermediateIds = taskAncestors.slice(taskListIndex + 1).map(a => a.id);
          tell(id, { type: 'VIEW_NOTE', id: note.id });
          return {
            data: {
              ...writePatch,
              ...finalizeServerContents(nearestTaskList.id, note.id),
              notes: updatedNotes,
              currentNoteId: nearestTaskList.id,
              currentNote: nearestTaskList,
              viewedNoteId: note.id,
              createdNoteId: note.id,
              selectedTaskId: note.id,
              selectedTask: note,
              taskExpandedNodeIds: [...new Set([...data.taskExpandedNodeIds, ...ancestorIds, ...intermediateIds, nearestTaskList.id])],
            },
          };
        }

        const ancestorIds = getAncestorChain(updatedNotes, note.id).map(n => n.id);
        return {
          data: {
            ...writePatch,
            ...finalizeServerContents(note.id, null),
            notes: updatedNotes,
            createdNoteId: note.id,
            currentNoteId: note.id,
            currentNote: note,
            selectedTaskId: null,
            selectedTask: null,
            expandedNodeIds: [...new Set([...data.expandedNodeIds, ...ancestorIds])],
            navHistory: pushNavHistory(data.navHistory as NavHistory<string | null>, note.id),
          },
        };
      },
    }),
    updateNote: each('notes', 'UPDATE_NOTE', {
      args: (_key, input) => input,
      done: (outcome, { key, data }) => settleNoteWrite(data, key, outcome),
    }),
    deleteNote: each('notes', 'DELETE_NOTE', {
      args: (_key, input) => input,
      done: (outcome, { key, data }) => settleNoteWrite(data, key, outcome),
    }),
    softDeleteNote: each('notes', 'SOFT_DELETE_NOTE', {
      args: (_key, input) => input,
      done: (outcome, { key, data }) => settleNoteWrite(data, key, outcome),
    }),
    restoreNote: each('notes', 'RESTORE_NOTE', {
      args: (_key, input) => input,
      done: (outcome, { key, data }) => settleNoteWrite(data, key, outcome),
    }),
    moveNote: each('notes', 'MOVE_NOTE', {
      args: (_key, input) => input,
      done: (outcome, { key, data }) => settleNoteWrite(data, key, outcome),
    }),
    reorderNote: each('notes', 'REORDER_NOTE', {
      args: (_key, input) => input,
      done: (outcome, { key, data }) => settleNoteWrite(data, key, outcome),
    }),
    permanentlyDeleteNote: each('notes', 'PERMANENTLY_DELETE_NOTE', {
      args: (_key, input) => input,
      done: (outcome, { key, data }) => settleNoteWrite(data, key, outcome),
    }),
    emptyTrash: each('notes', 'EMPTY_TRASH', {
      done: (outcome, { key, data }) => settleNoteWrite(data, key, outcome),
    }),
    importNotes: single('notes', 'IMPORT_NOTES', {
      done: (outcome) => ({ data: { imported: outcome } }),
    }),
    exportNotes: single('notes', 'EXPORT_NOTES', {
      done: (outcome) => ({ data: { exported: outcome } }),
    }),
  }),
  on: {
    OPEN_ENTITY: (event, { data, tell }) => {
      if (!entityIs<Contract['opens']>({ event }, { entity: 'Note' })) return;
      tell(id, { type: 'VIEW_NOTE', id: event.id });
      return { at: 'editor', data: openNoteData(data, event.id) };
    },
    // The settings form's import and export
    'NOTES.IMPORT': (event, { call, cancel }) => {
      cancel('importNotes');
      call('importNotes', { directory: event.directory });
      return { data: { imported: undefined } };
    },
    'NOTES.FORGET_IMPORT': () => ({ data: { imported: undefined } }),
    'NOTES.EXPORT': (event, { call, cancel }) => {
      cancel('exportNotes');
      call('exportNotes', { directory: event.directory, format: event.format });
      return { data: { exported: undefined } };
    },
    'NOTES.FORGET_EXPORT': () => ({ data: { exported: undefined } }),
    'NOTE.SOFT_DELETE': (event, { data, call }) => {
      const key = freshKey();
      call('softDeleteNote', key, { id: event.noteId });
      return { data: { pendingWrites: trackWrite(data.pendingWrites, key) } };
    },
    'NOTE.RESTORE': (event, { data, call }) => {
      const key = freshKey();
      call('restoreNote', key, { id: event.noteId });
      return { data: { pendingWrites: trackWrite(data.pendingWrites, key) } };
    },
    'NOTE.TOGGLE_EXPAND': (event, { data }) => {
      const isExpanded = data.expandedNodeIds.includes(event.nodeId);
      return {
        data: {
          expandedNodeIds: isExpanded
            ? data.expandedNodeIds.filter(each => each !== event.nodeId)
            : [...data.expandedNodeIds, event.nodeId],
        },
      };
    },
    'TASK.TOGGLE_EXPAND': (event, { data }) => {
      const isExpanded = data.taskExpandedNodeIds.includes(event.nodeId);
      return {
        data: {
          taskExpandedNodeIds: isExpanded
            ? data.taskExpandedNodeIds.filter(each => each !== event.nodeId)
            : [...data.taskExpandedNodeIds, event.nodeId],
        },
      };
    },
    'NOTE.TOGGLE_SELECT': (event, { data }) => {
      const exists = data.selectedNoteIds.includes(event.noteId);
      return {
        data: {
          selectedNoteIds: exists
            ? data.selectedNoteIds.filter(each => each !== event.noteId)
            : [...data.selectedNoteIds, event.noteId],
        },
      };
    },
    'NOTE.RANGE_SELECT': (event) => ({ data: { selectedNoteIds: event.noteIds } }),
    'NOTE.CLEAR_SELECTION': () => ({ data: { selectedNoteIds: [] } }),
    'NOTE.MOVE': (event, { data, call }) => {
      const key = freshKey();
      call('moveNote', key, { ids: event.noteIds, newParentId: event.newParentId });
      return { data: { pendingWrites: trackWrite(data.pendingWrites, key), selectedNoteIds: [] } };
    },
    'NOTE.REORDER': (event, { data, call }) => {
      const key = freshKey();
      call('reorderNote', key, { id: event.noteId, newParentId: event.newParentId, newIndex: event.newIndex });
      return { data: { pendingWrites: trackWrite(data.pendingWrites, key), selectedNoteIds: [] } };
    },
    'NOTE.UPDATE_CONTENT': (event, { data, call }) => {
      const key = freshKey();
      call('updateNote', key, { id: event.noteId, content: event.content });
      return {
        data: {
          contents: { ...data.contents, [event.noteId]: event.content },
          pendingWrites: trackWrite(data.pendingWrites, key, event.noteId),
        },
      };
    },
    'NOTE.UPDATE_TITLE': (event, { data, call }) => {
      const key = freshKey();
      call('updateNote', key, { id: event.noteId, title: event.title });
      return {
        data: {
          notes: data.notes.map(n => (n.id === event.noteId ? { ...n, title: event.title } : n)),
          currentNote: data.currentNoteId === event.noteId && data.currentNote
            ? { ...data.currentNote, title: event.title }
            : data.currentNote,
          pendingWrites: trackWrite(data.pendingWrites, key),
        },
      };
    },
    'NOTE.UPDATE_ICON': (event, { data, call }) => {
      const key = freshKey();
      call('updateNote', key, { id: event.noteId, icon: event.icon });
      return {
        data: {
          notes: data.notes.map(n => (n.id === event.noteId ? { ...n, icon: event.icon } : n)),
          currentNote: data.currentNoteId === event.noteId && data.currentNote
            ? { ...data.currentNote, icon: event.icon }
            : data.currentNote,
          pendingWrites: trackWrite(data.pendingWrites, key),
        },
      };
    },
    'NOTE.TOGGLE_FAVORITE': (event, { data, call }) => {
      const existing = data.notes.find(n => n.id === event.noteId);
      const newFavorite = !existing?.favorite;
      let pendingWrites = data.pendingWrites as Record<string, string | true>;
      if (existing) {
        const key = freshKey();
        call('updateNote', key, { id: event.noteId, favorite: newFavorite });
        pendingWrites = trackWrite(pendingWrites, key);
      }
      return {
        data: {
          notes: data.notes.map(n => (n.id === event.noteId ? { ...n, favorite: newFavorite } : n)),
          currentNote: data.currentNoteId === event.noteId && data.currentNote
            ? { ...data.currentNote, favorite: newFavorite }
            : data.currentNote,
          selectedTask: data.selectedTaskId === event.noteId && data.selectedTask
            ? { ...data.selectedTask, favorite: newFavorite }
            : data.selectedTask,
          pendingWrites,
        },
      };
    },
    'TASK.SELECT': (event, { data }) => ({
      data: {
        selectedTaskId: event.taskId,
        selectedTask: data.notes.find(n => n.id === event.taskId) || null,
      },
    }),
    'TASK.DESELECT': () => ({ data: { selectedTaskId: null, selectedTask: null } }),
    'TASK.TOGGLE_COMPLETE': (event, { data, call }) => {
      const task = data.notes.find(n => n.id === event.taskId);
      if (!task) return;
      const key = freshKey();
      call('updateNote', key, { id: event.taskId, completed: !task.completed });
      return { data: { pendingWrites: trackWrite(data.pendingWrites, key) } };
    },
    'TASK.UPDATE_CONTENT': (event, { data, call }) => {
      const key = freshKey();
      call('updateNote', key, { id: event.taskId, content: event.content });
      return {
        data: {
          contents: { ...data.contents, [event.taskId]: event.content },
          pendingWrites: trackWrite(data.pendingWrites, key, event.taskId),
        },
      };
    },
    'TASK.UPDATE_TITLE': (event, { data, call }) => {
      const key = freshKey();
      call('updateNote', key, { id: event.taskId, title: event.title });
      return {
        data: {
          notes: data.notes.map(n => (n.id === event.taskId ? { ...n, title: event.title } : n)),
          selectedTask: data.selectedTaskId === event.taskId && data.selectedTask
            ? { ...data.selectedTask, title: event.title }
            : data.selectedTask,
          pendingWrites: trackWrite(data.pendingWrites, key),
        },
      };
    },
    'TASK.DELETE': (event, { data, call }) => {
      const key = freshKey();
      call('deleteNote', key, { id: event.taskId });
      return { data: { pendingWrites: trackWrite(data.pendingWrites, key) } };
    },
    'TASK.TOGGLE_SHOW_COMPLETED': (_event, { data, call }) => {
      if (!data.currentNoteId) return;
      const note = data.notes.find(n => n.id === data.currentNoteId);
      if (!note) return;
      const key = freshKey();
      call('updateNote', key, { id: data.currentNoteId, hideCompletedChildren: !note.hideCompletedChildren });
      return { data: { pendingWrites: trackWrite(data.pendingWrites, key) } };
    },
    'TASK.TOGGLE_HIDE_COMPLETED_CHILDREN': (event, { data, call }) => {
      const note = data.notes.find(n => n.id === event.nodeId);
      if (!note) return;
      const key = freshKey();
      call('updateNote', key, { id: event.nodeId, hideCompletedChildren: !note.hideCompletedChildren });
      return { data: { pendingWrites: trackWrite(data.pendingWrites, key) } };
    },
    'NOTE.SHOW_TRASH': () => ({ data: { showTrash: true } }),
    'NOTE.HIDE_TRASH': () => ({ data: { showTrash: false } }),
    'NOTE.PERMANENTLY_DELETE': (event, { data, call }) => {
      const key = freshKey();
      call('permanentlyDeleteNote', key, { id: event.noteId });
      return { data: { pendingWrites: trackWrite(data.pendingWrites, key) } };
    },
    'NOTE.EMPTY_TRASH': (_event, { data, call }) => {
      const key = freshKey();
      call('emptyTrash', key);
      return { data: { pendingWrites: trackWrite(data.pendingWrites, key) } };
    },
    'NOTE.SAVE_SCROLL': (event, { data }) => ({
      data: { noteScrollPositions: { ...data.noteScrollPositions, [event.noteId]: event.scrollTop } },
    }),
    'NOTE.TOGGLE_PANEL_SEARCH': (_event, { data }) => ({ data: { panelSearchActive: !data.panelSearchActive } }),
    NAVIGATE_BACK: (_event, { data }) => {
      const nav = data.navHistory as NavHistory<string | null>;
      if (!canGoBack(nav)) return;
      const target = nav.stack[nav.index - 1];
      if (target === null) {
        const result = goBack(nav)!;
        return {
          at: 'welcome',
          data: { navHistory: result.history, currentNoteId: null, currentNote: null, selectedTaskId: null, selectedTask: null },
        };
      }
      if (data.notes.some(n => n.id === target)) {
        const result = goBack(nav)!;
        const note = data.notes.find(n => n.id === result.entry) || null;
        return {
          at: 'editor',
          data: {
            navHistory: result.history,
            currentNoteId: result.entry,
            currentNote: note,
            selectedTaskId: null,
            selectedTask: null,
          },
        };
      }
    },
    NAVIGATE_FORWARD: (_event, { data }) => {
      const nav = data.navHistory as NavHistory<string | null>;
      if (!canGoForward(nav)) return;
      const target = nav.stack[nav.index + 1];
      if (target === null) {
        const result = goForward(nav)!;
        return {
          at: 'welcome',
          data: { navHistory: result.history, currentNoteId: null, currentNote: null, selectedTaskId: null, selectedTask: null },
        };
      }
      if (data.notes.some(n => n.id === target)) {
        const result = goForward(nav)!;
        const note = data.notes.find(n => n.id === result.entry) || null;
        return {
          at: 'editor',
          data: {
            navHistory: result.history,
            currentNoteId: result.entry,
            currentNote: note,
            selectedTaskId: null,
            selectedTask: null,
          },
        };
      }
    },
    TRAIL_CLICK: (event, { data, tell }) => {
      if (event.target === 'welcome') {
        return {
          at: 'welcome',
          data: {
            currentNoteId: null,
            currentNote: null,
            selectedTaskId: null,
            selectedTask: null,
            navHistory: pushNavHistory(data.navHistory as NavHistory<string | null>, null),
          },
        };
      }
      if (event.target === 'editor') {
        const noteId = event.info;
        if (!noteId) {
          const fallback = data.viewedNoteId ?? data.currentNoteId;
          if (fallback) tell(id, { type: 'VIEW_NOTE', id: fallback });
          return { at: 'editor' };
        }
        const note = data.notes.find(n => n.id === noteId) || null;
        tell(id, { type: 'VIEW_NOTE', id: noteId });

        if (note?.noteType === 'task') {
          const taskList = findNearestTaskList(data.notes, noteId);
          if (taskList) {
            return {
              at: 'editor',
              data: {
                currentNoteId: taskList.id,
                currentNote: taskList,
                viewedNoteId: noteId,
                selectedTaskId: noteId,
                selectedTask: note,
                navHistory: pushNavHistory(data.navHistory as NavHistory<string | null>, taskList.id),
              },
            };
          }
        }

        return {
          at: 'editor',
          data: {
            currentNoteId: noteId,
            currentNote: note,
            viewedNoteId: noteId,
            selectedTaskId: null,
            selectedTask: null,
            navHistory: pushNavHistory(data.navHistory as NavHistory<string | null>, noteId),
          },
        };
      }
    },
  },
  states: {
    welcome: {
      follows: (follow) => ({
        recent: follow('notes', 'recent', {
          args: () => ({ limit: 20 }),
          updated: (update) => (
            update.ok
              ? { data: { recentNotes: update.value.recent, favoriteNotes: update.value.favorites } }
              : undefined
          ),
        }),
      }),
      on: {
        'NOTE.CREATE': (event, { data, call }) => {
          const key = freshKey();
          call('createNote', key, {
            title: event.title ?? 'Untitled',
            content: event.content,
            parentId: event.parentId,
            displayOrder: event.displayOrder,
          });
          return { data: { pendingWrites: trackWrite(data.pendingWrites, key) } };
        },
        'NOTE.CREATE_TASKLIST': (event, { data, call }) => {
          const key = freshKey();
          call('createNote', key, {
            title: 'Untitled',
            noteType: 'tasklist',
            parentId: event.parentId,
          });
          return { data: { pendingWrites: trackWrite(data.pendingWrites, key) } };
        },
        'TASK.CREATE': (event, { data, call }) => {
          const key = freshKey();
          call('createNote', key, {
            title: 'Untitled',
            parentId: event.parentId,
            skipContentSync: true,
            noteType: 'task',
          });
          return { data: { pendingWrites: trackWrite(data.pendingWrites, key) } };
        },
        'NOTE.SELECT': (event, { data, tell }) => {
          tell(id, { type: 'VIEW_NOTE', id: event.noteId });
          return { at: 'editor', data: selectNoteData(data, event.noteId, '_historyNav' in event) };
        },
        'NOTE.OPEN': (event, { data, tell }) => {
          tell(id, { type: 'VIEW_NOTE', id: event.noteId });
          return { at: 'editor', data: openNoteData(data, event.noteId) };
        },
        'NOTE.DELETE': (event, { data, call }) => {
          const key = freshKey();
          call('deleteNote', key, { id: event.noteId });
          return { data: { pendingWrites: trackWrite(data.pendingWrites, key) } };
        },
      },
    },
    editor: {
      follows: (follow) => ({
        openNote: follow('notes', 'note', {
          from: ['currentNoteId'],
          args: ({ currentNoteId }) => (currentNoteId ? { id: currentNoteId as EARS.EntityId } : null),
          updated: (update, { data }) => (update.ok ? applyOrHoldNoteContent(data, data.currentNoteId, update.value) : undefined),
        }),
        openTask: follow('notes', 'note', {
          from: ['selectedTaskId'],
          args: ({ selectedTaskId }) => (selectedTaskId ? { id: selectedTaskId as EARS.EntityId } : null),
          updated: (update, { data }) => (update.ok ? applyOrHoldNoteContent(data, data.selectedTaskId, update.value) : undefined),
        }),
      }),
      on: {
        'NOTE.SELECT': (event, { data, tell }) => {
          tell(id, { type: 'VIEW_NOTE', id: event.noteId });
          return { data: selectNoteData(data, event.noteId, '_historyNav' in event) };
        },
        'NOTE.OPEN': (event, { data, tell }) => {
          tell(id, { type: 'VIEW_NOTE', id: event.noteId });
          return { data: openNoteData(data, event.noteId) };
        },
        'NOTE.CREATE': (event, { data, call }) => {
          const key = freshKey();
          call('createNote', key, {
            title: event.title ?? 'Untitled',
            content: event.content,
            parentId: event.parentId,
            displayOrder: event.displayOrder,
          });
          return { data: { pendingWrites: trackWrite(data.pendingWrites, key) } };
        },
        'NOTE.CREATE_TASKLIST': (event, { data, call }) => {
          const key = freshKey();
          call('createNote', key, {
            title: 'Untitled',
            noteType: 'tasklist',
            parentId: event.parentId,
          });
          return { data: { pendingWrites: trackWrite(data.pendingWrites, key) } };
        },
        'TASK.CREATE': (event, { data, call }) => {
          const key = freshKey();
          call('createNote', key, {
            title: 'Untitled',
            parentId: event.parentId,
            skipContentSync: true,
            noteType: 'task',
          });
          return { data: { pendingWrites: trackWrite(data.pendingWrites, key) } };
        },
        'NOTE.DELETE': (event, { data, call }) => {
          const key = freshKey();
          call('deleteNote', key, { id: event.noteId });
          return { data: { pendingWrites: trackWrite(data.pendingWrites, key) } };
        },
        'NOTE.LINK_CLICKED': (event, { data, tell }) => {
          tell(id, { type: 'VIEW_NOTE', id: event.noteId });
          return { data: selectNoteData(data, event.noteId, '_historyNav' in event) };
        },
        'NOTE.REQUEST_DOCUMENT_INSERT': (event, { data, call }) => {
          const key = freshKey();
          call('createNote', key, {
            title: 'Untitled',
            parentId: event.parentId,
            skipContentSync: true,
          });
          return {
            data: {
              pendingSubDocumentInsert: { key, cursorPos: event.cursorPos, parentId: event.parentId },
              lastSubDocumentInsertChildId: null,
              pendingWrites: trackWrite(data.pendingWrites, key),
            },
          };
        },
        VIEW_WELCOME: (_event, { data }) => ({
          at: 'welcome',
          data: {
            currentNoteId: null,
            currentNote: null,
            selectedTaskId: null,
            selectedTask: null,
            pendingSubDocumentInsert: null,
            lastSubDocumentInsertChildId: null,
            navHistory: pushNavHistory(data.navHistory as NavHistory<string | null>, null),
          },
        }),
      },
    },
  },
});

export default notesState;
