# Plan: `elmdb` v3 (`hardwood`) Cutover & Read-Efficiency Work in `apack`

- **Status:** Tracking (draft — blocked on `spankyed/elmdb#299` landing & publishing v3 tarballs)
- **Upstream Trackers:**
  - `spankyed/elmdb#299` — `elmdb` v3 (`hardwood`) cutover tracking PR
  - `spankyed/elmdb#328` — Zero-hop thread-local readers, snapshot meta cache, `op-counts` CI, and v3 design notes (`docs/v3/trash-in-key.md`, `docs/v3/clustering-and-covering.md`)
  - `spankyed/hardwood#263` — Read-only open with in-memory journal replay (`EROFS` mounts after crash/SIGKILL)
  - `spankyed/hardwood#273` — Batched / resumed sorted descent (`k` sorted keys in one pass)
  - `spankyed/hardwood#274` — Zero-copy closure-based point reads and scans (`get_with` / `scan_with`)
  - `spankyed/hardwood#275` — Larger branch page fanout (16 KiB branch pages)

---

## 1. Cutover Mechanics (`elmdb` v2 LMDB -> `elmdb` v3 `hardwood`)

Because `apack` has no external releases or third-party packs yet (`CLAUDE.md` — Backward compatibility), cut over cleanly with **no LMDB dual-read or compatibility shims**:

- [ ] **Pin `elmdb` v3 release tarballs**
  - Run `npm run deps:pin -- elmdb <v3-commit>` once `spankyed/elmdb#299` merges to `master` and attaches `elmdb` + `@elmdb/ears` tarballs (`package.json`, `package-lock.json`).
- [ ] **Replace hardcoded `data.mdb` / `lock.mdb` assumptions with `hardwood` (`data` + `journal-*`)**
  - `packages/apack-host/src/backup/index.ts` (lines 294, 298): check for `data` instead of `data.mdb` when validating backup directories, and route backup/restore through v3 `backupTo` / `replaceWithDir`.
  - `packages/server/src/runtime/index.ts` (line 99): compute on-disk DB size from `hardwood`'s `data` (and `journal-*`) files instead of `statSync(path.join(_getLmdbPath(), 'data.mdb'))`.
  - `packages/apack-cli/src/commands/db/destructive.ts` (line 77) and `packages/apack-cli/src/commands/db/runs.ts` (line 49): remove stale `lock.mdb` read-only comments and verify read-only CLI commands against `hardwood`.
  - Update LMDB-layout test assertions in:
    - `packages/apack-cli/tests/commands/db.integration.spec.ts`
    - `packages/apack-host/tests/services/run-history.spec.ts`
    - `packages/apack-host/tests/backup/import-transaction.spec.ts`
- [ ] **Wire v3 open/durability/watch surface in `apack-host`**
  - `packages/apack-host/src/database/open.ts`: surface `openReport.restored` recovery reporting cleanly (no silent data-loss swallow), align `waitDurable` / `closeAtExit` / `changedElsewhere` / `onFoundElsewhere` with `elmdb` v3.
  - Review `packages/apack-host/src/database/write-lock.ts` (`assertNoDatabaseWriter`) against `hardwood`'s native multi-process coordination.

---

## 2. FIX FIRST: Collapse Thread Open & Multi-Query Reads into One Read-Only Snapshot

On `hardwood`, each separate JS read opens its own snapshot (~66 µs today vs. ~3 µs on LMDB). On `elmdb` v2 (LMDB), `transact()` acquires the exclusive writer lock and cannot wrap read-only queries/views; on `elmdb` v3, lazy read-only transactions (and a zero-hop read-only snapshot scope once added in `elmdb`) eliminate per-query snapshot opens.

- [ ] **Expose zero-hop read-only snapshot scope in `elmdb` / `@elmdb/ears` -> `@apackdev/sdk/ears`**
  - Note: in `spankyed/elmdb#328`, `db.transact_scoped()` opens **1 snapshot** (`snapshots == 1`) via a lazy `hardwood::Unit`, but still hops to the actor thread per storage call (`actor_hops = 115` on a 100-message thread open). Adding a dedicated read-only scope (`db.read(() => ...)` or `transact(..., { readOnly: true })`) in `elmdb` eliminates both the extra snapshots **and** the actor hops, and works on `readOnly: true` opens.
- [ ] **Wrap multi-query reads in `packages/default-setup` inside one read-only snapshot**
  - `packages/default-setup/src/features/threads/be/repository/index.ts`:
    - `chatQueries.threadData(threadId)` (currently `getThreadFields` + `messagesOfThread` + `getThreadArtifacts` = ~8 separate snapshots)
    - `messagesOfThread(threadId)` (currently 6 separate queries/snapshots: messages + `childrenOfMessages` + `textOf`)
    - `chatQueries.chatPage(threadId, limit)` (currently 2 separate queries/snapshots: `getThreadFields` + `lastPage`)
    - `chatQueries.messageById(id)` (currently 4 separate queries/snapshots)
    - `threadQueries.listed()` (currently 2 separate queries/snapshots)
    - `chatQueries.searchMessages(q)` (currently 4 separate queries/snapshots)
    - `chatQueries.tab(threadId)` and `chatQueries.chatStart()`
  - `packages/default-setup/src/features/notes/be/repository/queries.ts`:
    - `noteQueries.search(q)` (currently 3 separate queries/snapshots)
