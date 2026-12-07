/**
 * Placing a pack's directory and taking it out, and repairing either when it was cut short.
 *
 * `packs/<id>/` is the record of what is installed, so a placement is a pair of renames in the packs
 * directory plus a change to the pack's row in `installed-packs.json`. Before its first rename, a placement
 * writes down what it is about to do — a **journal**, `.<id>.placing.json`, naming the directories it will use
 * and the row it is about to change — and it removes the journal only once every step is on disk. Each step
 * is synced before the next, so after a crash or a power loss a journal on disk means exactly one thing: the
 * placement was never answered for, and putting everything back is what the user was last told. Recovery
 * reads the journal and does that; it never infers what happened from directory names.
 *
 * The staging directories themselves (`.<id>.<installing|previous|retired>-<pid>-<hex>`, `replace-dir.ts`)
 * are named for their maker so a leftover no journal names can still be judged: a stale candidate or
 * retired tree is litter and is swept, and a previous build no journal names is reported and kept, since
 * nothing says whether it was ever replaced.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { PACK_ID_PATTERN } from '@apackdev/sdk/ids';
import { PACK_SNAPSHOT_FORMAT } from '@apackdev/pack-format';
import { readInstalledPacks, writeInstalledPacks, type PackRecord } from './installed.ts';
import { recordHostCompatibility } from './host-info.ts';
import { recordIsStale, sameWriter, type WriterRecord } from '../process-liveness.ts';
import { removeFileDurably, syncDirectory, syncTree } from '../durable-file.ts';
// The naming convention lives with the module that makes one of these directories; this is its reader
import { OWNED_STAGING_DIR, stagingDirName, type StagingKind } from '../replace-dir.ts';

/** What a placement writes before its first rename. Everything recovery needs to put it back. */
export interface PlacementJournal {
  id: string;
  operation: 'place' | 'remove';
  /** The candidate's staging name, before it is renamed to the pack's own; absent for a removal */
  candidate?: string;
  /** Where the incumbent is moved aside to, when there is one */
  previous?: string;
  /** What the incumbent is renamed to once the placement is accepted, before it is deleted */
  retired?: string;
  /**
   * The record whose row for this pack acceptance changes, relative to the packs directory (so a profile that
   * moves keeps its journal readable), and that row as it was: `null` when the pack had none.
   */
  record?: { file: string; row: PackRecord | null };
  writer: WriterRecord;
}

const JOURNAL = /^\.(.+)\.placing\.json$/;
const journalName = (id: string) => `.${id}.placing.json`;

/**
 * The journals this process is writing to, with the writer it signed each with. A journal on disk is this
 * process's only when it is in here and signed the same: a pid says nothing, the OS reuses them.
 */
const placing = new Map<string, WriterRecord>();

function readJournal(file: string): PlacementJournal {
  const journal = JSON.parse(fs.readFileSync(file, 'utf-8')) as PlacementJournal;
  if (!journal || !PACK_ID_PATTERN.test(journal.id) || path.basename(file) !== journalName(journal.id)) {
    throw new Error(`Unreadable placement journal ${file}`);
  }
  return journal;
}

/** Whether the process that wrote `journal` may still be working on it, so nothing else may touch its directories */
function journalIsLive(file: string, journal: PlacementJournal): boolean {
  if (sameWriter(journal.writer, placing.get(file) ?? null)) return true;
  // Another machine's pid means nothing here, so its placement can't be judged finished
  if (journal.writer.machine !== os.hostname()) return true;
  // This process holds no journal it didn't record, whatever pid one names
  if (journal.writer.pid === process.pid) return false;
  return !recordIsStale(file, journal.writer.pid);
}

