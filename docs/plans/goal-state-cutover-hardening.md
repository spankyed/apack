# Goal: `@apackdev/state` Cutover Hardening & Monorepo Cleanup

Status: active goal plan, 2026-12-04. Covers everything between the current `feat/phase2-state-cutover` tree
([spankyed/apack#677](https://github.com/spankyed/apack/pull/677)) and a clean, production-grade merge to `main`,
broken into small, independently reviewable PRs with clear dependencies and exit gates.

**Integration branch:** `feat/state-cutover-hardening` (branched off `feat/phase2-state-cutover`). All Wave PRs
(PR 1–PR 13) target `feat/state-cutover-hardening`, which merges into `feat/phase2-state-cutover` once accepted.

## Baseline (already shipped upstream)

The upstream `apack-state` P1/P2 roadmap and `apack-link` wire-origin work are already merged on `master` and ready
to pin:

- **`spankyed/apack-link`** (`master` @ `b06c5b6`): `#40` close-isolation fix, `#41` planned roadmap, `#42` dedicated
  bounded wire `origin` metadata slot.
- **`spankyed/apack-state`** (`master` @ `05489da`): `#153` frame-batched `progress` on local `work`, `#156` per-state
  `invariants`, `#157` `isRefusal(error)`, `#158` teardown-safe `useState`, `#160` `loads.reload(name, key?)`, `#161`
  exact wire `origin` correlation IDs, `#162` `whenPending: 'ignore' | 'restart'` + FIFO `concurrency` caps, `#163`
  `composeGraphs()`, `#165` `WRITE_CONFLICT` stop decision, writer census (`docs/deferred/step-replay-on-write-conflict.md`),
  and 15 schedule checks. (`#164` advisory graph nudges is in final CI on `16842f6`.)
- **`spankyed/apack`** (`main`): `#712` headless system-only features & direct child addressing templates/docs merged.

## PR Dependency Overview

```text
PR 0 (Single-writer CLI + §14 projections — ready in working tree)
  │
  ▼
PR 1 (Pin @apackdev/link & @apackdev/state + adopt setup/Matches/cancel/arms/outside)
  ├──▶ PR 2 (4 live audit bugs)
  ├──▶ PR 3 (Delete instrumentDef + unify link-bus ask dispatch)
  ├──▶ PR 4 (Retire XState shell & Vue shims)
  │
  ├──▶ PR 5 (Migrate Category A non-step writers into steps)
  │      │
  │      ▼
  │    PR 6 (Wire transact in createAppBus + bare-write/post-await guards + Category B leaks)
  │
  ├──▶ PR 7 (Move views into machine follows; delete FolderReader & view bounces)
  ├──▶ PR 8 (FE/BE boundary hygiene + static guardrails)
  │
  ├──▶ PR 9 (Replace class-in-data controllers with states/child machines)
  │      │
  │      ▼
  │    PR 10 (Pull hidden module singletons into @apackdev/state / elmdb)
  │
  └──▶ PR 11 (Decompose commit) ──┐
       PR 12 (Decompose pull-request) ─┼──▶ PR 14 (Final acceptance & merge #677)
       PR 13 (Decompose threads) ──┘

Parallel sibling-repo PRs (independent of #677):
  - PR S1 (apack-link P2: dispose, drain, initialBytes, Sending symmetry)
  - PR S2 (apack-state: archive completed P1/P2 planned docs; P3 on demand)
  - PR S3 (elmdb v3 / hardwood swap + store-elmdb conflict checks + projections cursor(name))
```

---

## Wave 0 — Unblock & Foundation

### PR 0: Restore single-writer-process invariant & close §14 projection ownership
- **Status:** Landed directly on integration branch `feat/state-cutover-hardening`.
- **Scope:**
  - Route `apack db exec` and `apack db repl --write` through the running app's local tool socket
    (`default-setup/database` `EXECUTE_TRANSACTION` via `createToolLinkClient`) when `findRunningApp()` is non-null;
    refuse without a tool socket or for writable `apack db script` unless `--allow-running-app` is passed; hold
    `db-write.lock` on offline row writes.
  - Delete dormant unguarded `packages/server/scripts/db/database.ts` and empty `packages/server/tsconfig.scripts.json`.
  - Add non-enumerable `Symbol` duplicate-install guard and bounded immediate retry on `CURSOR_MOVED`/`WRITE_CONFLICT`
    (no `logger.error`) in `packages/apack-sdk/src/runtime/projections.ts`.
  - Add static boundary check `packages/internal-repo-checks/tests/projection-ownership.spec.ts` restricting production
    `_installProjections` calls to `createHostRuntime`.
- **Done when:** `npm run chain -- --no-native` green; `db.integration.spec.ts` (81/81), `projections.spec.ts` (17/17),
  and `projection-ownership.spec.ts` (2/2) pass.

### PR 1: Pin `@apackdev/link` & `@apackdev/state` and adopt upstream surface
- **Depends on:** PR 0 (and `spankyed/apack-state#164` merged + prerelease tagged).
- **Scope:**
  - Pin `@apackdev/link` (`b06c5b6`) and `@apackdev/state` (post-`#164` commit) via `npm run deps:pin`.
  - Rename `listen` → `setup` across all machines (and update `bus.ts` `instrumentDef` temporarily until PR 3 removes it).
  - Replace the 28-line manual `StateMatchesContract` in `packages/apack-sdk/src/framework/define-system.ts` with
    `Matches<T, C>`.
  - Replace `for (const key of Object.keys(snapshot.pending.<x>)) cancel(name, key)` loops (`commit`, `pull-request`)
    with `cancel(name)`.
  - Adopt `arms`, retiring the 6 single-purpose timer child actors (`threads`, `terminal`, `brain`, `commit`'s
    `writeDebounceState`, and `code/fe`'s raw `setTimeout`).
  - Adopt `outside()` + `defer()` where `run` wraps external abortable work.
  - Regenerate recorded API/facade reports (`npm run api:update`, `npm run facade:update -w @app/default-setup`) if
    affected.
- **Done when:** `npm run chain -- --no-native` green; zero `listen:` keys or manual `pending` cancel loops remain.

---

## Wave 1 — Live Bugs, Host Bus & Legacy Shell Cleanup (Tier A)

### PR 2: Fix 4 live bugs from the `@apackdev/state` integration audit
- **Depends on:** PR 1 (small, isolated bugfix PR).
- **Scope:**
  - `packages/default-setup/src/features/logs/be/system.ts:43`: fix `FEATURE_SETTINGS_UPDATED` trimming oldest instead
    of newest logs.
  - `packages/default-setup/src/features/code/fe/state.ts:1487-1499`: stop `TOGGLE_QUICK_OPEN` from firing a file search
    when closing.
  - `packages/default-setup/src/features/database/fe/state.ts:333-337`: stop `VIEW_MODE.TOGGLE` from firing `flowRuns`
    when toggling away from `'runs'`.
  - `packages/default-setup/src/features/database/be/system.ts:116-160`: serialize/guard concurrent `IMPORT_DATABASE`,
    `RESET_DATABASE`, and `EXECUTE_TRANSACTION`.
  - `packages/default-setup/src/features/code/be/services/cli.ts:104-129`: close the leaked second `AppGitRepository`.
- **Done when:** Regression unit tests fail before and pass after each of the 5 fixes; `npm run spec` + `typecheck`
  green.

### PR 3: Delete `instrumentDef` monkey-patch and unify `link-bus` ask dispatch
- **Depends on:** PR 1 (uses wire `origin` from `apack-link#42` + `apack-state#161`).
- **Scope:**
  - Delete `instrumentDef` (and its WeakMap monkey-patching in `packages/apack-host/src/bus/bus.ts:70-209`), routing
    causal inspection through `@apackdev/state`'s native `StepLog` + wire `origin`.
  - Unify `packages/server/src/transport/link-bus.ts:239` native ask dispatch with `bus.ts` so there is one ask
    plumbing path and no queue bypass.
- **Done when:** Zero `instrumentDef` references remain; `packages/apack-host` + `packages/server` transport specs and
  `test:e2e` pass.

### PR 4: Retire legacy XState-era shell & Vue shims
- **Depends on:** PR 1.
- **Scope:**
  - Remove `effects[]` + `drainEffects()`, `RunningSurface`/`HostShell` shims, and the `TRAIL_UPDATE` double-commit
    loop in `packages/apack-host/src/features/application/fe/machine.ts`.
  - Consolidate the 4 competing Vue bindings (`useState`/`useHostState`, `useShell`, `useUntypedSurfaceState`,
    `useSurface`) onto `@apackdev/state/vue`'s teardown-safe `useState` (`#158`).
  - Remove `<SurfaceScope>`'s shell-wide subscription and delete the duplicated `__v_isRef` proxy hack.
- **Done when:** All renderer & pack frontend tests pass, `npm run api:check` and `facade:check` pass, and zero legacy
  shell/Vue shim symbols remain.

---

## Wave 2 — Atomic Step Transactions & Non-Step Writer Hygiene

### PR 5: Migrate Category A in-process non-step writers into steps
- **Depends on:** PR 1 (and complements PR 6).
- **Guiding invariant:** If a system holds in-memory `data` derived from a row, only that system's steps may write that
  row.
- **Scope:**
  - **`library` (`packages/default-setup/src/features/library/be/system.ts`):** `UPDATE_SYMLINK_PATH`, `DELETE_ITEMS`,
    and `MOVE_ITEMS` await filesystem/symlink work first and apply DB mutations in `answered(..., { data: () => ... })`
    so `diskChanged` broadcasts only after commit and view catch-up.
  - **`code` & `terminal`:**
    - `runTestCliProvider` (`code/be/system.ts:97-113`): convert detached `void testCli(...).then(...)` to an owned
      `calls` entry whose `done` handler writes `cliPaths` in a step.
    - `commit.TRUST_REPOSITORY` (`code/be/features/commit.ts:1053-1063`): `await repo.readTrust()` first, write
      `trustedRepositories` in the returned `answered(...)` step.
    - `terminal` (`code/be/features/terminal.ts`): move `CREATE`/`RESTART`/`CLOSE`/`restoreAll` DB writes into returned
      step changes; convert broker push `onExit`/`onEvent` DB writes into internal events (`BROKER_EXITED`,
      `BROKER_CWD_CHANGED`) wired in `setup` with `onExit` cleanup.
  - **`host/packs` (`packages/apack-host/src/features/packs/be/system.ts` & `packages/server/src/transport/tool-server.ts`):**
    - Replace the 7 detached `void (async () => {})()` / `.then(...)` handlers (`INSTALL_PACK`, `REPLACE_PACK`,
      `RESTORE_PACK`, `UNINSTALL_PACK`, `UPDATE_APP_PACK`, `UPDATE_PACK`, `TOGGLE_PACK_ENABLED`) and `*_FAILED`
      broadcast storms with owned `answers` + `calls`/`run` + typed `refuses`.
    - Route off-bus Control RPC `dev.reload` and `dev.install` through `packsSystem` asks (mirroring `settings.mutate`).
- **Done when:** Zero detached async DB writers remain in `library`, `code`/`terminal`, or `host/packs`; host + pack
  unit and integration tests pass.

### PR 6: Wire `transact` in `createAppBus`, enforce write-unit guards, and close Category B leaks
- **Depends on:** PR 0, PR 5.
- **Scope:**
  - Pass `engine.transact` into `createBus` in `packages/apack-host/src/bus/app.ts` and
    `packages/apack-testing/src/app.ts`.
  - Enforce runtime refusal of bare writes outside an open unit (matching `WROTE_OUTSIDE_A_STEP`), and add a static
    `check:specifiers` / pack rule refusing explicit `transact()` after `await` or inside detached callbacks in state
    modules (`be/system.ts`, `be/features/*.ts`), scoping explicit `transact()` strictly to Category B (flow actions &
    streaming writers) and Category C (`projections.ts`, `app-data.ts`, `open.ts`).
  - Close the two Category B leaks identified in the census:
    - Route action writes to host-owned rows (`services.settings.set`, `services.onboarding.complete`) through their
      owning systems (`settingsSystem` / `applicationSystem`).
    - Audit/retire fire-and-forget async DB writes from `services.brain.listen`.
  - Verify `threadsSystem` and `notesSystem` never cache streaming/projection-derived fields (`MessageText`,
    `BlockText`, `Note.linkTargets`, `REFERENCES`) in system `data`.
- **Done when:** Multi-row handlers in `notes`, `threads`, `actions`, `prompts`, and `library` run inside real step
  transactions; throwing mid-handler rolls back all rows and sayings; `npm run chain -- --no-native` green.

---

## Wave 3 — View-Bounces, Boundary Hygiene & Static Guardrails (Tier B)

### PR 7: Move views into machine `follows` and kill view bounces
- **Depends on:** PR 1, PR 4.
- **Scope:**
  - Move views into machine `follows` across `flows`, `notes`, `library`, `prompts`, and `actions`.
  - Delete `<FolderReader.vue>`, synthetic `*.READ`/`*.LOADED` Vue bounce events, and `writes.refreshes`.
- **Done when:** All 5 features' unit + E2E tests pass with zero Vue-to-machine view-bounce events.

### PR 8: FE/BE boundary hygiene & static guardrails
- **Depends on:** PR 1, PR 5.
- **Scope:**
  - Kill `code/fe/state.ts`'s `UPDATE_STATE` partial-context backdoor and blocking `window.confirm()` inside
    transitions.
  - Move `github/state.ts` clipboard/shell I/O out of `progress`.
  - Replace module-level `tell`/`broadcast` and `Date.now()` in machines with `scope.tell`/`scope.broadcast`/`scope.now`.
  - Convert raw `throw new Error(...)` in `answers` (`terminal`, `flows`, `notes`, `library`, `actions`, `prompts`,
    `threads`, `database`) to typed `refuses`; reduce ambient `currentClient()` usage.
  - Add `check:specifiers` / lint rules banning module-level `tell`/`broadcast`, `Date.now()`, and `UPDATE_STATE` in
    machine files so anti-patterns cannot regress.
- **Done when:** `check:specifiers`, `lint:check`, and all pack/host tests pass with the new rules active.

---

## Wave 4 — Eliminate Hidden Controllers & Module Singletons (Tier C)

### PR 9: Replace class-in-`data` controllers with real states/child machines
- **Depends on:** PR 1, PR 8.
- **Scope:**
  - Replace `setup` → `INIT`/`ATTACH` → class-in-`data` controllers (`GitWatcherController`, `OpenFileWatcher`,
    `PostWriteFetcher`, `FetchCoordinator`, `RepositoryOwner`, `BrowserRuntime`, `LayoutController`) with real states
    and child machines.
  - Remove mutable `Set`/`Map` instances and Vue `Surface` objects from state `data`.
- **Done when:** Zero controller classes or mutable `Set`/`Map` collections live in state `data`; all affected feature
  specs + E2E pass.

### PR 10: Pull hidden module singletons into `@apackdev/state` / `elmdb`
- **Depends on:** PR 5, PR 9.
- **Scope:**
  - Move `terminalService` (1,200 LOC module Maps + `bellCount` + `hooks.ts`), `github.ts` unbounded `parents` Map,
    `threads/be/thread-teardown.ts` leak, and `brain/be/services/brain.ts` + `scheduler.ts` into state/DB ownership.
- **Done when:** Restart and isolation tests prove zero cross-session state leaks across `terminal`, `github`,
  `threads`, and `brain`.

---

## Wave 5 — Decompose the Big 3 Mega-Machines (Tier D)

### PR 11: Decompose `commit` (`commit/state.ts`, `code/be/features/commit.ts`, `code/be/system.ts`)
- **Depends on:** PR 1, PR 8, PR 9.
- **Scope:**
  - Adopt direct child addressing (`#712`) to delete the 52-handler pass-through trampoline and 4-hop rewrite ping-pong.
  - Model explicit `open.hidden` / `open.shown` substates.
  - Replace the 6 `*Rev` counters with `follows`, `loads.reload`, or imperative `calls`.
  - Delete the `alreadyRefused` `WeakSet` and simplify `code/be/system.ts`'s 103-ask `delegateAsks`.
- **Done when:** `apack-state-graph` reports zero trampoline/cancel advisory nudges on `commit`; commit unit & E2E suites
  pass.

### PR 12: Decompose `pull-request` (`pull-request/state.ts`)
- **Depends on:** PR 1, PR 8.
- **Scope:**
  - Model real substates (`auth` / `branchCheck` / `list` / `create` / `selected`).
  - Move read queries from `calls` → `loads` (with `loads.reload` where imperative refresh is needed).
  - Adopt `whenPending: 'restart'` and `cancel(name)` to delete 12 manual `is*` busy flags and 23 `cancel(); call()`
    pairs.
- **Done when:** `apack-state-graph` reports complete graph with zero advisory nudges on `pull-request`; PR unit & E2E
  suites pass.

### PR 13: Decompose `threads` (`threads/fe/state.ts`)
- **Depends on:** PR 1, PR 7, PR 10.
- **Scope:**
  - Split `threads/fe/state.ts` (2,148 LOC, 61 fields) into orthogonal child states (`catalog`, `activeChat`, `tabBar`,
    `create`/`detail`).
  - Eliminate `chatFollowupState` microtask trampoline and the `viewRefresh` composite-key hack.
- **Done when:** Threads unit, streaming, and E2E suites pass with clean graph composition.

---

## Wave 6 — Final Acceptance & Parallel Sibling-Repo PRs

### PR 14: Whole-app graph check & final acceptance on `spankyed/apack#677`
- **Depends on:** PR 0–PR 13.
- **Scope:**
  - Wire `apack-state-graph --compose` into `apack pack validate` (and surface advisory nudges).
  - Run full `npm run chain -- --no-native` locally and strict CI (`strict_chain=true`) on `feat/phase2-state-cutover`.
  - Merge [spankyed/apack#677](https://github.com/spankyed/apack/pull/677) to `main` and archive this goal doc.

### Parallel sibling-repo PRs (tracked here so nothing falls through the cracks)

| PR | Repo | Scope | Blocks `#677`? |
|---|---|---|---|
| **PR S1** | `spankyed/apack-link` | P2 ergonomics: `[Symbol.dispose]()`, `Link.drain()`, `stream(duplex, { initialBytes })`, `Sending` symmetry | No |
| **PR S2** | `spankyed/apack-state` | Archive/mark shipped the 4 completed P1/P2 docs in `docs/planned/` (`state-invariants`, `local-work-streaming-and-policies`, `wire-correlation-ids`, `whole-app-graph-verification`); P3 (`drain(handle)`, flight recorder, `run` combinators) stays on-demand | No |
| **PR S3a** | `spankyed/elmdb` + `hardwood` | Review/merge `elmdb` `#297–#308` on `feat/elmdb-v3` (confirm `#298` links `apack-state/docs/deferred/step-replay-on-write-conflict.md` and closes §14 as `cursor(name)`), land the 6 `hardwood` door additions | No |
| **PR S3b** | `spankyed/apack-state` + `spankyed/apack` | Once `elmdb` v3 lands: implement `scan` + `otherProcess` in `apack-state/checks/store-elmdb.mts` and run `write-conflict-check.mts` on both stores; update `monorepo` `projections.ts` to `cursor(name)` / `Tx::reads_from()` and pin `elmdb` v3 via `npm run deps:pin` | No |
