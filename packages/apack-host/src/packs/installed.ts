/**
 * What the app has recorded about the external packs it has.
 *
 * `installed-packs.json` is not the list of installed packs — `packs/<id>/` is, and `readInstalledPackBuilds`
 * (`discovery.ts`) reads it independently of build validity. This file is a side table keyed by pack id, holding only what the
 * directory cannot say: the user's enabled choice, where an install came from, and what the last apply and
 * update check found. A pack with no row is installed all the same; development installs can write
 * the directory without recording an update source.
 *
 * Lives outside LMDB because packs must register before EARS hydration. It is not a registry: a registry
 * is the in-process collection packs register into (`createPackRegistry()`), and this is the record on
 * disk.
 */

import * as fs from 'fs';
import { createLogger } from '@apackdev/sdk/logger';
import { publishFile } from '../durable-file.ts';
import { resolveAppEnvironment } from '@apackdev/sdk/env';
import { PACK_ID_PATTERN } from '@apackdev/sdk/ids';

const logger = createLogger('installed-packs');

/** What the app has recorded about one pack. Every field is something the packs directory cannot answer. */
export interface PackRecord {
  id: string;
  enabled: boolean;
  /** Only explicit app ownership permits refresh from the shipped build. Absence means user-owned. */
  updatesWith?: 'app' | 'user';
  /** Published shipped files last accepted for an app-owned installation. */
  shippedRevision?: string;
  /** Deliberate removal: boot must not put the shipped build back. Independent of enablement. */
  suppressAppInstall?: true;
  /** When it was first recorded as installed; absent for unrecorded development installs */
  installedAt?: string;
  /** The GitHub slug an update reinstalls from; absent for local and URL installs */
  installedFrom?: string;
  availableVersion?: string;
  /** Release tag for availableVersion, so updates install exactly what the check found. */
  availableTag?: string;
  /** Why the pack's last install or boot apply failed; cleared on the next successful apply. */
  lastError?: string;
  /** Why the last update check couldn't finish or confirm compatibility (rate limit, private repo, …) */
  updateCheckError?: string;
}

interface InstalledPacksFile {
  packs: PackRecord[];
}

function getInstalledPacksPath(): string {
  return resolveAppEnvironment().installedPacksFile;
}

/**
 * The rows in `installedPacksPath` (the app's `installed-packs.json` by default).
 *
 * No file and an unreadable one both read as no rows, and mean the same thing: nothing has been decided
 * about any pack. That is not "no packs" — the packs directory says what is installed. Tools pass
 * `strict` to refuse unreadable records instead.
 */
export function readInstalledPacks(installedPacksPath = getInstalledPacksPath(), { strict = false } = {}): PackRecord[] {
  if (!fs.existsSync(installedPacksPath)) return [];

  try {
    const data: InstalledPacksFile = JSON.parse(fs.readFileSync(installedPacksPath, 'utf-8'));
    if (strict && (!data || !Array.isArray(data.packs) || data.packs.some(e =>
      !e || typeof e.id !== 'string' || !PACK_ID_PATTERN.test(e.id)
      || (e.enabled !== undefined && typeof e.enabled !== 'boolean')
      || (e.installedFrom !== undefined && typeof e.installedFrom !== 'string')
      || (e.updatesWith !== undefined && e.updatesWith !== 'app' && e.updatesWith !== 'user')
      || (e.shippedRevision !== undefined && (typeof e.shippedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(e.shippedRevision)))
      || (e.updatesWith === 'app' && e.shippedRevision === undefined)
      || (e.suppressAppInstall !== undefined && e.suppressAppInstall !== true),
    ))) {
      throw new Error('Invalid installed pack records');
    }
    if (strict && new Set(data.packs.map(e => e.id)).size !== data.packs.length) {
      throw new Error('Duplicate installed pack records');
    }
    return (data.packs ?? []).map(e => ({ ...e, enabled: e.enabled ?? true }));
  } catch (err) {
    if (strict) throw new Error(`Cannot read ${installedPacksPath}: ${(err as Error).message}`);
    logger.warn('Failed to read the installed packs, starting fresh:', err as Error);
    return [];
  }
}

