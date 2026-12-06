# Features — Systems & Surfaces

A **feature** is the primary unit of pack functionality. A full feature bundles a backend system (`@apackdev/state` machine), a frontend surface (sidebar tab with canvas/panel UI), settings, and services into a single declaration. A feature can also omit `surface` to register a **headless system-only feature** for an independent backend domain, or omit `system` for a frontend-only surface.

## Scaffolding

```bash
# Full feature (backend system + frontend surface + settings form)
apack pack add feature bookmarks --description "Save and organize bookmarks." --label "Bookmarks" --icon "Bookmark"

# Headless system-only feature (backend system + contract, no surface)
apack pack add feature git --description "Git repository operations." --system-only
```

| Flag | Default | Effect |
|---|---|---|
| `--description` | Required | Nonblank feature purpose |
| `--system-only` | off | Scaffolds only `be/` (`system.ts`, `contract.ts`, `types.ts`, `repository/index.ts`) and its system spec, omitting `surface` and `settings` in `apack.json` |
| `--label <Label>` | derived from the name | The surface's display label in the manifest (cannot combine with `--system-only`) |
| `--icon <LucideIcon>` | `Box` | The Lucide icon declared in the manifest and imported by generated bindings (cannot combine with `--system-only`) |
| `--designation <role>` | none | Writes `"designation"`: the role the feature plays, which need not be its name |

The feature name is the feature id: it must match `^[a-z][a-zA-Z0-9]*$` (a lowercase letter, then letters and digits: `notes`, `calendarEvents`), because it becomes an identifier in generated code, and part of the feature's ref, `<packId>/<featureId>`.

Without `--system-only`, this creates:

```
src/features/bookmarks/
  be/
    contract.ts                  # Declared system contract (leaf module)
    system.ts                    # Backend @apackdev/state machine
    types.ts                     # Shared types
    repository/
      index.ts                   # bookmarksQueries / bookmarksCommands (declared in apack.json repositories)
  fe/
    contract.ts                  # Declared surface contract (leaf module)
    state.ts                     # Frontend @apackdev/state machine
    canvas/
      list.vue                   # Main view component (uses useState('bookmarks'))
    settings.vue                 # Settings panel
tests/features/bookmarks/be/
  system.spec.ts                 # System test on @apackdev/testing/harness — a spec's path
                                 # mirrors the source it covers
```

It also adds the feature to `apack.json` and regenerates `__generated__/`. A pack without `tests/setup.ts` also gets the unit test setup the system test runs on: `tests/setup.ts`, `vitest.config.ts` when it has no Vitest config, and the test dev dependencies.

## Backend system

