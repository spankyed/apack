// The packs feature's contract: what its system receives, what it sends its surface, and its context.
// A leaf the system module doesn't import back, so codegen reads it without resolving the machine.

type PackRefuses = { busy: Record<string, never>; refused: Record<string, never> };
type DevPackRefuses = { busy: Record<string, never>; forbidden: Record<string, never>; refused: Record<string, never> };

/** Asks the host `packs` system answers with typed outcomes and refusals. */
export type PacksAsks = {
  INSTALL_PACK: {
    args: { packSlug: string; sourceKind?: string; sha256?: string };
    answer: { packSlug: string; packId: string; packName: string; version: string };
    refuses: PackRefuses;
  };
  REPLACE_PACK: {
    args: { packId: string; packSlug: string; sourceKind?: string; sha256?: string };
    answer: { packSlug: string; packId: string; packName: string; version: string };
    refuses: PackRefuses;
  };
  RESTORE_PACK: {
    args: { packId: string; sourceRevision: string };
    answer: { packId: string; packName: string; version: string };
    refuses: PackRefuses;
  };
  UNINSTALL_PACK: {
    args: { packId: string };
    answer: { packId: string };
    refuses: PackRefuses;
  };
  UPDATE_APP_PACK: {
    args: { packId: string; sourceRevision: string };
    answer: { packId: string; version: string };
    refuses: PackRefuses;
  };
  UPDATE_PACK: {
    args: { packId: string };
    answer: { packId: string; version: string };
    refuses: PackRefuses;
  };
  TOGGLE_PACK_ENABLED: {
    args: { packId: string };
    answer: { packId: string; enabled: boolean };
    refuses: PackRefuses;
  };
  DEV_RELOAD: {
    args: { packId: string };
    answer: { ok: true };
    refuses: DevPackRefuses;
  };
  DEV_INSTALL: {
    args: { root: string };
    answer: { packId: string };
    refuses: DevPackRefuses;
  };
};

export type IncomingPacksEvents =
  | { type: 'CHECK_FOR_UPDATES' }
  | { type: 'GET_INSTALLED_PACKS' }
  // Content orchestration: a pack's compiled content, read and imported. Here rather than in `settings`, which
  // only happens to be where the UI lives — what these do is pack-level, and this is the system that knows
  // packs. Their answers still go to the settings surface, which draws them.
  | { type: 'PREVIEW_PACK_CONTENT'; directory: string }
  | { type: 'IMPORT_PACK_CONTENT'; directory: string; include?: Record<string, string[] | null>; mode?: 'keep-existing' | 'replace-on-collision' | 'wipe-and-replace'; restartBrain?: boolean }
  /**
   * The three ways a user resolves one content item, and each is a request they made about their own data.
   *
   * `RESTORE_CONTENT_ITEM` writes the pack's version over theirs — the one act in the app that does, which
   * is why it is its own event rather than a flag on another: it answers both "take the new version" on an
   * offer and "reset to factory" on anything they have edited. `DISMISS_CONTENT_OFFER` keeps theirs, against
   * the version they were shown, so the next release is silent and a change to the item itself asks again.
   * `DELETE_CONTENT_ITEM` is for an item the pack stopped shipping and they do not want to keep.
   */
  | { type: 'RESTORE_CONTENT_ITEM'; packId: string; key: string }
  | { type: 'DISMISS_CONTENT_OFFER'; packId: string; key: string }
  | { type: 'DELETE_CONTENT_ITEM'; packId: string; key: string }