/** What the app has recorded, by pack id, for the packs it has recorded anything about. */
export function packRecords(): Map<string, PackRecord> {
  return new Map(readInstalledPacks().map(e => [e.id, e]));
}

/**
 * What the app has recorded about `id` — a row of defaults when it has recorded nothing.
 *
 * A pack with no row is one nothing has decided anything about yet: enabled, from nowhere in particular,
 * with no apply or update check behind it. Callers get a whole record either way, so none of them repeats
 * what absence means.
 */
export function packRecord(id: string, records = packRecords()): PackRecord {
  return records.get(id) ?? { id, enabled: true };
}

/**
 * The packs the app has recorded as disabled.
 *
 * An unreadable record means no decisions can be read, and the app carries on with every pack enabled —
 * `readInstalledPacks` has already logged why. A tool reading a data dir the app isn't running on makes
 * the opposite choice (`database/schema.ts`): it refuses, because answering differently from the app
 * would have it read the database by a schema the app can't start with.
 */
export function disabledPackIds(installedPacksPath = getInstalledPacksPath()): ReadonlySet<string> {
  return new Set(readInstalledPacks(installedPacksPath).filter(e => !e.enabled).map(e => e.id));
}

/**
 * Writes the record, reporting whether it reached disk: a caller acting on a user's decision says so.
 *
 * Durably, file and directory both synced before it reports success, because the packs system answers for an
 * install, an update, an enable or a removal once this returns: a record a power loss could revert would
 * undo a decision the user was told had been made.
 */
export function writeInstalledPacks(entries: PackRecord[], installedPacksPath = getInstalledPacksPath()): boolean {
  const data: InstalledPacksFile = { packs: entries };
  try {
    publishFile(installedPacksPath, JSON.stringify(data, null, 2), { durable: true });
    return true;
  } catch (err) {
    logger.error('Failed to write the installed packs:', err as Error);
    return false;
  }
}

/** Puts `pack`'s row in `entries`, keeping the `installedAt` of a row already there. */
/**
 * Applies `change` to what is recorded about `id` and writes the result.
 *
 * `change` is given the pack's row, or a row of defaults when it has none, and returns the row to keep or
 * `undefined` for "nothing to record" — which is how a pack that has decided nothing keeps no row at all.
 * Returning the row it was given writes nothing either.
 */
function changeRecord(id: string, change: (record: PackRecord) => PackRecord | undefined): boolean {
  return updateInstalledPacks(entries => {
    const existing = entries.find(e => e.id === id);
    const next = change(existing ?? { id, enabled: true });
    return next === undefined || next === existing ? entries : addInstalledPack(entries, next);
  });
}

/**
 * Records an install: where it came from, and that what it placed is enabled.
 *
 * What an update check last offered goes with it — the pack on disk is now whatever was just installed,
 * so an offer made against the old one says nothing.
 *
 * **`lastError` is not an install's to drop.** It says what the pack's content came to, which only
 * `recordApplyOutcomes` sets and clears, and a apply that was skipped as unchanged has nothing to say — so a
 * reinstall that replaces this record without it erases the only sign that a pack's content never applied. That
 * stayed hidden while a reinstall re-applied by accident, through the file times once in the content revision: the
 * apply failed again and wrote the error back. It does not re-apply now, so this has to keep it.
 */
export function recordInstalled(id: string, installedFrom?: string): boolean {
  return changeRecord(id, previous => ({
    id,
    enabled: true,
    updatesWith: 'user',
    installedAt: previous.installedAt ?? new Date().toISOString(),
    installedFrom,
    ...(previous.lastError !== undefined && { lastError: previous.lastError }),
  }));
}

/** Records the user's enable or disable choice. */
export function setPackEnabled(id: string, enabled: boolean): boolean {
  return changeRecord(id, record => ({ ...record, enabled }));
}