/** Write the journal whole and synced, refusing when another placement of the pack has one. */
function beginPlacement(packsDir: string, journal: Omit<PlacementJournal, 'writer'>): string {
  const file = path.join(packsDir, journalName(journal.id));
  const writer: WriterRecord = { pid: process.pid, machine: os.hostname(), since: new Date().toISOString() };
  let fd: number;
  try { fd = fs.openSync(file, 'wx'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new Error(`Another install, update or removal of "${journal.id}" is in progress or was interrupted (${file}); `
      + 'an interrupted one is put back when apack next starts');
  }
  placing.set(file, writer);
  try {
    try {
      fs.writeSync(fd, JSON.stringify({ ...journal, writer } satisfies PlacementJournal));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    syncDirectory(packsDir);
  } catch (error) {
    // Nothing has moved yet, so the journal says nothing worth keeping
    placing.delete(file);
    fs.rmSync(file, { force: true });
    throw error;
  }
  return file;
}

/** The placement is answered for: forget it on disk first, then in memory. */
function endPlacement(file: string): void {
  removeFileDurably(file);
  placing.delete(file);
}

/** The pack's row in `file` as it is now, for the journal */
function journalRecord(packsDir: string, id: string, file: string | undefined): PlacementJournal['record'] {
  if (file === undefined) return undefined;
  return { file: path.relative(packsDir, file), row: readInstalledPacks(file, { strict: true }).find(row => row.id === id) ?? null };
}

/** Delete a tree that nothing answers for any more; a failure leaves litter that recovery sweeps */
function discard(dir: string): void {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* swept at the next boot */ }
}

export interface PlacementOptions {
  /** The record acceptance changes this pack's row in, so an interrupted placement can put the row back */
  recordFile?: string;
  /**
   * Decide on the candidate at its final path, with the incumbent kept aside; throw to refuse, which puts the
   * incumbent and the pack's row in `recordFile` back. Synchronous, and the rollback undoes nothing else it did.
   * A rollback that fails keeps the journal, so the next boot finishes it.
   */
  accept?: () => undefined;
}

/**
 * Put the verified candidate `candidate` (a directory in `packsDir`) at `packs/<id>`, durably.
 *
 * In order, each step on disk before the next: the candidate's files, the journal, the incumbent moved aside
 * and the candidate renamed into place, acceptance (which writes the record), the incumbent renamed retired,
 * and the journal removed. Only then does it return, so a caller answering for the install answers for what
 * a power loss leaves. A refusal puts the incumbent back and removes the candidate.
 *
 * **It never renames onto an existing directory**, which is not a portable operation; the moment `packs/<id>`
 * is absent between the two renames is covered by the journal.
 */
export function placePack(packsDir: string, id: string, candidate: string, { recordFile, accept }: PlacementOptions = {}): void {
  const dest = path.join(packsDir, id);
  const candidateLink = fs.lstatSync(candidate);
  syncTree(candidate);
  const hadIncumbent = fs.existsSync(dest);
  const journal: Omit<PlacementJournal, 'writer'> = {
    id, operation: 'place', candidate: path.basename(candidate),
    ...(hadIncumbent && { previous: stagingDirName(id, 'previous'), retired: stagingDirName(id, 'retired') }),
    record: journalRecord(packsDir, id, recordFile),
  };
  const journalFile = beginPlacement(packsDir, journal);
  const previous = journal.previous && path.join(packsDir, journal.previous);
  let placed = false;
  try {
    if (previous) fs.renameSync(dest, previous);
    fs.renameSync(candidate, dest);
    placed = true;
    accept?.();
  } catch (error) {
    try {
      // Guarded: a racer that took `dest` between the two renames owns it now
      if (placed && fs.existsSync(dest)) {
        const current = fs.lstatSync(dest);
        if (current.dev !== candidateLink.dev || current.ino !== candidateLink.ino) {
          throw new Error(`Pack directory changed before rollback: ${dest}`);
        }
        fs.rmSync(dest, { recursive: true, force: true });
      }
      if (previous && !fs.existsSync(dest)) fs.renameSync(previous, dest);
      if (!placed) fs.rmSync(candidate, { recursive: true, force: true });
      syncDirectory(packsDir);
      restoreRecord(packsDir, journal);
      endPlacement(journalFile);
    } catch (rollback) {
      // The journal stays, so the next boot puts this back
      placing.delete(journalFile);
      throw new AggregateError([error, rollback], 'Pack placement was refused and rollback failed');
    }
    throw error;
  }
  commitPlacement(packsDir, journal, journalFile);
}

/**
 * Take `packs/<id>` out, durably: moved aside, `accept` (which writes the record) run, then deleted.
 *
 * Moving the directory before deleting it is what makes a removal cut short repairable: the pack is either
 * still at its path or aside under a name the journal holds, never half deleted where discovery reads it.
 */
export function removePack(packsDir: string, id: string, { recordFile, accept }: PlacementOptions = {}): void {
  const dest = path.join(packsDir, id);
  const journal: Omit<PlacementJournal, 'writer'> = {
    id, operation: 'remove',
    previous: stagingDirName(id, 'previous'), retired: stagingDirName(id, 'retired'),
    record: journalRecord(packsDir, id, recordFile),
  };
  const journalFile = beginPlacement(packsDir, journal);
  const previous = path.join(packsDir, journal.previous!);
  let moved = false;
  try {
    fs.renameSync(dest, previous);
    moved = true;
    accept?.();
  } catch (error) {
    try {
      if (moved && !fs.existsSync(dest)) fs.renameSync(previous, dest);
      syncDirectory(packsDir);
      restoreRecord(packsDir, journal);
      endPlacement(journalFile);
    } catch (rollback) {
      placing.delete(journalFile);
      throw new AggregateError([error, rollback], 'Pack removal was refused and rollback failed');
    }
    throw error;
  }
  commitPlacement(packsDir, journal, journalFile);
}

/**
 * After acceptance: the incumbent renamed retired, then the journal removed, each synced. The journal's
 * removal is the moment the placement is answered for; the retired tree is deleted after it, as litter.
 *
 * A failure here throws with the journal kept, so the next boot puts the incumbent back. The runtime the
 * caller's acceptance registered in this process stays registered: filesystem recovery cannot undo it.
 */
function commitPlacement(packsDir: string, journal: Omit<PlacementJournal, 'writer'>, journalFile: string): void {
  const retired = journal.retired && path.join(packsDir, journal.retired);
  try {
    if (journal.previous && retired) fs.renameSync(path.join(packsDir, journal.previous), retired);
    syncDirectory(packsDir);
    endPlacement(journalFile);
  } catch (error) {
    placing.delete(journalFile);
    throw new Error(`"${journal.id}" was accepted, but its placement could not be committed to disk; `
      + `the previous state is put back when apack next starts: ${(error as Error).message}`, { cause: error });
  }
  if (retired) {
    discard(retired);
    try { syncDirectory(packsDir); } catch { /* the deletion is litter either way */ }
  }
}

/**
 * Put the pack's row back as the journal found it, leaving every other row as it is now. A row already as it
 * was is left unwritten, and a record left with no rows is removed, as one where nothing was decided keeps none.
 */
function restoreRecord(packsDir: string, { id, record }: Pick<PlacementJournal, 'id' | 'record'>): void {
  if (!record) return;
  const file = path.resolve(packsDir, record.file);
  const current = readInstalledPacks(file, { strict: true });
  const row = current.find(row => row.id === id) ?? null;
  if (isDeepStrictEqual(row, record.row)) return;
  const rows = current.filter(row => row.id !== id);
  if (record.row) rows.push(record.row);
  if (rows.length === 0) removeFileDurably(file);
  else if (!writeInstalledPacks(rows, file)) throw new Error(`Cannot restore the installation record ${file}`);
}

/**
 * Put back everything an interrupted placement changed: the pack's row, then its directory. Safe over a
 * refusal's rollback that got part of the way, since each step reads what is on disk rather than assuming.
 */
function rollBack(packsDir: string, journalFile: string, journal: PlacementJournal): void {
  restoreRecord(packsDir, journal);
  const dest = path.join(packsDir, journal.id);
  const at = (name: string | undefined) => (name ? path.join(packsDir, name) : undefined);
  const candidate = at(journal.candidate);
  const candidateWaiting = candidate !== undefined && fs.existsSync(candidate);
  // The incumbent is aside under one of the two names, or still in place when neither exists
  const incumbent = [at(journal.previous), at(journal.retired)].find(dir => dir !== undefined && fs.existsSync(dir));
  // What is at the pack's path now is the candidate when the incumbent is aside, or when there was none
  const placedCandidate = fs.existsSync(dest) && (incumbent !== undefined || (journal.operation === 'place' && !journal.previous && !candidateWaiting));
  const aside = placedCandidate ? path.join(packsDir, stagingDirName(journal.id, 'installing')) : undefined;
  if (aside) fs.renameSync(dest, aside);
  if (incumbent) fs.renameSync(incumbent, dest);
  syncDirectory(packsDir);
  removeFileDurably(journalFile);
  if (aside) discard(aside);
  if (candidateWaiting) discard(candidate);
}

interface StagingEntry { name: string; id: string; kind: StagingKind; pid: number }

function parseStagingDir(name: string): StagingEntry | null {
  const owned = OWNED_STAGING_DIR.exec(name);
  if (!owned || !PACK_ID_PATTERN.test(owned[1])) return null;
  return { name, id: owned[1], kind: owned[2] as StagingKind, pid: Number(owned[3]) };
}

export interface StagingRecovery {
  /** Packs whose interrupted install, update or removal was put back */
  restored: string[];
  /** Staging dirs removed */
  removed: string[];
  /** Entries that couldn't be handled; they're left in place */
  failed: { name: string; error: string }[];
}

export interface StagingRecoveryOptions {
  /**
   * Staging directories this process is making, which recovery leaves alone. Ownership is what a caller holds
   * in memory, never something a pid in a name implies; at boot it holds none.
   */
  held?: ReadonlySet<string>;
}

/**
 * Repair what interrupted placements left in `dir`, before discovery reads it.
 *
 * A journal whose writer is gone is rolled back: nothing it describes was answered for. Directories a live
 * journal names are left to it. Of the rest, a stale candidate or retired tree is swept, and a previous build
 * is reported and kept: without a journal nothing says whether it was replaced, and installed discovery
 * refuses to load the pack while it is there.
 */
export function recoverStagingDirs(dir: string, { held = new Set() }: StagingRecoveryOptions = {}): StagingRecovery {
  const result: StagingRecovery = { restored: [], removed: [], failed: [] };
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') result.failed.push({ name: dir, error: String(err) });
    return result;
  }

  const named = new Set<string>();
  for (const entry of entries.filter(entry => entry.isFile() && JOURNAL.test(entry.name))) {
    const file = path.join(dir, entry.name);
    let journal: PlacementJournal;
    try {
      journal = readJournal(file);
    } catch (err) {
      // Synced before its first rename, so a journal that can't be read was cut short before anything moved
      try {
        removeFileDurably(file);
        result.removed.push(entry.name);
      } catch (removal) {
        result.failed.push({ name: entry.name, error: `${err}; ${removal}` });
      }
      continue;
    }
    if (journalIsLive(file, journal)) {
      for (const name of [journal.candidate, journal.previous, journal.retired]) if (name) named.add(name);
      continue;
    }
    try {
      rollBack(dir, file, journal);
      result.restored.push(journal.id);
    } catch (err) {
      for (const name of [journal.candidate, journal.previous, journal.retired]) if (name) named.add(name);
      result.failed.push({ name: entry.name, error: String(err) });
    }
  }

  for (const entry of entries.filter(entry => entry.isDirectory())) {
    const staging = parseStagingDir(entry.name);
    if (!staging || named.has(entry.name) || held.has(entry.name) || !fs.existsSync(path.join(dir, entry.name))) continue;
    const leftover = path.join(dir, entry.name);
    // Not held, so a directory naming this process's pid is a leftover of an earlier one that had it
    if (staging.pid !== process.pid && !recordIsStale(leftover, staging.pid)) continue;
    if (staging.kind === 'previous') {
      result.failed.push({ name: entry.name, error: `No journal says whether "${staging.id}" was replaced; previous build retained for explicit recovery` });
      continue;
    }
    try {
      fs.rmSync(leftover, { recursive: true });
      result.removed.push(entry.name);
    } catch (err) {
      result.failed.push({ name: entry.name, error: String(err) });
    }
  }
  return result;
}

