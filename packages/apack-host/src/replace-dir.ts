// Publish a complete directory, retaining the prior tree until synchronous acceptance succeeds.
//
// The mechanism, not the policy: where a caller stages its work and what it calls the staging directory are
// the caller's. The package builds are one (`dist` and the staged publish tree), `apack pack build` another (a
// pack's own `dist`). An installed pack is not: its placement is journaled and synced (`placePack`,
// `packs/staging.ts`), because the packs system answers the user for it; it shares only the staging name.
//
// **Why anything needs this.** A tree that is cleared and refilled does not exist for the length of the
// build, and every reader of a derived tree in this repo treats absent as *not built* — so a build publishes
// a window in which its output is a lie. Renaming into place closes it: a reader sees the previous build whole
// or the new one whole, apart from the short gap between the two portable renames.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export type StagingKind = 'installing' | 'previous' | 'retired';

/**
 * **The format of a staging directory's name, with the one thing that reads it beside it**: `.<id>.<kind>-<pid>`
 * or `.<id>.<kind>-<pid>-<random>`, unique per process, so a crashed process's leftovers never collide with a
 * later process that reuses its pid. `recoverStagingDirs` (`packs/staging.ts`) is the reader — it takes the pid
 * back out to decide whether a leftover no journal names belongs to a process that is gone.
 *
 * Here rather than there because this is the module that makes one, and because a pack's staging recovery
 * reaches the SDK and the host's own data dirs: with the format over there, every package build imported that
 * whole closure through one three-line string function, and the five build units had to declare it.
 */
export const OWNED_STAGING_DIR = /^\.(.+)\.(installing|previous|retired)-(\d+)(?:-[A-Za-z0-9]+)?$/;

/** A staging directory name for `id`, unique to this process */
export function stagingDirName(id: string, kind: StagingKind): string {
  return `.${id}.${kind}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
}

/**
 * Moves `staged` to `dest`, keeping the prior tree until synchronous acceptance succeeds.
 * `accept` sees the candidate at its final path and may refuse it by throwing. It must return only
 * after its own acceptance decision; filesystem restoration does not undo arbitrary callback effects.
 * Promise-returning acceptance is excluded by the signature.
 *
 * **It never renames onto an existing directory**, because that is not a portable operation: `fs.renameSync`
 * onto a directory "either throws or replaces depending on the platform and whether it is empty, and neither
 * is an answer to 'rename this'" (`apack-cli/src/app/profiles.ts`). So the old tree is moved aside first,
 * and the window this leaves — `dest` absent between two renames — is one a build simply redoes.
 *
 * `staged` must be on the same filesystem as `dest`, which every caller gets by staging inside the directory
 * it is publishing into. A rename across filesystems fails with `EXDEV` and there is no atomic answer to it.
 *
 * **The old tree is moved aside next to `staged`, not next to `dest`**, and that is not tidiness. A caller's
 * staging directory is somewhere it has arranged to be ignorable — `.temp/` for a package build, `.apack/`
 * for a pack's — whereas the directory holding `dest` is usually tracked, and a `.dist.previous-*` appearing
 * there for the length of two renames is a directory that `git ls-files -co` reports: the population eight of
 * this repo's specs derive from. Beside `staged` it is on the same filesystem by the same argument as above
 * and ignored by the one the caller already made.
 *
 * Throws with `staged` removed and `dest` untouched, so a failed build leaves the previous one in place —
 * which is the half that makes this worth doing rather than merely tidier.
 */
export function replaceDir(staged: string, dest: string, accept?: (previous?: string) => undefined): void {
  const parent = path.dirname(staged);
  try {
    // Named for what it is and whose it is, and the random suffix is what stops a recycled pid colliding with it
    const previous = fs.existsSync(dest) ? path.join(parent, stagingDirName(path.basename(dest), 'previous')) : null;
    const retired = previous ? path.join(parent, stagingDirName(path.basename(dest), 'retired')) : null;
    const candidate = fs.lstatSync(staged);
    if (previous) fs.renameSync(dest, previous);
    let placed = false;
    try {
      fs.renameSync(staged, dest);
      placed = true;
      accept?.(previous ?? undefined);
    } catch (err) {
      // Put the old tree back rather than leaving nothing there. Guarded, because a racer that took `dest`
      // between the two renames owns it now, and overwriting it would be the failure this exists to prevent
      try {
        if (placed && fs.existsSync(dest)) {
          const current = fs.lstatSync(dest);
          if (current.dev !== candidate.dev || current.ino !== candidate.ino) {
            throw new Error(`Replacement destination changed before rollback: ${dest}`);
          }
          fs.rmSync(dest, { recursive: true, force: true });
        }
        if (previous && !fs.existsSync(dest)) fs.renameSync(previous, dest);
      } catch (rollback) {
        throw new AggregateError([err, rollback], 'Directory replacement was refused and rollback failed');
      }
      throw err;
    }
    // Outside the guarded region, and best-effort: by here the swap has happened, so a failure to remove the
    // tree it replaced is litter rather than a failed publish — throwing would report a build that did not
    // happen and have its caller drop a stamp that describes the tree now in place. A leftover is named for
    // its maker, in the ignored staging directory its caller chose.
    if (previous && retired) {
      try {
        // A previous tree is still uncommitted. Recovery must never mistake cleanup litter for one.
        fs.renameSync(previous, retired);
        try { fs.rmSync(retired, { recursive: true, force: true }); } catch { /* committed litter */ }
      } catch (error) {
        // Acceptance may have committed runtime bindings; do not undo it for a cleanup failure.
        process.emitWarning(new Error(`Replacement accepted, but its recovery marker could not be committed: ${previous}`, { cause: error }));
      }
    }
  } catch (err) {
    fs.rmSync(staged, { recursive: true, force: true });
    throw err;
  }
}