/**
 * Records a user-owned install into one profile's records, leaving the others alone: the CLI's installs, and a
 * development build the app installs for `apack pack dev`. An ordinary reinstall keeps the user's enabled
 * choice; one after a deliberate removal enables the pack again. Returns whether it ends up enabled.
 */
export function recordUserInstall(file: string, id: string, installedFrom?: string): boolean {
  const records = readInstalledPacks(file, { strict: true });
  const old = records.find(record => record.id === id);
  const next: PackRecord = {
    id, enabled: old?.suppressAppInstall ? true : old?.enabled ?? true, updatesWith: 'user', installedAt: old?.installedAt ?? new Date().toISOString(),
    ...(installedFrom !== undefined && { installedFrom }),
    ...(old?.lastError !== undefined && { lastError: old.lastError }),
  };
  if (!writeInstalledPacks([...records.filter(record => record.id !== id), next], file)) {
    throw new Error(`Pack files were installed, but recording their source failed: ${file}`);
  }
  return next.enabled;
}

/** Records what an update check found for a pack, or why it couldn't say. */
export function recordUpdateCheck(id: string, found: Pick<PackRecord, 'availableVersion' | 'availableTag' | 'updateCheckError'>): boolean {
  return changeRecord(id, record => ({ ...record, ...found }));
}

/** Records that the update a check offered is the pack now on disk, so the offer no longer stands. */
export function recordUpdateInstalled(id: string): boolean {
  return changeRecord(id, ({ availableVersion: _version, availableTag: _tag, ...rest }) => rest);
}

/**
 * Records what each pack's apply came to.
 *
 * A row appears only when there is something to say: a pack that applied cleanly and has no row keeps
 * none, and one whose row carries an error from before has it cleared.
 */
export function recordApplyOutcomes(outcomes: ReadonlyMap<string, string | undefined>): boolean {
  let recorded = true;
  for (const [id, lastError] of outcomes) {
    recorded = changeRecord(id, record => {
      if (lastError) return { ...record, lastError };
      if (!record.lastError) return undefined;
      const { lastError: _cleared, ...rest } = record;
      return rest;
    }) && recorded;
  }
  return recorded;
}

/**
 * Drops records for absent packs, retaining deliberate removal markers.
 *
 * Called at boot with the packs discovery just found, which is the one moment the answer is settled: an
 * install moves a pack's directory aside while it replaces it (`placePack`), so a prune that went by
 * what is on disk at any other time could throw away the enabled choice and install source of a pack
 * that is merely mid-install.
 */
export function forgetPacksExcept(installed: ReadonlySet<string>, installedPacksPath = getInstalledPacksPath()): boolean {
  return updateInstalledPacks(entries => {
    const kept = entries.filter(e => installed.has(e.id) || e.suppressAppInstall);
    return kept.length === entries.length ? entries : kept;
  }, installedPacksPath);
}

function addInstalledPack(entries: PackRecord[], pack: PackRecord): PackRecord[] {
  const idx = entries.findIndex(e => e.id === pack.id);
  if (idx < 0) return [...entries, pack];
  const entry: PackRecord = { ...pack, installedAt: pack.installedAt ?? entries[idx].installedAt };
  return [...entries.slice(0, idx), entry, ...entries.slice(idx + 1)];
}

/** Applies `mutate` and writes the result, reporting whether what it changed reached disk. */
function updateInstalledPacks(mutate: (entries: PackRecord[]) => PackRecord[], installedPacksPath = getInstalledPacksPath()): boolean {
  // A write over an unreadable record starts from nothing: the row being written is the one fact we have
  const entries = readInstalledPacks(installedPacksPath);
  const updated = mutate(entries);
  // A mutation that changed nothing writes nothing, so a data dir where nothing has been decided keeps no
  // record at all rather than gaining an empty one — and nothing was lost, so it reports success
  return updated === entries || writeInstalledPacks(updated, installedPacksPath);
}