- [ ] **Extend `testCalls()` & `query-work.spec.ts` with snapshot count assertions**
  - `packages/apack-sdk/src/testing/index.ts`: surface snapshot count (from `elmdb` v3 call counters) on `testCalls().stop()`.
  - `packages/default-setup/tests/features/threads/be/query-work.spec.ts`: add deterministic assertions that opening a thread (`chatQueries.threadData`, `threadQueries.messages`, `chatQueries.chatPage`) opens **1 snapshot** (and stays constant as message/block counts grow).

---

## 3. Covering (`INCLUDE`) Index Clustering for Thread Messages (After `elmdb` Design Sign-Off)

Depends on `elmdb` implementing covering (`INCLUDE`) `Value` indexes per `spankyed/elmdb` `docs/v3/clustering-and-covering.md` (Condition B):

- [ ] **Pack manifest & SDK schema support for covering value indexes**
  - `packages/apack-pack-format/src/declaration-schema.ts`: allow declaring value indexes with `fields` + optional `include` fields (and optional `storeExtId` override) in `apack.json`.
  - `packages/apack-sdk/src/framework/data-declaration.ts` & `packages/apack-host/src/database/schema.ts`: forward `include` and `storeExtId` to `@elmdb/ears` / `elmdb`.
  - Regenerate API/facade reports (`npm run api:update`, `npm run facade:update -w @app/default-setup`) if public SDK types change.
- [ ] **Cluster `Message` rows by thread via covering index**
  - `packages/default-setup/apack.json`, `packages/default-setup/src/features/threads/be/types.ts`, and `packages/default-setup/src/features/threads/be/repository/index.ts`:
    - Materialize `threadId` (and ordering key `seq` / `timestamp`) on `Message` and declare a covering `Value` index on `["threadId", "timestamp"]` with `include: messagePickFields`.
    - Serve `messagesOfThread` / `lastPage` via the covering index instead of scattered primary-row lookups after an edge walk.
  - `packages/default-setup/tests/features/threads/be/query-work.spec.ts`: assert opening a thread takes **1 range scan and 0 primary-row lookups** (Condition B).

---

## 4. Selective `ext_id` in Postings & Trash-in-Key Verification (After `elmdb` Design Sign-Off)

Depends on `spankyed/elmdb` implementing `docs/v3/trash-in-key.md` and `docs/v3/clustering-and-covering.md` §2 (Condition D):

- [ ] **Verify per-index `storeExtId` defaults across `default-setup` + `@apackdev/sdk`**
  - `storeExtId = true` (0 primary-row lookups on `.ids()` and covering `rows()`):
    - SDK: `contentKey` (all types), `Action.{label, category}`, `Prompt.label`, `Document.name`, `Collection.name`
    - `default-setup`: `Thread.pinned`, `Message.status` (`relinkQueuedToEnd` `.ids()`), `Block.type`, `Note.{title, linkTargets}`, `SearchIndex.folderId`, `IndexedDoc.{indexId, chunkKey, documentId}` (search-index `.ids()` cleanup)
  - `storeExtId = false` (keep inverted/vector postings compact):
    - `Message.search`, `Message.substrings` (trigram), `Note.search`, `Document.search`, `IndexedDoc.embedding`
- [ ] **Verify `O(log n)` type counts and zero-row-read `.ids()` in `query-work.spec.ts`**
  - Assert `query(Message).where('status', 'queued').ids()` and `query(Type).count()` read **0 primary entity rows**.

---

## 5. Upstream-Blocked Items (Wait on `spankyed/hardwood`)

- [ ] **Read-only mount (`EROFS`) CLI verification** (`spankyed/hardwood#263`): add a CLI integration test in `packages/apack-cli/tests/commands/db.integration.spec.ts` opening a read-only database directory on a read-only mount (`chmod 0555`) after an unclosed write session (verifying in-memory journal replay without creating files).
- [ ] **Re-measure watch re-evaluation & thread open once `hardwood#273/#274/#275` + R1–R9 land**: confirm `views.spec.ts` and `query-work.spec.ts` stay within work bounds and decide whether incremental Top-K watches are needed (Condition C).

---

## Validation Gate (When Executing Each Slice)

Per `CLAUDE.md`:
- `npm run spec` while iterating on `default-setup` / `apack-host` / `apack-cli`
- `npm run chain -- --no-native` before finalizing non-compiler changes (`npm run chain` if `apack-cli/src/build/` or pack compilation changes)
- `npm run deps:released` check (never commit `file:` overrides)