/** Never load a pack another placement is changing or an interrupted one left unrecovered. */
export function interruptedReplacementProblem(packDir: string): string | undefined {
  const dir = path.dirname(packDir), id = path.basename(packDir);
  const journalFile = path.join(dir, journalName(id));
  let mine: PlacementJournal | undefined;
  if (fs.existsSync(journalFile)) {
    let journal: PlacementJournal | undefined;
    try { journal = readJournal(journalFile); } catch { /* unreadable: not this process's */ }
    if (!journal || !sameWriter(journal.writer, placing.get(journalFile) ?? null)) {
      return `An install, update or removal of "${id}" is in progress or was interrupted (${journalFile}); `
        + 'an interrupted one is put back when apack next starts';
    }
    mine = journal;
  }
  for (const name of fs.readdirSync(dir)) {
    const staging = parseStagingDir(name);
    if (staging?.id !== id || staging.kind !== 'previous' || name === mine?.previous) continue;
    return `Interrupted replacement for "${id}" has not been recovered; previous build retained at ${path.join(dir, name)}`;
  }
}

/**
 * Boot-time data dir upkeep, before packs are discovered: records the apack version and the pack format it
 * reads for `apack pack install` and `apack pack dev`, and recovers staging in each packs dir. Failures are logged; boot continues.
 */
export function prepareHostDataDirs(
  options: { userDataDir: string; packsDir: string; version: string },
  log: Pick<Console, 'info' | 'warn'> = console,
): void {
  try {
    recordHostCompatibility(options.userDataDir, { version: options.version, packFormat: PACK_SNAPSHOT_FORMAT });
  } catch (err) {
    log.warn(`[packs] Could not record the host version in ${options.userDataDir}: ${err}`);
  }
  for (const dir of [options.packsDir]) {
    const { restored, removed, failed } = recoverStagingDirs(dir);
    for (const id of restored) log.info(`[packs] Restored "${id}", whose install, update or removal was interrupted`);
    for (const name of removed) log.info(`[packs] Removed stale staging dir ${name}`);
    for (const { name, error } of failed) log.warn(`[packs] Could not recover ${name}: ${error}`);
  }
}