Every system is a `@apackdev/state` machine defined with `state` from `#generated/state.ts` (bound to the pack's typed `PackNet`) that communicates over the host event bus.

### Defining a system

```typescript
// src/features/bookmarks/be/contract.ts — the contract, which apack.json names at features.<id>.system.contract
import type { IncomingBookmarksEvents, OutgoingBookmarksEvents } from './types.ts';

export type Contract = {
  incoming: IncomingBookmarksEvents;
  outgoing: OutgoingBookmarksEvents;
};
```

```typescript
// src/features/bookmarks/be/types.ts — the events (SEND_STATE is the app's; no system declares it)
export type IncomingBookmarksEvents =
  | { type: 'CREATE_BOOKMARK'; url: string; title: string };

export type OutgoingBookmarksEvents =
  | { type: 'BOOKMARKS_CONNECTED'; data: BookmarkDTO[] }
  | { type: 'BOOKMARK_CREATED'; bookmark: BookmarkDTO };
```

```typescript
// src/features/bookmarks/be/system.ts
import { state } from '#generated/state.ts';
import type { IncomingOnlyEventsOf } from '@apackdev/sdk/events';
import type { HostLifecycleEvents, StateMatchesContract } from '@apackdev/sdk/framework';
import type { Contract } from './contract.ts';

type BookmarksEvent =
  | IncomingOnlyEventsOf<Contract>
  | Extract<HostLifecycleEvents, { type: 'SEND_STATE' }>;

export const bookmarksSystem = state<{}, BookmarksEvent>()({
  on: {
    SEND_STATE: (_, { broadcast }) => {
      broadcast('bookmarks', {
        type: 'BOOKMARKS_CONNECTED',
        data: [],
      });
    },
    CREATE_BOOKMARK: ({ url, title }, { broadcast }) => {
      const bookmark = createBookmark(url, title);
      broadcast('bookmarks', { type: 'BOOKMARK_CREATED', bookmark });
    },
  },
});

const _contractMatches: StateMatchesContract<typeof bookmarksSystem, Contract> = true;
void _contractMatches;

// Default-export the state — this is what the manifest loads. The generated pack entry checks that
// this machine matches the contract apack.json names.
export default bookmarksSystem;
```

The system's identity is its feature's, which the manifest names it under, and runs at the feature's ref, `<packId>/<featureId>`; code names it by the feature id (see below). `StateMatchesContract<typeof bookmarksSystem, Contract>` verifies at compile time that the machine's events and asks match the contract `apack.json` declares.

The build materializes each endpoint's event names into `eventContracts` in the snapshot. Systems record
`incoming` and `outgoing`; surface `receives` combines its own system's outgoing events with its declared
inbox. Shared SDK lifecycle events are implicit in both protocols. `apack pack info --json` exposes this
under `build.metadata.eventContracts` without importing pack modules or requiring authored sources.
An installed build missing a declared endpoint's contract is refused; an unbuilt source preview reports
that metadata as unavailable. The catalog retains contracts when an owner is disabled or its runtime
fails. Runtime availability remains separate from this declaration inventory.

The contract is a **declared type**, not a value, and it lives in a leaf module of its own. `apack.json` names it at `features.<id>.system.contract` (`"src/features/bookmarks/be/contract.ts#Contract"`), and the build reads the type from there without running or resolving the machine. Its fields:

| Field | What it is |
|---|---|
| `incoming` | what anything outside the system sends it: another system, a surface, a dependent pack. Use `never` or omit when the system only answers `asks` or broadcasts |
| `internal` | private child-report events that reach the machine's event union and nothing a dependent pack can see, so they can't be sent from outside. Optional |
| `outgoing` | every event the system sends to its own surface, and the one place they're declared: the build types `broadcast` from it and lists what each surface receives. Required (`never` for a headless system-only feature) |
| `asks` | what the system answers — a read, a write, a command — each with what it takes, what it answers with and how it may fail (see [Asks](#asks)). Optional |
| `context` | optional context type metadata, `{}` when omitted |

`HostLifecycleEvents` (`@apackdev/sdk/framework`) holds the host-pushed lifecycle events a system may opt into handling: `SEND_STATE`, `CLIENT_CONNECTED`, `PACK_CHANGED`, `DATA_REPLACED`, `DATA_CHANGED_ELSEWHERE`, and `FEATURE_SETTINGS_UPDATED`. Extract only the ones your system handles into its event union; no contract declares them.

### Headless system-only features (no `surface`)

When a pack has a multi-panel surface (or several surfaces) backed by independent backend domains — such as git, file search, terminal sessions, or an external API client — register each independent backend domain as its own **headless system-only feature** in `apack.json` (with `system` + `contract` and no `surface`):

```json
{
  "features": {
    "workspace": {
      "description": "Multi-panel workspace surface.",
      "surface": {
        "label": "Workspace",
        "icon": "FolderCode",
        "state": "src/features/workspace/fe/state.ts",
        "canvas": "src/features/workspace/fe/canvas/main.vue",
        "contract": "src/features/workspace/fe/contract.ts#Contract"
      }
    },
    "git": {
      "description": "Git status, diffs, and commits.",
      "system": {
        "entry": "src/features/git/be/system.ts",
        "contract": "src/features/git/be/contract.ts#Contract"
      },
      "types": "src/features/git/be/types.ts"
    },
    "search": {
      "description": "Full-text workspace search.",
      "system": {
        "entry": "src/features/search/be/system.ts",
        "contract": "src/features/search/be/contract.ts#Contract"
      },
      "types": "src/features/search/be/types.ts"
    }
  }
}
```

Scaffold one directly with:

```bash
apack pack add feature git --description "Git status, diffs, and commits." --system-only
```

Why split independent backend domains into headless features instead of nesting them behind one parent system:

- **Direct `PackNet` addressing:** codegen adds every feature with a `system` to `PackNet['systems']` whether or not it has a `surface`. Any surface or child machine in the pack calls `load('git', 'GET_GIT_STATUS', ...)` or `call` / `ask('search', 'SEARCH_FILES', ...)` directly — no parent god-router forwarding dozens of asks through a delegation wrapper.
- **No sidebar tab or frontend bundle overhead:** omitting `surface` registers no sidebar item and emits no frontend binding for that feature.
- **Independent lifecycle and testing:** each domain owns its own contract, repositories, and `startApp({ systems: ['git'] })` unit specs without booting unrelated subsystems.
- **Pushing news to a surface:** a headless system sets `outgoing: never` in its own contract. If it needs to notify a surface of external news (such as a repository watcher firing), declare that event in the target surface's `inbox` (`SurfaceInbox<{ pack: { type: 'REPOSITORY_CHANGED' } }>`) and send it from machine handlers with `scope.broadcast('workspace', { type: 'REPOSITORY_CHANGED' })` (or module-level `broadcast` from `#generated/events.ts` in non-machine backend services and callbacks).

### Key rules

- **Keep contracts in their own modules.** A system entry uses its default export. Surface state and component targets use default exports or explicit `path#exportName` references. Events come from the contract; your pack's typecheck reports a machine built from a different contract.
- **Always handle `SEND_STATE`, and usually nothing else** — the app asks every system for its state whenever anything could have changed what it holds: a frontend connected, a pack was installed, updated, enabled, disabled, uninstalled or rebuilt while the app runs, its content were imported from Settings, or the data was reset or restored from a backup. Answer by broadcasting the full state your surface starts from; the surface doesn't need to ask for it. Because the ask is the same whatever caused it, you write it once and stay correct as new causes are added — including ones that didn't exist when your pack was written. An installed pack with frontend code (an FE entry or surfaces) is asked once each window has tried loading that frontend, at startup, on activation and when the window reconnects, whether the load added surfaces or failed; every system of the pack is asked, those without a surface too. Every open window receives what you send, not only the one that asked.
- **Derive rows with a projection, not a fact handler.** `defineProjections` (`features.<id>.projections`) runs in the write's own unit and catches up on what other processes commit, so it holds whoever wrote the row. `apply` and `rebuild` hold the write lock, so keep them quick.
- **Handle a fact only for what publishing cannot fix** — `CLIENT_CONNECTED`, `PACK_CHANGED { packId }`, `DATA_REPLACED` and `DATA_CHANGED_ELSEWHERE` are delivered before the ask that follows them, for work that re-sending data cannot do: tearing down something held over rows that are gone, or tracking whether a client is attached. If your answer to one of them would be "send my data again", delete it and handle `SEND_STATE` instead.
- **Use `broadcast()` to send to the frontend** — inside machine handlers use step-atomic `scope.broadcast(name, event)`; in non-machine backend services and callbacks use module-level `broadcast(name, event)` from `#generated/events`. Both route the event through the bus to the surface that name stands for, in **every** window showing it (a surface runs once per window). The renderer's own `sendToSurface(name, event)`, from `#generated/events`, goes to one window's actor instead. It's dropped while no client is connected, which is also why the app doesn't ask a system to publish until one is. Both accept only the events that surface receives. Don't import `broadcast` from `@apackdev/sdk/events`, whose untyped version accepts any event. Only features that have a `surface` are named there: a feature with a system and no surface has nothing to receive events, so it gets no key. A surface that should also take events from another feature or another pack declares them itself, in the `inbox` half of its `Contract` — the receiver says what it handles, so a pack widens only its own surfaces.
- **An event arrives exactly as you sent it** — where it goes travels beside it (`{ to, event }`), so any field name is yours to use, `surfaceId` included.

### Communication patterns

Your code names features: your own by id (`'bookmarks'`), and every other as `<packId>/<featureId>` (`'default-setup/logs'`; the app is the pack `host`, so its surface is `'host/application'`). Every API that reaches a system or surface takes that name. A feature's system and surface both run under its ref, `<packId>/<featureId>`, the same spelling you write for another pack's features: a bare name is only short for your own pack's. Actions name systems and surfaces `<packId>/<featureId>`, their own pack's included (see [`services.emitter`](services-and-data.md#host-services)).

| To | Use |
|---|---|
| send to a surface from a system | `scope.broadcast(name, event)` in machine handlers (or `broadcast(name, event)` from `#generated/events` in non-machine services/callbacks) — every window |
| send to a surface from the frontend | `sendToSurface(name, event)` (`#generated/events`) — this window |
| send to a system, from a surface or from another system | `scope.tell(name, event)` in machine handlers (or `tell(name, event)` from `#generated/events` in non-machine services/callbacks), typed with the events that system declares |
| send to whichever system plays a role | `scope.tell({ role }, event)` in machine handlers (or `tell({ role }, event)` in non-machine code): `tell({ role: 'brain' }, { type: 'TRIGGER_BRAIN_EVENT', eventType })` fires a flow event |
| read and send to your surface (or its children) from Vue components | `useState('<feature>')` from `#generated/state-fe` (built on `@apackdev/state/vue`): returns `{ state, send, child }`. For a child started via `starts`, bind directly with `useState(() => child('detail'))` and send to the child directly (see [Direct child addressing in Vue](#direct-child-addressing-in-vue)) |
| read another surface's state | `useState('<feature>')` from `#generated/state-fe` for your own pack's surfaces in Vue components; `useSurfaceState(name, selector)` / `readSurfaceState(name, selector)` from `#generated/fe` for cross-pack published contracts or detached effect scopes. Your own pack's surfaces are always running, so the value is never `undefined`; a dependency's frontend may still be loading, so reading one of its surfaces gives `undefined` until it arrives, and fills in when it does |
| declare what other surfaces may send yours | the `inbox` half of your surface's `Contract`, a declared type in a leaf module `apack.json` names at `features.<id>.surface.contract`: `export type Contract = { state: MyContext; inbox: SurfaceInbox<{ public: MyInbox }> }`. Your own feature's system needs no declaration — its outgoing events are already your surface's. The `public` half is what a pack that depends on yours may send, and what types `sendToSurface` and `openSurface`. The leaf imports no machine, so codegen can read the contract without resolving one |
| offer another of your features your surface's state or events | put them in your surface's `Contract` — `state` is read through the generated readers, `inbox` types the sends. A feature imports nothing of another feature's frontend (`check:specifiers`), so the contract is the whole of what crosses |
| open a surface, optionally handing it events | `openSurface(name, event?)` (`#generated/fe`), which takes only the names your pack can write: its own features' and its dependencies'. The events are that surface's inbox, the same `sendToSurface` takes — this hands them to its actor too |
| open a surface a piece of data names (a link's target) | `untypedOpenSurface(ref, event?)` (`@apackdev/sdk/fe`). It throws for a string that isn't a `<packId>/<featureId>`; otherwise the app opens the surface, waiting while the pack that provides it is still loading, and tells the user if no installed pack provides it |

Inside `@apackdev/state` machine handlers (`be/system.ts`, `fe/state.ts`, and child machines), use step-atomic `scope.tell(...)` and `scope.broadcast(...)` (importing module-level `tell`/`broadcast` from `#generated/events` in machine files is rejected by `state-module-sends`). In non-machine services, callbacks, and Vue components, import `tell` / `broadcast` from `#generated/events`:

```typescript
// In non-machine backend services or callbacks:
import { broadcast, tell } from '#generated/events.ts';

// System -> Surface (via bus)
broadcast('bookmarks', { type: 'BOOKMARK_CREATED', bookmark });

// System -> System (via bus), checked against what the tags system declares it receives
tell('tags', { type: 'SOME_EVENT' });
```

Non-machine frontend code (such as actions or helpers outside state machines) sends events to systems with `tell` from `#generated/events`:

```typescript
import { tell } from '#generated/events.ts';

// Surface -> System: this pack's systems by feature id, a dependency's as <dependency>/<feature>
tell('bookmarks', { type: 'CREATE_BOOKMARK', url, title });
tell('default-setup/notes', { type: 'EMPTY_TRASH' });
```

`tell` accepts only systems of your pack and its dependencies, and only the events each one declares (its contract's `incoming`); a missing field is reported against the event its `type` names. Each send names one system and one event type: a `systemId` or `type` typed as a union is rejected. A bare name is your own feature (`'bookmarks'` is `my-pack/bookmarks`). A dependency's system is always named with the dependency's id, so a feature of yours may share its name: `'notes'` is your own, `'default-setup/notes'` default-setup's. The app checks target and event-name membership against the accepted endpoint contract. The generated system inbox contains the contract's `incoming`, explicit `system.events.incoming` additions, and shared SDK lifecycle events. Private machine handlers do not define a public inbox; backend event diagnostics do not validate payloads or authorize senders.

Backend code that needs the connection or every incoming event subscribes with `onConnected(callback)` and `onIncoming(callback)` from `@apackdev/sdk/events`; each returns an unsubscribe function. Log entries arrive through `onLog(callback)` from `@apackdev/sdk/logger`.

### Asks

**Something a surface or another system needs an answer to is an ask.** A read the engine cannot watch (a file on
disk, the run history), a write the surface holds its views behind, a command whose outcome the user is shown: each
is declared in the system's contract under `asks`, keyed by its event type.

```typescript
// be/contract.ts
export type Contract = {
  incoming: IncomingBookmarksEvents;
  outgoing: OutgoingBookmarksEvents;
  asks: {
    // What it takes beside `type`, what it answers with, and the ways it may fail that an asker can act on
    RENAME_BOOKMARK: {
      args: { id: string; name: string };
      answer: { name: string };
      refuses: { 'name-taken': { existingId: string } };
    };
    // No `answer`: answered only that it was done
    DELETE_BOOKMARK: { args: { id: string } };
  };
};
```

The system declares its asks type parameter (`NormalizeAsks<ContractAsks<Contract>>`) and answers them in `answers`
(at the root or in substates) — `StateMatchesContract` verifies the state's declared `Asks` type parameter against
`Contract['asks']`, while TypeScript checks each `answers` handler against those declared asks. **A handler returns
its answer (or `answered(answer, next)` to update state atomically) and throws `scope.refuse(...)` for a declared
refusal**; no path through it can leave the asker waiting:

```typescript
// be/system.ts
import { state } from '#generated/state.ts';
import type { ContractAsks, IncomingOnlyEventsOf, NormalizeAsks } from '@apackdev/sdk/events';
import type { StateMatchesContract } from '@apackdev/sdk/framework';
import { repository } from '#generated/repository.ts';
import type { Contract } from './contract.ts';

export const bookmarksSystem = state<
  {},
  IncomingOnlyEventsOf<Contract>,
  NormalizeAsks<ContractAsks<Contract>>
>()({
  answers: {
    RENAME_BOOKMARK: (args, { refuse }) => {
      const existing = repository.bookmarkQueries.byName(args.name);
      if (existing) throw refuse('name-taken', 'Another bookmark has that name', { existingId: existing.id });
      repository.bookmarkCommands.rename(args.id, args.name);
      return { name: args.name };
    },
    DELETE_BOOKMARK: (args) => {
      repository.bookmarkCommands.delete(args.id);
    },
  },
});

const _contractMatches: StateMatchesContract<typeof bookmarksSystem, Contract> = true;
void _contractMatches;

export default bookmarksSystem;
```

`answers` goes at the root for a system that takes an ask in every state, or inside a substate for one taken only
while active there. Each handler receives `(args, scope)` where `scope` provides `data`, `snapshot`, `refuse`,
`progress` (for asks declaring `progress`), `signal` (aborts when the asking window goes or the caller cancels),
`ask`, `tell`, `broadcast`, `sleep`, and `onExit` (registers cleanup for when the state exits).

An ask ends with its answer or with a failure: `{ kind, message }` and whatever data its kind declares. Every ask
may also fail as `failed` (an unhandled throw), `unavailable` (no active state handles it), `abandoned` (the
responder left before answering), or `disconnected` (the link closed). A failure nobody asked about is reported to
the user; a success nobody asked about goes nowhere. A cancelled ask is not answered.

| To ask | Use |
|---|---|
| from a surface machine, for a standing read driven by data | `loads: (load) => ({ ... })` — re-runs when `from` fields change, cancels when `args` returns nothing or the state exits |
| from a surface machine, for an imperative write or command | `calls: ({ one, each, many }) => ({ ... })`, triggered from handlers with `call(name, ...)` and tracked on `snapshot.pending` |
| from a surface or system machine's `run` / `answers` | `await scope.ask('bookmarks', 'RENAME_BOOKMARK', { id, name })` — resolves to an `Outcome` and cancels automatically if the state exits |
| from a component | send an event to the owning state (or child state via `useState(() => child(...))`) and read `state.pending` and `state.data` |
| from backend code outside a machine | `await ask(name, event, { signal?, heard? })` (`#generated/events`), resolving to an `Outcome` |

A spec driving the whole system asks with `app.ask(system, event, { client?, signal?, heard? })`, which resolves to
the `Outcome`. The `ask-answers` pack rule refuses an `ASK_ANSWERED`, `ASK_FAILED` or `ASK_PROGRESS` written by hand
in a pack's source: they are how an answer travels, and never a pack's to write.

### Standing reads (`follows` / `loads`) and substate-scoped `calls`

Keep reads, writes, and lifetimes declarative so `@apackdev/state` manages cancellation and subscriptions for you:

- **Field-gating `follows` and `loads`:** return nothing (`if (!id) return; return { id };`, or `null` / `false`) from `args` when a required field is absent. Returning nothing stops any active view subscription or in-flight read, and starts it again automatically when a `from` field changes to a valid value:

```typescript
follows: (follow) => ({
  detail: follow('bookmarks', 'detail', {
    from: ['selectedId'],
    args: ({ selectedId }) => {
      if (!selectedId) return;
      return { id: selectedId };
    },
    updated: (update) => (update.ok ? { data: { detail: update.value } } : undefined),
  }),
}),
```

- **Mode-gating `{}`-arg reads with substates:** when a `follow` or `load` takes `{}` (no per-record id, such as workspace status or a schema overview) and should run only while the feature is in a particular mode, declare it on a substate rather than gating `args: () => (isOpen ? {} : null)` with a boolean or counter flag in root `data`. Entering the substate starts the read or view automatically; leaving it stops and cancels it cleanly.
- **Substate-scoped `calls` for grouped cancellation:** declare `calls` on the substate that owns them (such as `open` or `searching`). Leaving that substate automatically cancels every in-flight call declared on it — no manual `cancel(...)` loop across individual slots:

```typescript
type WorkspaceShape = {
  data: { error: string | null };
  states: {
    closed: {};
    open: {
      data: { selectedId: string | null; status: Status | null };
      calls: {
        rename: { readonly one: { id: string; name: string } };
        delete: { readonly each: { id: string } };
      };
    };
  };
};

const workspaceState = state<WorkspaceShape, WorkspaceEvent>()({
  initial: 'closed',
  data: { error: null },
  states: {
    closed: {},
    open: {
      data: { selectedId: null, status: null },
      // Starts on entering `open`, stops automatically when leaving `open`
      loads: (load) => ({
        status: load('git', 'GET_GIT_STATUS', {
          done: (outcome) =>
            outcome.ok ? { data: { status: outcome.value } } : { data: { error: outcome.failure.message } },
        }),
      }),
      // Leaving `open` cancels any in-flight `rename` and every active `delete` key together
      calls: ({ one, each }) => ({
        rename: one('bookmarks', 'RENAME_BOOKMARK', {
          done: (outcome) => (outcome.ok ? undefined : { data: { error: outcome.failure.message } }),
        }),
        delete: each('bookmarks', 'DELETE_BOOKMARK', {
          args: (_id, input) => input,
          done: (outcome) => (outcome.ok ? undefined : { data: { error: outcome.failure.message } }),
        }),
      }),
      on: {
        RENAME: ({ id, name }, { call }) => { call('rename', { id, name }); },
        DELETE: ({ id }, { call }) => { call('delete', id, { id }); },
        CLOSE: () => ({ at: 'closed' }),
      },
    },
  },
});
```

### Logging and errors

- `createLogger(source)` from `@apackdev/sdk/logger` logs with your source; its entries reach the app's log. `createLogger(source, { debug: true })` logs `debug` messages only while `setDebugEnabled(source, true)` is in effect (on by default outside production). Backend pack code doesn't call `console.*`.
- `reportError({ error, source, title?, operation?, entityId?, severity?, userMessage? })` logs an error and shows it to the user. A flow step passes `step: { phase, runNodeId, nodeId, … }` instead: the error is recorded on the step's run node and shown in the flow, and `reportError` returns it for `actor.send({ type: 'ERROR', error })`.

## Frontend surface

### Defining a surface

Declare the surface under its feature in `apack.json`. Codegen combines this data with the referenced
machine and views; the host addresses it at `<packId>/bookmarks`.

```json
"surface": {
  "label": "Bookmarks",
  "icon": "Bookmark",
  "state": "src/features/bookmarks/fe/state.ts",
  "canvas": "src/features/bookmarks/fe/canvas/list.vue"
}
```

A module path uses its default export. Use `path#exportName` for a named machine or component export.
A component target can instead be `{ "entry": "path", "load": "lazy" }` to preserve lazy view loading.
A custom icon uses `{ "entry": "src/icon.vue" }`; a string icon names a Lucide export.
A routed canvas uses `{ "routes": { "list": "src/list.vue", "view": "src/view.vue" } }`.
Discovery reads these declarations without loading the machine or component modules.

### Surface declaration

| Field | Required | Meaning |
|---|---|---|
| label | yes | Sidebar label |
| state | yes | Machine module/default or named-export target |
| icon | no | Lucide name or custom component target |
| canvas | no | Component target or routes map |
| panel, chat | no | Component targets |
| isPinned | no | Initial pinned placement |
| hotkeys | no | `{ action, global? }` per shortcut action |
| options | no | `{ headerClass?: string }` |
| fallbackPanel | no | `{ label, toggle: { type }, isShown: "path#exportName" }`; the predicate is handed the surface as `useState` gives it, `{ at, data }`, and executes only at runtime |
| contract | no | Leaf module/type export for published state and inbox |
| default | no | Startup default claim |
| defaultVisible | no | Initial navigation visibility before the user's override |

Custom settings forms are declared independently at `features.<id>.settings.form`.

### Frontend state machine

```typescript
// src/features/bookmarks/fe/state.ts
import { state } from '#generated/state.ts';
import type { BookmarksContext, BookmarksInbox } from './contract.ts';

// The feature's name, which this pack's code sends to and opens the surface by (`openSurface` from #generated/fe)
export const id = 'bookmarks';

type BookmarksEvent =
  | BookmarksInbox
  | { type: 'BOOKMARKS_CONNECTED'; data: BookmarkDTO[] }
  | { type: 'BOOKMARK_CREATED'; bookmark: BookmarkDTO };

const bookmarksState = state<{ data: BookmarksContext }, BookmarksEvent>()({
  data: { ready: false, items: [] },
  on: {
    BOOKMARKS_CONNECTED: ({ data }) => ({ data: { ready: true, items: data } }),
    BOOKMARK_CREATED: ({ bookmark }, { data }) => ({ data: { items: [...data.items, bookmark] } }),
  },
});

export default bookmarksState;
```

### Reading the machine in a component

```vue
<script setup lang="ts">
import { useState } from '#generated/state-fe.ts';

const { state: bookmarks, send } = useState('bookmarks');
</script>

<template>
  <p>{{ bookmarks.data.items.length }} bookmarks</p>
  <button @click="send({ type: 'BOOKMARK_CREATED', bookmark })">Add</button>
</template>
```

`state.data` is the machine's frozen data, `state.at` is the active state path (`'open.editing'` for a nested state),
and `state.pending` tracks in-flight `calls` (`boolean` for `one`, `Record<string, true>` for `each`, `number` for
`many`). Whatever reads a field — a template, a `computed`, a `watch(() => bookmarks.value.data.items, …)` — runs
again only when the machine replaces that field. The fields are read-only, so show values with `:value` and change
them by calling `send(...)`, not `v-model`.

### Direct child addressing in Vue

When a surface machine decomposes panel or per-item state into child machines using `starts`, **bind components
directly to each child actor and call `send(...)` on the child directly** — never forward child UI events through a
parent surface trampoline:

```typescript
// src/features/workspace/fe/state.ts
import type { Each } from '@apackdev/state';
import { state } from '#generated/state.ts';
import { composerState } from './composer.ts';
import { itemState } from './item.ts';

type WorkspaceShape = {
  data: { openIds: string[] };
  starts: {
    composer: typeof composerState;
    item: Each<typeof itemState>;
  };
};

const workspaceState = state<WorkspaceShape, WorkspaceEvent>()({
  data: { openIds: [] },
  starts: (start) => ({
    composer: composerState,
    item: start(itemState, { each: 'openIds', given: (id) => ({ id }) }),
  }),
});

export default workspaceState;
```

```vue
<!-- src/features/workspace/fe/ComposerPanel.vue -->
<script setup lang="ts">
import { useState } from '#generated/state-fe.ts';

const props = defineProps<{ itemId: string }>();

const { child } = useState('workspace');
// Fixed child: bind once and send directly to it
const { state: composer, send: sendComposer } = useState(() => child('composer'));
// Keyed `each` child: follows `props.itemId`; `state` is undefined while that key is not started
const { state: item, send: sendItem } = useState(() => child('item', props.itemId));
</script>

<template>
  <button v-if="composer" @click="sendComposer({ type: 'COMMIT', message })">Commit</button>
  <button v-if="item" @click="sendItem({ type: 'REFRESH' })">Refresh item</button>
</template>
```

Keep child interactions local to the child:

- **Components talk directly to the child they render** via `useState(() => child('...'))` (or nested `useState(() => commitChild('history'))`) and call that child's `send(...)`.
- **Never mirror a child's event union on the parent** just to re-dispatch `tell(child('...'), event)` — that creates a brittle forwarding trampoline.
- **Use `report(...)` upward only** when a child needs to inform its parent of an outcome that affects sibling state or parent transitions.

Given a getter, `useState(() => child(...))` follows the child handle automatically as props or active substates
change, and `state` is `undefined` while that child is not running. A machine is mirrored once however many
components read it.

### Useful SDK utilities

```typescript
import { safeEvents } from '@apackdev/sdk/fe';       // Typed event handling
import breadcrumb from '@apackdev/sdk/fe';             // Navigation breadcrumbs
import { breadcrumbWithParams } from '@apackdev/sdk/fe'; // Parameterized navigation
```

## Settings

Each feature declares a JSON Schema and explicit defaults in `apack.json`; forms remain custom:

```json
{
  "features": {
    "bookmarks": {
      "description": "Save and organize bookmarks.",
      "settings": {
        "schema": {
          "type": "object",
          "properties": {
            "syncInterval": {
              "type": "integer",
              "minimum": 1
            }
          },
          "required": [
            "syncInterval"
          ],
          "additionalProperties": false
        },
        "defaults": {
          "syncInterval": 300
        }
      },
      "surface": {
        "label": "Bookmarks",
        "icon": "Bookmark",
        "state": "src/features/bookmarks/fe/state.ts",
        "canvas": "src/features/bookmarks/fe/canvas/list.vue",
        "defaultVisible": true
      }
    }
  }
}
```

- `surface.default: true` claims the initial default. At most one feature per pack may claim it. Across packs, enabled native claims precede installed claims, then fully qualified feature refs sort in English lexical order. Selection uses declarations, so a faster frontend import cannot take another pack's default. A saved destination, popout target or explicit navigation takes precedence; the host remains usable while the selected frontend loads.
- `surface.defaultVisible` controls whether the sidebar tab shows by default (it shows when omitted). What the user shows or hides is the app's own state, kept by the host (`host/application`), and wins over it.
- The host stores overrides under `features.<packId>/<featureId>`; the declaration does not repeat that ID.
- Settings use JSON Schema draft-07 and required explicit `defaults`. Invalid declarations fail the build and registration; invalid changed values are refused at the shared store. Validation does not coerce, populate defaults or transform values. See [Feature settings](manifest.md#feature-settings).
- The settings are defaults: when your pack is enabled they join the app's defaults, and what the user changes is stored over them. Disabling the pack leaves its discovered definitions and defaults available; a new version's defaults apply to every key the user didn't change.
- Codegen derives the read and write types from the schema. Backend code uses `featureSettings.forFeature('bookmarks')` from `#generated/settings.ts`; components use `useSettings('bookmarks')` from `#generated/settings-fe.ts`. Own features use bare IDs; dependencies use `<packId>/<featureId>`. Only features declaring a settings schema are accepted. The frontend module loads no schemas or backend services.

```typescript
import { featureSettings } from '#generated/settings.ts';
const bookmarks = featureSettings.forFeature('bookmarks');
const interval = bookmarks.get().syncInterval; // number
bookmarks.set({ path: ['syncInterval'], value: 600 });
bookmarks.reset(); // removes overrides; applies the current defaults
const stop = bookmarks.onChange(value => console.log(value.syncInterval));
// Call stop() when this backend consumer is disposed.
```

Pack-wide groups are declared under `extensions.settings`, using the same `schema`, `defaults`, and
optional `form` contract. Backend code uses `packSettings.forGroup('assistant')` from
`#generated/settings`; frontend code uses `usePackSettings('assistant')` from `#generated/settings-fe`.
Their values live at `packs[packId][groupId]`, so two packs can declare `assistant` independently.
Bare selectors address the importing pack; qualified selectors name a declared dependency or the
importing pack explicitly. `access: "owner"` makes dependency handles read-only in generated types;
shared read/write/reset is the default. App preferences remain host-owned at `app`.

Setting a value equal to its current default records a choice. Reset removes that choice and follows
future defaults. Settings consumers and subscriptions work independently of opening the Settings view.

The host's advanced JSON editor shows the complete effective document (`app`, `packs`, `features`).
Installed declarations supply completion, descriptions and validation, including disabled packs.
Saving records the entire document as explicit choices; omitted required fields are errors rather than
requests to inherit defaults. Use the settings reset controls to resume following defaults. Unavailable
owners remain visible and may be retained or removed, but their values cannot be edited until their
declarations are available again. Backup files contain sparse overrides and use the import contract.

In a component, `useSettings('bookmarks')` returns a reactive `value` (undefined until loaded), typed `set`, and `reset`. It must run in a component or effect scope; disposal stops its subscription. `useAppSettings()` from `#generated/settings-fe.ts` returns the same handle for host app preferences, using the pack's accepted caller access. Generated handles refuse writes after unload. Ambient SDK reads do not grant a write connection.

Custom forms type their props with `SettingsOf<'bookmarks'>` and their `update-setting` payload with `SettingUpdate<'bookmarks'>`, both from `#generated/settings-fe.ts`. Paths address object fields, including record keys, up to six levels; replace arrays as a whole. Each path is paired with its field's value type. Runtime validation remains authoritative. Forms emit updates to their host owner, which supplies validation results and reset behavior. `useSettingsSave(writer)` from `@apackdev/sdk/fe` tracks requests through an explicitly supplied writer; one form cannot mark another saved or implicitly borrow window administration.

Custom forms can use `useSettingsDraft` from `@apackdev/sdk/fe` for an editable copy of a JSON settings field:

```typescript
import { useSettingsDraft } from '@apackdev/sdk/fe';
const tags = useSettingsDraft(() => props.settings.tags);
// Save explicitly: emit('update-setting', { path: ['tags'], value: tags.value });
```

Draft edits never mutate the settings snapshot. A persisted change to the selected field replaces its draft,
including after a reset; unrelated or equivalent snapshots preserve pending edits, regardless of object key order.
Array order is significant. Values must be JSON-compatible (or `undefined`). The composable requires a component
or effect scope; disposal stops its watcher. It does not save automatically.

The host's raw `services.settings` and frontend settings port support migrations, app-wide sections, and transport. Ordinary feature code uses the generated accessors.
- When a feature's settings change, however they changed (a setting, the settings replaced or reset, a pack's defaults coming or going), its system gets `FEATURE_SETTINGS_UPDATED { settings, changes }` (`changes`: what changed in each list, by its key) and its surface `FEATURE_SETTINGS_UPDATED { settings }`. Every system and surface receives it, like `SEND_STATE`: nothing declares it, and a feature without a system or a surface just doesn't get that half.

## Manifest entry

`apack.json` is a feature's only configuration. The entry `apack pack add feature` writes:

```json
{
  "description": "Save and organize bookmarks.",
  "settings": {
    "schema": { "type": "object", "additionalProperties": false },
    "defaults": {},
    "form": "src/features/bookmarks/fe/settings.vue"
  },
  "system": {
    "entry": "src/features/bookmarks/be/system.ts",
    "contract": "src/features/bookmarks/be/contract.ts#Contract"
  },
  "surface": {
    "label": "Bookmarks",
    "icon": "Bookmark",
    "state": "src/features/bookmarks/fe/state.ts",
    "canvas": "src/features/bookmarks/fe/canvas/list.vue",
    "defaultVisible": true,
    "contract": "src/features/bookmarks/fe/contract.ts#Contract"
  },
  "types": "src/features/bookmarks/be/types.ts",
  "services": {},
  "repositories": {
    "bookmarksQueries": "src/features/bookmarks/be/repository/index.ts#bookmarksQueries",
    "bookmarksCommands": "src/features/bookmarks/be/repository/index.ts#bookmarksCommands"
  }
}
```

A feature can omit `system` (frontend-only) or `surface` (a [headless system-only feature](#headless-system-only-features-no-surface) for an independent backend domain). `services` and `repositories` are optional. Surface presentation, pane references and shortcut descriptors live in the manifest; codegen supplies the bound `SurfaceDefinition`. Each service entry names the service object a module exports, `"bookmarks": "src/features/bookmarks/be/services/bookmarks.ts#bookmarksService"` (see [Services](services-and-data.md#services)); repositories work the same way (see [Repository pattern](services-and-data.md#repository-pattern)).

Other feature fields:

| Field | Effect |
|---|---|
| `system.events.incoming` | Explicit routing additions besides the contract's typed `incoming` and shared SDK lifecycle events |
| `description` | Required nonblank purpose, displayed from declarations without activation |
| `types` | Types module re-exported from `#generated/types`; explicit pack-root-relative module path; no inferred default |
| `references` | Inline type/category declarations and explicit function exports; see [reference declarations](manifest.md#reference-declarations) |

A feature that fills a role other packs look up (`getDesignated('<role>')`, or `tell({ role }, event)`) sets `"designation"` to that role. A role is not a name: a feature `inbox` can play `notes`. `apack pack add feature bookmarks --description "Save and organize bookmarks." --designation bookmarks` writes it. One feature plays a role: `apack pack validate` reports two features of a pack claiming the same one, and the app refuses a pack claiming a role another pack plays. `apack pack validate` also reports a `settings.form`, `system.entry` or `surface.state` and component-target file that doesn't exist.

## Types dependents see

`apack pack build` bundles the types of what a pack exposes (entity shapes, events, services, repositories) into `dist/types/pack-types.d.ts`. Packs depending on it compile against that file, so the build fails when the bundle:

- doesn't type-check on its own, or
- imports a package other than `@apackdev/*`, `@apackdev/sdk`'s peer dependencies (`vue`, `zod`, `ai`, ...) or a Node built-in. For example, a service whose methods return a `Page` from `playwright`: a dependent doesn't have your pack's other dependencies installed, and would read those types as `any`, or
- imports an `@apackdev/*` module the published package doesn't export (`@apackdev/sdk/utils/internals`, which resolves only in a linked apack checkout), or a private package (`@apackdev/host`), or
- imports a relative or absolute path: a facade bundle imports only packages, or
- imports a module that resolves to something without type declarations (a `.js` file), which dependents would read as `any`.

The error names the offending line of the bundle and the facade type that reaches it. Give the service or repository an explicit type written with your own types or allowed packages' types instead of one inferred from a library's.
