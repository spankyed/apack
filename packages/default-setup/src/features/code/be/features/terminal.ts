import * as path from 'path';
import { answered, given, type Read } from '@apackdev/state';
import { afterCommit } from '@apackdev/sdk/ears';
import { EARS, newId } from '#generated/ears.ts';
import { repository } from '#generated/repository.ts';
import { services } from '#generated/services.ts';
import { featureSettings } from '#generated/settings.ts';
import { state } from '#generated/state.ts';
import type { TerminalAsks } from '../contract.ts';
import type { CodeSettings, TerminalInfo, TerminalStatus } from '../types.ts';
import type { TerminalEntity } from '../repository/index.ts';
import {
  applyTerminalDbWrite,
  arrangeCursor,
  directoryFor,
  gridInForce,
  openTerminalSession,
  publishedTerminal,
  recordingFor,
  recordsTerminals,
  runningBrokerSessions,
  sameCell,
  sanitizeTitle,
  shellFor,
  targetNamed,
  targetOf,
  TerminalTargetError,
  type AcceptedGrid,
  type OpenedRewind,
  type TerminalClose,
  type TerminalDbWrite,
  type TerminalRecord,
} from '../services/terminal.ts';
import { submitFor } from '../services/known-shells.ts';
import { cwdAsReported } from '../utils/osc-cwd.ts';
import { statusMoves } from '../utils/terminal-status.ts';
import type {
  TerminalCellSize,
  TerminalEvent,
  TerminalRewind,
  TerminalSession,
  TerminalSessionSummary,
} from '@apackdev/sdk/services';
import { createLogger, reportError } from '@apackdev/sdk/logger';
import { currentClient, onConnectionEnded, type NormalizeAsks } from '@apackdev/sdk/events';

const logger = createLogger('terminal');

const surfaceId = 'code' as const;

interface TerminalRuntime {
  readonly restoreReady: Promise<void>;
  readonly openRestore: () => void;
  /** Live PTY broker session handles, by `session.id`. Cleared on teardown WITHOUT terminating shells. */
  readonly sessions: Map<string, TerminalSession>;
  /** View-only recording rewind handles, by `rewind.id`. Closed & cleared on teardown. */
  readonly rewinds: Map<string, TerminalRewind>;
  /** Coalesces concurrent `RESTART_TERMINAL` asks for the same terminal within this instance. */
  readonly restarting: Map<string, Promise<TerminalInfo | null>>;
  /** Pending `dispatchStep` resolvers cancelled cleanly if the system stops before the internal step runs. */
  readonly pendingSteps: Set<() => void>;
  readonly isActive: () => boolean;
  readonly dispatch: (event: TerminalInternalEvent) => void;
  readonly listenersFor: (
    terminalId: string,
    opening: number,
  ) => {
    onEvent: (event: TerminalEvent) => void;
    onExit: (code: number | null) => void;
  };
}

let nextTerminalRuntimeId = 0;
const terminalRuntimes = new Map<string, TerminalRuntime>();

/** Returns the live broker session handle for a running terminal system instance, if live. */
export function terminalSessionOf(runtimeId: string, sessionId: string | undefined): TerminalSession | undefined {
  if (!runtimeId || !sessionId) return undefined;
  return terminalRuntimes.get(runtimeId)?.sessions.get(sessionId);
}

/**
 * Dispatches an internal event on `runtime` and resolves with the result produced inside the `@apackdev/state`
 * step transaction (whether the caller is inside the sync prologue of an ask/call or after an `await`).
 * Resolves with `undefined` if the runtime stops before the step runs.
 */
function dispatchStep<T>(
  runtime: TerminalRuntime,
  makeEvent: (done: (value: T) => void) => TerminalInternalEvent,
): Promise<T | undefined> {
  if (!runtime.isActive()) return Promise.resolve(undefined);
  return new Promise<T | undefined>((resolve) => {
    let settled = false;
    const finish = (value: T | undefined) => {
      if (settled) return;
      settled = true;
      runtime.pendingSteps.delete(cancel);
      resolve(value);
    };
    const cancel = () => finish(undefined);
    runtime.pendingSteps.add(cancel);
    runtime.dispatch(makeEvent((value) => finish(value)));
  });
}

/** Waits for terminal restoration, aborting immediately if the ask or system was cancelled. */
async function awaitRestore(restoreReady: Promise<void> | null, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new Error('Cancelled');
  if (restoreReady) {
    await new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const onAbort = () => resolve();
      signal.addEventListener('abort', onAbort, { once: true });
      void restoreReady.then(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      });
    });
  }
  if (signal.aborted) throw new Error('Cancelled');
}

export interface CodeTerminalSystemContext {
  baseDirectory: string | null;
  runtimeId: string;
  /** Bells emitted by this instance (unique within an instance; resets on restart). */
  bellCount: number;
  /** Monotonic per-instance shell-opening token; guards against stale exit callbacks after restart. */
  openings: number;
  /** Plain serializable metadata/lifecycle/fits/status for every terminal owned by this instance. */
  terminals: Record<string, TerminalRecord>;
  /** Plain serializable client-ownership metadata for open recording rewinds. */
  rewinds: Record<string, { readonly client?: string }>;
}

/** What the terminal child handles: a window's input that nobody answers, and the code system's own */
export type Event =
  | { type: 'terminal.TERMINAL_INPUT'; terminalId: string; data: string }
  | { type: 'terminal.STOPPED_FITTING'; terminalId: string }
  | { type: 'terminal.STATUS_SEEN'; terminalId: string }
  | { type: 'terminal.REWIND_CLOSE'; session: string }
  /** The window looking back through a recording measured how many cells fit where it draws it */
  | { type: 'terminal.REWIND_RESIZE'; session: string; cols: number; rows: number }
  | { type: 'terminal.UPDATE_BASE_DIRECTORY'; path: string }
  | { type: 'terminal.APPLY_CURSOR_DEFAULTS'; settings: CodeSettings };

const failTerminal = (operation: string, error: unknown): void => {
  reportError({ error, title: 'Terminal error', source: 'terminal', operation });
};

type ResizePlan =
  | { readonly kind: 'missing' }
  | { readonly kind: 'unchanged'; readonly grid: AcceptedGrid }
  | { readonly kind: 'done'; readonly grid: AcceptedGrid }
  | {
      readonly kind: 'cell-only';
      readonly sessionId: string;
      readonly cols: number;
      readonly rows: number;
      readonly cell: TerminalCellSize;
      readonly grid: AcceptedGrid;
    }
  | {
      readonly kind: 'resize-session';
      readonly sessionId: string;
      readonly cols: number;
      readonly rows: number;
      readonly cell?: TerminalCellSize;
      readonly sizing: number;
    };

type PersistResult = { readonly ok: true } | { readonly ok: false; readonly error: unknown };

type BeginRestartResult =
  | { readonly missing: true }
  | {
      readonly missing?: false;
      readonly opening: number;
      readonly previousSessionId?: string;
      readonly info: Omit<TerminalInfo, 'active' | 'exited'>;
      readonly resumes?: string;
      readonly status?: TerminalRecord['status'];
    };

type AttachRestartedResult =
  | { readonly removed: true }
  | { readonly removed?: false; readonly shouldKeep: boolean };

type CommitRestartedResult =
  | { readonly ok: true; readonly published: TerminalInfo | null }
  | { readonly ok: false; readonly error: unknown };

type BeginCloseResult = {
  readonly outcome: TerminalClose;
  readonly sessionId?: string;
  readonly unreachedTarget?: { readonly id: string; readonly label: string; readonly session: string };
};

type ClientFitsResult = {
  readonly rewindSessions: string[];
  readonly plans: Array<{ readonly terminalId: string; readonly plan: ResizePlan }>;
};

type TerminalInternalEvent =
  | { type: 'ATTACH_RUNTIME'; runtimeId: string }
  | { type: 'CLIENT_DISCONNECTED'; client: string }
  | { type: 'BROKER_EVENT'; terminalId: string; event: TerminalEvent }
  | { type: 'BROKER_EXITED'; terminalId: string; opening: number; code: number | null }
  | { type: 'BROKER_CRASHED'; terminalId: string; code: number | null; failedSessionId?: string; unreached?: boolean }
  | { type: 'ALLOCATE_OPENING'; done: (opening: number) => void }
  | {
      type: 'COMMIT_CREATED';
      record: TerminalRecord;
      write: Extract<TerminalDbWrite, { kind: 'create' }>;
      onCommit: () => void;
      done: (result: PersistResult) => void;
    }
  | { type: 'BEGIN_RESTART'; terminalId: string; done: (result: BeginRestartResult) => void }
  | {
      type: 'ATTACH_RESTARTED';
      terminalId: string;
      sessionId: string;
      opening: number;
      done: (result: AttachRestartedResult) => void;
    }
  | {
      type: 'COMMIT_RESTARTED';
      terminalId: string;
      sessionId: string;
      pid: number | null;
      target?: TerminalInfo['target'];
      recorded: boolean;
      resumedKept?: boolean;
      resumes?: string;
      status?: TerminalRecord['status'];
      done: (result: CommitRestartedResult) => void;
    }
  | { type: 'BEGIN_CLOSE'; terminalId: string; done: (result: BeginCloseResult) => void }
  | { type: 'REMOVE_TERMINAL'; terminalId: string }
  | { type: 'COMMIT_RESTORED_TERMINAL'; record: TerminalRecord; write?: TerminalDbWrite }
  | { type: 'MARK_RESTORE_FAILED'; terminalId: EARS.EntityId }
  | { type: 'COMMIT_KEPT'; terminalId: string; kept: boolean }
  | {
      type: 'PLAN_RESIZE';
      terminalId: string;
      fit?: { readonly client: string; readonly cols: number; readonly rows: number; readonly cell?: TerminalCellSize };
      dropClient?: string;
      done: (plan: ResizePlan) => void;
    }
  | {
      type: 'FINISH_RESIZE';
      terminalId: string;
      sizing: number;
      cols: number;
      rows: number;
      done: (grid: AcceptedGrid | undefined) => void;
    }
  | { type: 'COLLECT_CLIENT_FITS'; client: string; done: (result: ClientFitsResult) => void }
  | { type: 'ADD_REWIND'; session: string; client?: string }
  | { type: 'REMOVE_REWIND'; session: string };

type TerminalShape = {
  data: CodeTerminalSystemContext;
  internal: TerminalInternalEvent;
  calls: {
    forgetClient: { readonly many: string };
    writeInput: { readonly many: { readonly terminalId: string; readonly data: string; readonly terminalName: string } };
    stoppedFitting: { readonly many: { readonly terminalId: string; readonly client: string } };
    closeRewind: { readonly many: string };
    resizeRewind: { readonly many: { readonly session: string; readonly cols: number; readonly rows: number } };
  };
  states: {
    booting: {};
    initializing: {};
    idle: {};
  };
};

/** Applies `PLAN_RESIZE` transition on a single terminal record and returns the updated record + plan. */
function planTerminalResize(
  terminal: Read<TerminalRecord>,
  fit: { readonly client: string; readonly cols: number; readonly rows: number; readonly cell?: TerminalCellSize } | undefined,
  dropClient: string | undefined,
): { next: TerminalRecord; plan: ResizePlan } | null {
  const fittedBy: Record<string, { readonly cols: number; readonly rows: number; readonly cell?: TerminalCellSize }> = {
    ...terminal.fittedBy,
  };
  if (fit !== undefined) {
    fittedBy[fit.client] = { cols: fit.cols, rows: fit.rows, ...(fit.cell ? { cell: fit.cell } : {}) };
  }
  if (dropClient !== undefined) {
    if (!Object.hasOwn(fittedBy, dropClient)) return null;
    delete fittedBy[dropClient];
  }

  const candidate: TerminalRecord = { ...(terminal as TerminalRecord), fittedBy };
  const { cols, rows, cell } = gridInForce(candidate);

  if (terminal.decided.cols === cols && terminal.decided.rows === rows) {
    if (cell && !sameCell(terminal.decided.cell, cell) && terminal.state.kind !== 'exited') {
      return {
        next: { ...candidate, decided: { cols, rows, cell } },
        plan: {
          kind: 'cell-only',
          sessionId: terminal.state.sessionId,
          cols,
          rows,
          cell,
          grid: { cols: terminal.info.cols, rows: terminal.info.rows, changed: false },
        },
      };
    }
    return {
      next: candidate,
      plan: { kind: 'unchanged', grid: { cols: terminal.info.cols, rows: terminal.info.rows, changed: false } },
    };
  }

  const nextSizing = terminal.sizing + 1;
  const decided = { cols, rows, ...(cell ? { cell } : {}) };
  if (terminal.state.kind === 'exited') {
    return {
      next: {
        ...candidate,
        decided,
        sizing: nextSizing,
        info: { ...terminal.info, cols, rows },
      },
      plan: { kind: 'done', grid: { cols, rows, changed: true } },
    };
  }

  return {
    next: {
      ...candidate,
      decided,
      sizing: nextSizing,
    },
    plan: {
      kind: 'resize-session',
      sessionId: terminal.state.sessionId,
      cols,
      rows,
      ...(cell ? { cell } : {}),
      sizing: nextSizing,
    },
  };
}

/** Executes the broker half of a planned resize and commits `FINISH_RESIZE` when needed. */
async function executeResizePlan(
  runtime: TerminalRuntime,
  terminalId: string,
  plan: ResizePlan | undefined,
): Promise<AcceptedGrid | undefined> {
  if (!plan || plan.kind === 'missing') return undefined;
  if (plan.kind === 'unchanged' || plan.kind === 'done') return plan.grid;
  const session = runtime.sessions.get(plan.sessionId);
  if (!session) {
    return plan.kind === 'cell-only' ? plan.grid : { cols: plan.cols, rows: plan.rows, changed: false };
  }
  if (plan.kind === 'cell-only') {
    await session.resize(plan.cols, plan.rows, plan.cell);
    return plan.grid;
  }
  await session.resize(plan.cols, plan.rows, plan.cell);
  if (!runtime.isActive()) return undefined;
  return await dispatchStep<AcceptedGrid | undefined>(runtime, (done) => ({
    type: 'FINISH_RESIZE',
    terminalId,
    sizing: plan.sizing,
    cols: plan.cols,
    rows: plan.rows,
    done,
  }));
}

/** Closes one recording rewind handle and forgets it from state data + runtime map. */
async function closeRewindHandle(runtime: TerminalRuntime, session: string): Promise<void> {
  const rewind = runtime.rewinds.get(session);
  runtime.rewinds.delete(session);
  if (runtime.isActive()) runtime.dispatch({ type: 'REMOVE_REWIND', session });
  await rewind?.close();
}

/** Adopts a surviving broker session for a persisted terminal row, returning true when adopted. */
async function adoptPersistedTerminal(
  runtime: TerminalRuntime,
  row: TerminalEntity,
  session: string,
  listed: TerminalSessionSummary | undefined,
): Promise<boolean> {
  const shell = shellFor(row.shell);
  const opening = await dispatchStep<number>(runtime, (done) => ({ type: 'ALLOCATE_OPENING', done }));
  if (opening === undefined) return true;
  try {
    const taken = await services.terminal.adopt(session, runtime.listenersFor(row.id, opening));
    if (!runtime.isActive()) return true;
    await arrangeCursor(taken, featureSettings.forFeature('code').get());
    if (!runtime.isActive()) return true;
    const info: TerminalRecord['info'] = {
      id: row.id,
      title: row.title,
      customTitle: row.customTitle,
      pid: taken.pid,
      shell,
      generation: 1,
      cwd: directoryFor(row.cwd),
      cols: row.cols,
      rows: row.rows,
      submit: submitFor(shell),
      ...(listed?.kept && { kept: true }),
      ...(listed?.recorded && { recorded: true }),
    };
    const record: TerminalRecord = {
      info,
      state: { kind: 'live', sessionId: taken.id, opening },
      fittedBy: {},
      decided: { cols: info.cols, rows: info.rows },
      sizing: 0,
      status: {
        session,
        records: listed?.statuses ?? [],
        seen: row.statusSeenSession === session ? (row.statusSeenChanged ?? 0) : 0,
      },
    };
    runtime.sessions.set(taken.id, taken);
    runtime.dispatch({ type: 'COMMIT_RESTORED_TERMINAL', record });
    logger.info(
      `Took up session ${session} again for terminal ${row.title} (${row.id}); its shell and its output survived`,
    );
    return true;
  } catch (error) {
    logger.info(`Session ${session} for terminal ${row.id} is gone; starting a shell instead`, { error });
    return false;
  }
}

/** Restores all persisted terminal rows into this `terminalSystem` instance. */
async function restoreAllTerminals(
  runtime: TerminalRuntime,
  readTerminals: () => Read<Record<string, TerminalRecord>>,
): Promise<void> {
  const persisted = repository.terminalQueries.all();
  const codeSettings = featureSettings.forFeature('code').get();
  let running: Promise<Map<string, TerminalSessionSummary>> | undefined;
  const listed = (): Promise<Map<string, TerminalSessionSummary>> => (running ??= runningBrokerSessions());

  for (const row of persisted) {
    if (!runtime.isActive()) return;
    if (Object.hasOwn(readTerminals(), row.id)) continue;
    try {
      const target = targetNamed(row.target, codeSettings);
      if (target) {
        const record: TerminalRecord = {
          info: {
            id: row.id,
            title: row.title,
            customTitle: row.customTitle,
            pid: null,
            shell: '',
            generation: 1,
            cwd: '',
            cols: row.cols,
            rows: row.rows,
            submit: submitFor(''),
            target: { id: target.id, label: target.label },
          },
          state: { kind: 'exited', code: null, unreached: true },
          fittedBy: {},
          decided: { cols: row.cols, rows: row.rows },
          sizing: 0,
          ...(row.session !== undefined && { resumes: row.session }),
        };
        runtime.dispatch({ type: 'COMMIT_RESTORED_TERMINAL', record });
        continue;
      }
      if (
        row.session !== undefined &&
        (await adoptPersistedTerminal(runtime, row, row.session, (await listed()).get(row.session)))
      ) {
        continue;
      }
      if (!runtime.isActive()) return;
      const opening = await dispatchStep<number>(runtime, (done) => ({ type: 'ALLOCATE_OPENING', done }));
      if (opening === undefined) return;
      const shell = shellFor(row.shell);
      const cwd = directoryFor(row.cwd);
      const session = await openTerminalSession(
        row.id,
        { shell, cwd, cols: row.cols, rows: row.rows },
        true,
        codeSettings,
        runtime.listenersFor(row.id, opening),
      );
      if (!runtime.isActive()) {
        void session.terminate().catch(() => {});
        return;
      }
      const info: TerminalRecord['info'] = {
        id: row.id,
        title: row.title,
        customTitle: row.customTitle,
        pid: session.pid,
        shell,
        generation: 1,
        cwd,
        cols: row.cols,
        rows: row.rows,
        submit: submitFor(shell),
        ...(session.recorded && { recorded: true }),
      };
      const record: TerminalRecord = {
        info,
        state: { kind: 'live', sessionId: session.id, opening },
        fittedBy: {},
        decided: { cols: info.cols, rows: info.rows },
        sizing: 0,
      };
      runtime.sessions.set(session.id, session);
      runtime.dispatch({
        type: 'COMMIT_RESTORED_TERMINAL',
        record,
        write: { kind: 'recordSession', id: row.id, session: session.id },
      });
      logger.info(
        `Restored terminal ${row.title} (${row.id}) as a new shell (pid ${session.pid}); the previous process is gone`,
      );
    } catch (error) {
      logger.error(`Failed to restore terminal ${row.id}`, { error });
      if (runtime.isActive()) {
        runtime.dispatch({ type: 'MARK_RESTORE_FAILED', terminalId: row.id });
      }
    }
  }
}

/** Ends kept broker sessions on this machine that no restored terminal in this instance claimed. */
async function endUnclaimedKeptSessions(
  runtime: TerminalRuntime,
  readTerminals: () => Read<Record<string, TerminalRecord>>,
  signal: AbortSignal,
): Promise<void> {
  if (!runtime.isActive() || signal.aborted) return;
  const claimed = new Set<string>();
  for (const terminal of Object.values(readTerminals())) {
    if (terminal.state.kind !== 'exited') claimed.add(terminal.state.sessionId);
  }
  const sessions = await runningBrokerSessions();
  if (!runtime.isActive() || signal.aborted) return;
  for (const [session, { kept }] of sessions) {
    if (!runtime.isActive() || signal.aborted) return;
    if (!kept || claimed.has(session)) continue;
    try {
      const unclaimed = await services.terminal.adopt(session, { onEvent() {}, onExit() {} });
      if (!runtime.isActive() || signal.aborted) return;
      await unclaimed.terminate();
      logger.info(`Ended session ${session}, which was left running and belongs to no terminal`);
    } catch (error) {
      logger.warn(`Could not end session ${session}, which belongs to no terminal`, { error });
    }
  }
}

/** Runs one restart of `terminalId` inside `runtime`, preserving id, tab placement, and transcript. */
async function restartTerminalOnce(runtime: TerminalRuntime, terminalId: string): Promise<TerminalInfo | null> {
  const begin = await dispatchStep<BeginRestartResult>(runtime, (done) => ({
    type: 'BEGIN_RESTART',
    terminalId,
    done,
  }));
  if (!begin || begin.missing) return null;

  if (begin.previousSessionId) {
    const prev = runtime.sessions.get(begin.previousSessionId);
    runtime.sessions.delete(begin.previousSessionId);
    if (prev) {
      await prev.terminate().catch((error: unknown) =>
        logger.warn(`Could not end ${terminalId} before restarting it`, { error }),
      );
    }
  }

  const { shell = '', cwd, cols, rows } = begin.info;
  const opening = begin.opening;
  let openedSession: TerminalSession | undefined;
  let attachedSessionId: string | undefined;
  let attachedWasResumed = false;
  try {
    const settings = featureSettings.forFeature('code').get();
    const target = begin.info.target ? targetNamed(begin.info.target.id, settings) : undefined;
    const listeners = runtime.listenersFor(terminalId, opening);
    const there =
      target && begin.resumes !== undefined
        ? (await services.terminal.at({ command: target.command }).sessions()).find((one) => one.id === begin.resumes)
        : undefined;
    const resumed =
      target && there
        ? await services.terminal.at({ command: target.command }).adopt(there.id, listeners).catch(() => undefined)
        : undefined;
    if (resumed) await arrangeCursor(resumed, settings);
    const session =
      resumed ?? (await openTerminalSession(terminalId, { shell, cwd, cols, rows, target }, true, settings, listeners));
    openedSession = session;
    attachedWasResumed = resumed !== undefined;

    if (!runtime.isActive()) {
      if (!resumed) await session.terminate().catch(() => {});
      return null;
    }

    runtime.sessions.set(session.id, session);
    const attached = await dispatchStep<AttachRestartedResult>(runtime, (done) => ({
      type: 'ATTACH_RESTARTED',
      terminalId,
      sessionId: session.id,
      opening,
      done,
    }));
    if (!attached || attached.removed) {
      runtime.sessions.delete(session.id);
      if (!resumed || attached?.removed) await session.terminate().catch(() => {});
      return null;
    }
    attachedSessionId = session.id;

    if (!resumed && attached.shouldKeep) {
      await session.keep(true).catch((error: unknown) =>
        logger.warn(`Could not keep ${terminalId}'s new shell running`, { error }),
      );
    }
    if (!runtime.isActive()) {
      runtime.sessions.delete(session.id);
      if (!resumed) await session.terminate().catch(() => {});
      return null;
    }

    const nextTarget = targetOf(target, session);
    const nextStatus =
      resumed && there
        ? {
            session: session.id,
            records: there.statuses,
            seen: begin.status?.session === session.id ? begin.status.seen : 0,
          }
        : undefined;
    const committed = await dispatchStep<CommitRestartedResult>(runtime, (done) => ({
      type: 'COMMIT_RESTARTED',
      terminalId,
      sessionId: session.id,
      pid: session.pid,
      ...(nextTarget.target ? { target: nextTarget.target } : {}),
      recorded: resumed === undefined && Boolean(session.recorded),
      ...(resumed && there?.kept ? { resumedKept: true } : {}),
      ...(target ? { resumes: session.id } : {}),
      ...(nextStatus ? { status: nextStatus } : {}),
      done,
    }));
    if (!committed) {
      runtime.sessions.delete(session.id);
      if (!resumed) await session.terminate().catch(() => {});
      return null;
    }
    if (!committed.ok) throw committed.error;
    return committed.published;
  } catch (error) {
    if (attachedSessionId !== undefined) {
      runtime.sessions.delete(attachedSessionId);
      if (!attachedWasResumed) {
        void openedSession?.terminate().catch(() => {});
      }
    }
    if (runtime.isActive()) {
      runtime.dispatch({
        type: 'BROKER_CRASHED',
        terminalId,
        code: null,
        ...(attachedSessionId !== undefined ? { failedSessionId: attachedSessionId } : {}),
        ...(attachedSessionId !== undefined && attachedWasResumed ? { unreached: true } : {}),
      });
    }
    throw error;
  }
}

export const terminalSystem = state<TerminalShape, Event, NormalizeAsks<TerminalAsks>>()({
  data: {
    baseDirectory: given,
    runtimeId: '',
    bellCount: 0,
    openings: 0,
    terminals: {},
    rewinds: {},
  },
  initial: 'booting',
  setup: ({ raise }) => {
    let active = true;
    const runtimeId = `terminal-runtime:${++nextTerminalRuntimeId}`;
    let openRestore!: () => void;
    const restoreReady = new Promise<void>((resolve) => {
      openRestore = resolve;
    });
    const sessions = new Map<string, TerminalSession>();
    const rewinds = new Map<string, TerminalRewind>();
    const restarting = new Map<string, Promise<TerminalInfo | null>>();
    const pendingSteps = new Set<() => void>();

    const dispatch = (event: TerminalInternalEvent) => {
      if (!active) return;
      raise(event);
    };

    const listenersFor = (terminalId: string, opening: number) => ({
      onEvent(event: TerminalEvent) {
        if (!active) return;
        raise({ type: 'BROKER_EVENT', terminalId, event });
      },
      onExit(code: number | null) {
        if (!active) return;
        raise({ type: 'BROKER_EXITED', terminalId, opening, code });
      },
    });

    // Follows connections ending, so a terminal stops being held to the fit of a window that has gone.
    const stopSizing = onConnectionEnded((client) => {
      if (!active) return;
      raise({ type: 'CLIENT_DISCONNECTED', client });
    });

    terminalRuntimes.set(runtimeId, {
      restoreReady,
      openRestore,
      sessions,
      rewinds,
      restarting,
      pendingSteps,
      isActive: () => active,
      dispatch,
      listenersFor,
    });
    raise({ type: 'ATTACH_RUNTIME', runtimeId });

    return () => {
      active = false;
      stopSizing();
      openRestore();
      const pending = Array.from(pendingSteps);
      pendingSteps.clear();
      for (const cancel of pending) cancel();
      // View-only recording rewinds belong to this instance and are closed; live PTY broker sessions are
      // intentionally NEVER terminated here so shells survive API/pack restarts.
      for (const rewind of rewinds.values()) {
        void rewind.close().catch(() => {});
      }
      rewinds.clear();
      sessions.clear();
      restarting.clear();
      terminalRuntimes.delete(runtimeId);
    };
  },
  calls: ({ many }) => ({
    forgetClient: many({
      args: (client, data) => ({ client, runtimeId: data.runtimeId }),
      work: async ({ client, runtimeId }) => {
        const runtime = terminalRuntimes.get(runtimeId);
        if (!runtime?.isActive()) return [] as Array<{ terminalId: string; grid: AcceptedGrid }>;
        const collected = await dispatchStep<ClientFitsResult>(runtime, (done) => ({
          type: 'COLLECT_CLIENT_FITS',
          client,
          done,
        }));
        if (!collected) return [] as Array<{ terminalId: string; grid: AcceptedGrid }>;
        for (const session of collected.rewindSessions) {
          void closeRewindHandle(runtime, session).catch(() => {});
        }
        const moved: Array<{ terminalId: string; grid: AcceptedGrid }> = [];
        for (const { terminalId, plan } of collected.plans) {
          const grid = await executeResizePlan(runtime, terminalId, plan);
          if (grid?.changed) moved.push({ terminalId, grid });
        }
        return moved;
      },
      done: (outcome, { input: client, broadcast }) => {
        if (!outcome.ok) {
          logger.error(`Could not release the fits of connection ${client}`, { error: outcome.failure.message });
          return;
        }
        for (const { terminalId, grid } of outcome.value) {
          broadcast(surfaceId, { type: 'terminal.RESIZED', data: { terminalId, cols: grid.cols, rows: grid.rows } });
        }
      },
    }),
    writeInput: many({
      args: (input, data) => ({ ...input, runtimeId: data.runtimeId, state: data.terminals[input.terminalId]?.state }),
      work: async ({ terminalId, data, terminalName, runtimeId, state: shellState }) => {
        const runtime = terminalRuntimes.get(runtimeId);
        if (!runtime?.isActive()) return { found: true, terminalName };
        const session =
          shellState && shellState.kind !== 'exited' ? runtime.sessions.get(shellState.sessionId) : undefined;
        if (!session) return { found: false, terminalName };
        await session.write(data);
        return { found: true, terminalName, terminalId };
      },
      done: (outcome, { input }) => {
        if (!outcome.ok) {
          failTerminal('input', new Error(outcome.failure.message));
          return;
        }
        if (!outcome.value.found) {
          failTerminal('input', new Error(`${input.terminalName} not found`));
        }
      },
    }),
    stoppedFitting: many({
      args: (input, data) => ({ ...input, runtimeId: data.runtimeId }),
      work: async ({ terminalId, client, runtimeId }) => {
        const runtime = terminalRuntimes.get(runtimeId);
        if (!runtime?.isActive()) return undefined;
        const plan = await dispatchStep<ResizePlan>(runtime, (done) => ({
          type: 'PLAN_RESIZE',
          terminalId,
          dropClient: client,
          done,
        }));
        return executeResizePlan(runtime, terminalId, plan);
      },
      done: (outcome, { input, broadcast }) => {
        if (!outcome.ok) {
          logger.error(`Could not release ${input.terminalId}'s fit`, { error: outcome.failure.message });
          return;
        }
        if (outcome.value?.changed) {
          broadcast(surfaceId, {
            type: 'terminal.RESIZED',
            data: { terminalId: input.terminalId, cols: outcome.value.cols, rows: outcome.value.rows },
          });
        }
      },
    }),
    closeRewind: many({
      args: (session, data) => ({ session, runtimeId: data.runtimeId }),
      work: async ({ session, runtimeId }) => {
        const runtime = terminalRuntimes.get(runtimeId);
        if (!runtime) return;
        await closeRewindHandle(runtime, session);
      },
      done: (outcome) => {
        if (!outcome.ok) logger.error('Could not close a recording', { error: outcome.failure.message });
      },
    }),
    resizeRewind: many({
      args: (input, data) => ({ ...input, runtimeId: data.runtimeId }),
      work: async ({ session, cols, rows, runtimeId }) => {
        const runtime = terminalRuntimes.get(runtimeId);
        await runtime?.rewinds.get(session)?.resize(Math.max(1, Math.min(cols, 500)), Math.max(1, Math.min(rows, 200)));
      },
      done: (outcome) => {
        if (!outcome.ok) logger.error('Could not resize a recording', { error: outcome.failure.message });
      },
    }),
  }),
  internal: {
    CLIENT_DISCONNECTED: ({ client }, { call }) => {
      call('forgetClient', client);
    },
    ALLOCATE_OPENING: ({ done }, { data }) => {
      const opening = data.openings + 1;
      done(opening);
      return { data: { openings: opening } };
    },
    COMMIT_CREATED: ({ record, write, onCommit, done }, { data, broadcast }) => {
      try {
        applyTerminalDbWrite(write);
      } catch (error) {
        done({ ok: false, error });
        return;
      }
      broadcast(surfaceId, { type: 'terminal.CREATED', data: { terminalId: record.info.id } });
      afterCommit(() => {
        onCommit();
        done({ ok: true });
      });
      return {
        data: {
          terminals: { ...data.terminals, [record.info.id]: record },
        },
      };
    },
    BEGIN_RESTART: ({ terminalId, done }, { data }) => {
      const terminal = data.terminals[terminalId];
      if (!terminal || terminal.state.kind === 'closing' || (terminal.state.kind === 'exited' && terminal.state.closing)) {
        done({ missing: true });
        return;
      }
      const opening = data.openings + 1;
      done({
        opening,
        ...(terminal.state.kind !== 'exited' ? { previousSessionId: terminal.state.sessionId } : {}),
        info: terminal.info as Omit<TerminalInfo, 'active' | 'exited'>,
        ...(terminal.resumes !== undefined ? { resumes: terminal.resumes } : {}),
        ...(terminal.status !== undefined ? { status: terminal.status as TerminalRecord['status'] } : {}),
      });
      const updated: TerminalRecord = {
        ...(terminal as TerminalRecord),
        state: terminal.state.kind === 'exited' ? terminal.state : { kind: 'exited', code: null },
      };
      return {
        data: {
          openings: opening,
          terminals: { ...data.terminals, [terminalId]: updated },
        },
      };
    },
    ATTACH_RESTARTED: ({ terminalId, sessionId, opening, done }, { data }) => {
      const terminal = data.terminals[terminalId];
      if (!terminal || terminal.state.kind === 'closing' || (terminal.state.kind === 'exited' && terminal.state.closing)) {
        done({ removed: true });
        return;
      }
      done({ shouldKeep: Boolean(terminal.info.kept) });
      const updated: TerminalRecord = {
        ...(terminal as TerminalRecord),
        state: { kind: 'live', sessionId, opening },
      };
      return {
        data: {
          terminals: { ...data.terminals, [terminalId]: updated },
        },
      };
    },
    COMMIT_RESTARTED: (
      { terminalId, sessionId, pid, target, recorded, resumedKept, resumes, status, done },
      { data, broadcast },
    ) => {
      const terminal = data.terminals[terminalId];
      if (!terminal || terminal.state.kind !== 'live' || terminal.state.sessionId !== sessionId) {
        done({ ok: true, published: null });
        return;
      }
      try {
        applyTerminalDbWrite({ kind: 'recordSession', id: terminalId as EARS.EntityId, session: sessionId });
      } catch (error) {
        done({ ok: false, error });
        return;
      }
      const { resumes: _prevResumes, status: _prevStatus, ...rest } = terminal as TerminalRecord;
      const { recorded: _wasRecorded, target: _prevTarget, ...described } = terminal.info;
      const nextInfo: Omit<TerminalInfo, 'active' | 'exited'> = {
        ...described,
        pid,
        generation: terminal.info.generation + 1,
        ...(target ? { target } : {}),
        ...(recorded ? { recorded: true } : {}),
        ...(resumedKept ? { kept: true } : {}),
      };
      const updated: TerminalRecord = {
        ...rest,
        info: nextInfo,
        ...(resumes !== undefined ? { resumes } : {}),
        ...(status !== undefined ? { status } : {}),
      };
      const published = publishedTerminal(updated);
      broadcast(surfaceId, { type: 'terminal.RESTARTED', data: published });
      afterCommit(() => done({ ok: true, published }));
      return {
        data: {
          terminals: { ...data.terminals, [terminalId]: updated },
        },
      };
    },
    BEGIN_CLOSE: ({ terminalId, done }, { data, broadcast }) => {
      const terminal = data.terminals[terminalId];
      if (!terminal) {
        done({ outcome: 'unknown' });
        return;
      }
      if (terminal.state.kind === 'exited') {
        if (terminal.state.closing) {
          done({ outcome: 'closed' });
          return;
        }
        if (terminal.state.unreached && terminal.resumes !== undefined && terminal.info.target) {
          done({
            outcome: 'closed',
            unreachedTarget: {
              id: terminal.info.target.id,
              label: terminal.info.target.label,
              session: terminal.resumes,
            },
          });
          const updated: TerminalRecord = {
            ...(terminal as TerminalRecord),
            state: { ...terminal.state, closing: true },
          };
          return {
            data: {
              terminals: { ...data.terminals, [terminalId]: updated },
            },
          };
        }
        const nextTerminals = { ...data.terminals };
        delete nextTerminals[terminalId];
        void Promise.resolve()
          .then(() => services.filesystem.remove(recordingFor(terminalId)))
          .catch(() => {});
        applyTerminalDbWrite({ kind: 'markClosed', id: terminalId as EARS.EntityId });
        try {
          broadcast(surfaceId, { type: 'terminal.CLOSED', data: { terminalId } });
        } catch (error) {
          logger.error(`Error emitting CLOSED for ${terminalId}`, { error });
        }
        done({ outcome: 'closed' });
        return { data: { terminals: nextTerminals } };
      }

      if (terminal.state.kind === 'closing') {
        done({ outcome: 'closed' });
        return;
      }

      done({ outcome: 'ending', sessionId: terminal.state.sessionId });
      const updated: TerminalRecord = {
        ...(terminal as TerminalRecord),
        state: { kind: 'closing', sessionId: terminal.state.sessionId, opening: terminal.state.opening },
      };
      return {
        data: {
          terminals: { ...data.terminals, [terminalId]: updated },
        },
      };
    },
    REMOVE_TERMINAL: ({ terminalId }, { data, broadcast }) => {
      const terminal = data.terminals[terminalId];
      if (!terminal) return;
      if (terminal.state.kind !== 'exited') {
        terminalRuntimes.get(data.runtimeId)?.sessions.delete(terminal.state.sessionId);
      }
      const nextTerminals = { ...data.terminals };
      delete nextTerminals[terminalId];
      void Promise.resolve()
        .then(() => services.filesystem.remove(recordingFor(terminalId)))
        .catch(() => {});
      applyTerminalDbWrite({ kind: 'markClosed', id: terminalId as EARS.EntityId });
      try {
        broadcast(surfaceId, { type: 'terminal.CLOSED', data: { terminalId } });
      } catch (error) {
        logger.error(`Error emitting CLOSED for ${terminalId}`, { error });
      }
      return { data: { terminals: nextTerminals } };
    },
    COMMIT_RESTORED_TERMINAL: ({ record, write }, { data }) => {
      if (write) applyTerminalDbWrite(write);
      return {
        data: {
          terminals: { ...data.terminals, [record.info.id]: record },
        },
      };
    },
    MARK_RESTORE_FAILED: ({ terminalId }) => {
      applyTerminalDbWrite({ kind: 'markClosed', id: terminalId });
    },
    COMMIT_KEPT: ({ terminalId, kept }, { data, broadcast }) => {
      const terminal = data.terminals[terminalId];
      if (!terminal) return;
      const updated: TerminalRecord = {
        ...(terminal as TerminalRecord),
        info: { ...terminal.info, kept },
      };
      broadcast(surfaceId, { type: 'terminal.KEPT', data: { terminalId, kept } });
      return {
        data: {
          terminals: { ...data.terminals, [terminalId]: updated },
        },
      };
    },
    PLAN_RESIZE: ({ terminalId, fit, dropClient, done }, { data }) => {
      const terminal = data.terminals[terminalId];
      if (!terminal) {
        done({ kind: 'missing' });
        return;
      }
      const planned = planTerminalResize(terminal, fit, dropClient);
      if (!planned) {
        done({ kind: 'missing' });
        return;
      }
      done(planned.plan);
      return {
        data: {
          terminals: { ...data.terminals, [terminalId]: planned.next },
        },
      };
    },
    FINISH_RESIZE: ({ terminalId, sizing, cols, rows, done }, { data }) => {
      const terminal = data.terminals[terminalId];
      if (!terminal) {
        done(undefined);
        return;
      }
      if (terminal.sizing !== sizing) {
        done({ cols: terminal.info.cols, rows: terminal.info.rows, changed: false });
        return;
      }
      const updated: TerminalRecord = {
        ...(terminal as TerminalRecord),
        info: { ...terminal.info, cols, rows },
      };
      done({ cols, rows, changed: true });
      return {
        data: {
          terminals: { ...data.terminals, [terminalId]: updated },
        },
      };
    },
    COLLECT_CLIENT_FITS: ({ client, done }, { data }) => {
      const rewindSessions: string[] = [];
      for (const [session, meta] of Object.entries(data.rewinds)) {
        if (meta.client === client) rewindSessions.push(session);
      }
      const plans: Array<{ readonly terminalId: string; readonly plan: ResizePlan }> = [];
      let nextTerminals: Record<string, TerminalRecord> | undefined;
      for (const [terminalId, terminal] of Object.entries(data.terminals)) {
        if (!Object.hasOwn(terminal.fittedBy, client)) continue;
        const planned = planTerminalResize(terminal, undefined, client);
        if (!planned) continue;
        nextTerminals ??= { ...(data.terminals as Record<string, TerminalRecord>) };
        nextTerminals[terminalId] = planned.next;
        plans.push({ terminalId, plan: planned.plan });
      }
      done({ rewindSessions, plans });
      if (nextTerminals) return { data: { terminals: nextTerminals } };
    },
    ADD_REWIND: ({ session, client }, { data }) => ({
      data: {
        rewinds: { ...data.rewinds, [session]: client !== undefined ? { client } : {} },
      },
    }),
    REMOVE_REWIND: ({ session }, { data }) => {
      if (!Object.hasOwn(data.rewinds, session)) return;
      const nextRewinds = { ...data.rewinds };
      delete nextRewinds[session];
      return { data: { rewinds: nextRewinds } };
    },
    BROKER_EXITED: ({ terminalId, opening, code }, { data, broadcast }) => {
      const terminal = data.terminals[terminalId];
      if (!terminal || terminal.state.kind === 'exited' || terminal.state.opening !== opening) return;
      const closing = terminal.state.kind === 'closing';
      terminalRuntimes.get(data.runtimeId)?.sessions.delete(terminal.state.sessionId);
      if (code === 0 || closing) {
        const nextTerminals = { ...data.terminals };
        delete nextTerminals[terminalId];
        void Promise.resolve()
          .then(() => services.filesystem.remove(recordingFor(terminalId)))
          .catch(() => {});
        applyTerminalDbWrite({ kind: 'markClosed', id: terminalId as EARS.EntityId });
        try {
          broadcast(surfaceId, { type: 'terminal.CLOSED', data: { terminalId } });
        } catch (error) {
          logger.error(`Error emitting CLOSED for ${terminalId}`, { error });
        }
        return { data: { terminals: nextTerminals } };
      }
      const updated: TerminalRecord = {
        ...(terminal as TerminalRecord),
        state: { kind: 'exited', code },
      };
      try {
        broadcast(surfaceId, { type: 'terminal.CRASHED', data: { terminalId, code } });
      } catch (error) {
        logger.error(`Error emitting CRASHED for ${terminalId}`, { error });
      }
      return {
        data: {
          terminals: { ...data.terminals, [terminalId]: updated },
        },
      };
    },
    BROKER_EVENT: ({ terminalId, event }, { data, broadcast, tell }) => {
      switch (event.kind) {
        case 'commandFinished':
          tell('code', { type: 'CHECK_FOR_EXTERNAL_CHANGES' });
          break;
        case 'cwdChanged': {
          const reported = cwdAsReported(event.cwd);
          const terminal = reported === undefined ? undefined : data.terminals[terminalId];
          if (!terminal || reported === undefined || reported === terminal.info.cwd) break;
          let newTitle: string | undefined;
          let nextTitle = terminal.info.title;
          if (!terminal.info.customTitle) {
            newTitle = path.basename(reported) || 'root';
            nextTitle = sanitizeTitle(newTitle);
          }
          repository.terminalCommands.updateCwd(terminalId as EARS.EntityId, reported, newTitle);
          const updated: TerminalRecord = {
            ...(terminal as TerminalRecord),
            info: { ...terminal.info, cwd: reported, title: nextTitle },
          };
          broadcast(surfaceId, {
            type: 'terminal.CWD_CHANGED',
            data: { terminalId, cwd: reported, title: newTitle },
          });
          return {
            data: {
              terminals: { ...data.terminals, [terminalId]: updated },
            },
          };
        }
        case 'clipboard':
          if (featureSettings.forFeature('code').get()?.terminalClipboardWrite === false) break;
          broadcast(surfaceId, { type: 'terminal.CLIPBOARD', data: { terminalId, text: event.text } });
          break;
        case 'bell': {
          const nextBellCount = data.bellCount + 1;
          broadcast(surfaceId, {
            type: 'terminal.BELL',
            data: { terminalId, bellId: `${terminalId}#${nextBellCount}` },
          });
          return { data: { bellCount: nextBellCount } };
        }
        case 'notification':
          broadcast(surfaceId, {
            type: 'terminal.NOTIFIED',
            data: { terminalId, title: event.title, body: event.body },
          });
          break;
        case 'progress':
          broadcast(surfaceId, {
            type: 'terminal.PROGRESS',
            data: { terminalId, state: event.state, percent: event.percent },
          });
          break;
        case 'title':
          broadcast(surfaceId, { type: 'terminal.TITLED', data: { terminalId, title: event.title } });
          break;
        case 'programStatus': {
          const terminal = data.terminals[terminalId];
          if (!terminal) break;
          const before = publishedTerminal(terminal).statuses ?? [];
          const session = terminal.state.kind === 'exited' ? terminal.status?.session : terminal.state.sessionId;
          if (session === undefined) break;
          const updated: TerminalRecord = {
            ...(terminal as TerminalRecord),
            status: {
              session,
              records: event.statuses,
              seen: terminal.status?.session === session ? terminal.status.seen : 0,
            },
          };
          const after = publishedTerminal(updated).statuses ?? [];
          broadcast(surfaceId, { type: 'terminal.STATUS', data: { terminalId, statuses: after } });
          const { moves, leftWorking } = statusMoves(before, after);
          if (leftWorking) tell('code', { type: 'CHECK_FOR_EXTERNAL_CHANGES' });
          for (const { record, previous } of moves) {
            if (record.confirmed === 'mismatched') continue;
            tell('brain', {
              type: 'TRIGGER_BRAIN_EVENT',
              eventType: 'terminal.status',
              payload: {
                terminalId,
                id: record.id,
                app: record.app,
                state: record.state,
                kind: record.kind,
                previous,
              },
            });
          }
          return {
            data: {
              terminals: { ...data.terminals, [terminalId]: updated },
            },
          };
        }
        case 'commandStarted':
          break;
      }
    },
    BROKER_CRASHED: ({ terminalId, code, failedSessionId, unreached }, { data, broadcast }) => {
      try {
        broadcast(surfaceId, { type: 'terminal.CRASHED', data: { terminalId, code } });
      } catch (error) {
        logger.error(`Error emitting CRASHED for ${terminalId}`, { error });
      }
      if (failedSessionId === undefined) return;
      const terminal = data.terminals[terminalId];
      if (!terminal || terminal.state.kind !== 'live' || terminal.state.sessionId !== failedSessionId) return;
      const updated: TerminalRecord = {
        ...(terminal as TerminalRecord),
        state: { kind: 'exited', code, ...(unreached ? { unreached: true } : {}) },
      };
      return {
        data: {
          terminals: { ...data.terminals, [terminalId]: updated },
        },
      };
    },
  },
  on: {
    'terminal.TERMINAL_INPUT': ({ terminalId, data: text }, { data, call }) => {
      const terminalName = data.terminals[terminalId]?.info.title ?? 'Terminal';
      call('writeInput', { terminalId, data: text, terminalName });
    },

    'terminal.STOPPED_FITTING': ({ terminalId }, { call }) => {
      const client = currentClient();
      if (client === undefined) return;
      call('stoppedFitting', { terminalId, client });
    },

    'terminal.UPDATE_BASE_DIRECTORY': ({ path: nextPath }) => ({
      data: { baseDirectory: nextPath },
    }),

    'terminal.APPLY_CURSOR_DEFAULTS': ({ settings }, { data }) => {
      const runtime = terminalRuntimes.get(data.runtimeId);
      if (!runtime) return;
      for (const terminal of Object.values(data.terminals)) {
        if (terminal.state.kind !== 'live') continue;
        const session = runtime.sessions.get(terminal.state.sessionId);
        if (session) void arrangeCursor(session, settings);
      }
    },
  },
  answers: {
    'terminal.CREATE_TERMINAL': async (args, scope) => {
      const runtime = terminalRuntimes.get(scope.data.runtimeId);
      await awaitRestore(runtime?.restoreReady ?? null, scope.signal);
      if (!runtime?.isActive()) throw scope.refuse('not-ready', 'Terminal system is not initialized');

      const codeSettings = featureSettings.forFeature('code').get();
      const maxTerminals = codeSettings?.maxTerminals ?? 0;
      if (maxTerminals > 0 && Object.keys(scope.data.terminals).length >= maxTerminals) {
        throw scope.refuse('limit-reached', `Maximum number of terminals (${maxTerminals}) reached`);
      }

      const id = newId(EARS.Entity.Terminal);
      let target: ReturnType<typeof targetNamed>;
      try {
        target = targetNamed(args.target, codeSettings);
      } catch (error) {
        if (error instanceof TerminalTargetError) throw scope.refuse('invalid', error.message);
        throw error;
      }
      const requestedCwd = args.cwd || scope.data.baseDirectory;
      const shell = target ? '' : shellFor(args.shell);
      const cwd = target ? '' : directoryFor(requestedCwd && requestedCwd.trim() ? requestedCwd : undefined);
      const cols = Math.max(1, Math.min(args.cols || 80, 500));
      const rows = Math.max(1, Math.min(args.rows || 24, 200));
      const title = sanitizeTitle(args.title || (target ? target.label : path.basename(cwd)) || 'root');

      const opening = await dispatchStep<number>(runtime, (done) => ({ type: 'ALLOCATE_OPENING', done }));
      if (opening === undefined) throw scope.refuse('not-ready', 'Terminal system is not initialized');

      const session = await openTerminalSession(
        id,
        { shell, cwd, cols, rows, target },
        false,
        codeSettings,
        runtime.listenersFor(id, opening),
      );
      if (!runtime.isActive()) {
        void session.terminate().catch(() => {});
        throw scope.refuse('not-ready', 'Terminal system is not initialized');
      }

      const record: TerminalRecord = {
        info: {
          id,
          title,
          pid: session.pid,
          shell,
          cwd,
          generation: 1,
          cols,
          rows,
          submit: submitFor(shell),
          ...targetOf(target, session),
          ...(session.recorded && { recorded: true }),
        },
        state: { kind: 'live', sessionId: session.id, opening },
        fittedBy: {},
        decided: { cols, rows },
        sizing: 0,
        ...(target && { resumes: session.id }),
      };

      const committed = await dispatchStep<PersistResult>(runtime, (done) => ({
        type: 'COMMIT_CREATED',
        record,
        write: {
          kind: 'create',
          args: { id, title, shell, cwd, cols, rows, session: session.id, ...(target && { target: target.id }) },
        },
        onCommit: () => runtime.sessions.set(session.id, session),
        done,
      }));
      if (!committed || !committed.ok) {
        runtime.sessions.delete(session.id);
        void session.terminate().catch(() => {});
        if (committed && !committed.ok) throw committed.error;
        throw scope.refuse('not-ready', 'Terminal system is not initialized');
      }
      return publishedTerminal(record);
    },

    'terminal.RESTART_TERMINAL': async ({ terminalId }, scope) => {
      const runtime = terminalRuntimes.get(scope.data.runtimeId);
      await awaitRestore(runtime?.restoreReady ?? null, scope.signal);
      if (!runtime?.isActive()) throw scope.refuse('not-ready', 'Terminal system is not initialized');
      let underway = runtime.restarting.get(terminalId);
      if (!underway) {
        const started = restartTerminalOnce(runtime, terminalId).finally(() => {
          runtime.restarting.delete(terminalId);
        });
        runtime.restarting.set(terminalId, started);
        underway = started;
      }
      const info = await underway;
      if (!info) throw scope.refuse('not-found', `No terminal ${terminalId}`);
    },

    'terminal.CLOSE_TERMINAL': async ({ terminalId }, scope) => {
      const runtime = terminalRuntimes.get(scope.data.runtimeId);
      await awaitRestore(runtime?.restoreReady ?? null, scope.signal);
      if (!runtime?.isActive()) throw scope.refuse('not-ready', 'Terminal system is not initialized');
      const terminalName = scope.data.terminals[terminalId]?.info.title ?? 'Terminal';

      const begin = await dispatchStep<BeginCloseResult>(runtime, (done) => ({
        type: 'BEGIN_CLOSE',
        terminalId,
        done,
      }));
      const outcome = begin?.outcome ?? 'unknown';
      if (outcome === 'unknown') throw scope.refuse('not-found', `${terminalName} not found`);

      if (begin?.unreachedTarget) {
        const { id: targetId, label, session } = begin.unreachedTarget;
        try {
          const target = targetNamed(targetId);
          const there = await services.terminal
            .at({ command: target!.command })
            .adopt(session, { onEvent() {}, onExit() {} });
          await there.terminate();
        } catch (error) {
          logger.warn(`Could not end session ${session} on ${label}; it may still be running there`, { error });
        }
        if (runtime.isActive()) runtime.dispatch({ type: 'REMOVE_TERMINAL', terminalId });
        return;
      }

      if (outcome === 'closed') return;

      const session = begin?.sessionId ? runtime.sessions.get(begin.sessionId) : undefined;
      if (!session) {
        if (runtime.isActive()) runtime.dispatch({ type: 'REMOVE_TERMINAL', terminalId });
        return;
      }
      try {
        await session.terminate();
      } catch (error) {
        logger.error('Error killing terminal', { error });
        if (runtime.isActive()) runtime.dispatch({ type: 'REMOVE_TERMINAL', terminalId });
        throw scope.refuse('broker-refused', `The broker would not end ${terminalName}; it is closed here`);
      }
    },

    'terminal.RESIZE_TERMINAL': async (args, scope) => {
      const client = currentClient();
      const cell = args.cellWidth && args.cellHeight ? { width: args.cellWidth, height: args.cellHeight } : undefined;
      const runtime = terminalRuntimes.get(scope.data.runtimeId);
      const terminalName = scope.data.terminals[args.terminalId]?.info.title ?? 'Terminal';
      if (!runtime?.isActive()) throw scope.refuse('not-found', `${terminalName} not found`);

      const plan = await dispatchStep<ResizePlan>(runtime, (done) => ({
        type: 'PLAN_RESIZE',
        terminalId: args.terminalId,
        ...(client !== undefined ? { fit: { client, cols: args.cols, rows: args.rows, ...(cell ? { cell } : {}) } } : {}),
        done,
      }));
      const accepted = await executeResizePlan(runtime, args.terminalId, plan);
      if (!accepted) throw scope.refuse('not-found', `${terminalName} not found`);
      const grid = { terminalId: args.terminalId, cols: accepted.cols, rows: accepted.rows };
      if (accepted.changed) scope.broadcast(surfaceId, { type: 'terminal.RESIZED', data: grid });
      return accepted.cols !== args.cols || accepted.rows !== args.rows ? grid : null;
    },

    'terminal.RENAME_TERMINAL': ({ terminalId, customTitle }, { data, broadcast, refuse }) => {
      const terminal = data.terminals[terminalId];
      if (!terminal) throw refuse('not-found', 'Terminal not found');
      const sanitizedTitle = sanitizeTitle(customTitle);
      repository.terminalCommands.rename(terminalId as EARS.EntityId, sanitizedTitle);
      broadcast(surfaceId, { type: 'terminal.RENAMED', data: { terminalId, customTitle } });
      const updated: TerminalRecord = {
        ...(terminal as TerminalRecord),
        info: { ...terminal.info, customTitle: sanitizedTitle },
      };
      return answered(undefined, {
        data: {
          terminals: { ...data.terminals, [terminalId]: updated },
        },
      });
    },

    'terminal.REFRESH_LIST': async (_args, scope) => {
      await awaitRestore(terminalRuntimes.get(scope.data.runtimeId)?.restoreReady ?? null, scope.signal);
      return Object.values(scope.data.terminals).map(publishedTerminal);
    },

    'terminal.OPEN_TERMINAL_TAB': async ({ terminalId }, scope) => {
      await awaitRestore(terminalRuntimes.get(scope.data.runtimeId)?.restoreReady ?? null, scope.signal);
      const record = scope.data.terminals[terminalId];
      if (!record) throw scope.refuse('not-found', 'Terminal not found');
      return publishedTerminal(record);
    },

    'terminal.KEEP_TERMINAL': async ({ terminalId, kept }, scope) => {
      const runtime = terminalRuntimes.get(scope.data.runtimeId);
      await awaitRestore(runtime?.restoreReady ?? null, scope.signal);
      if (!runtime?.isActive()) throw scope.refuse('not-found', `No running terminal ${terminalId}`);
      const terminal = scope.data.terminals[terminalId];
      if (!terminal || terminal.state.kind === 'exited') {
        throw scope.refuse('not-found', `No running terminal ${terminalId}`);
      }
      if (kept && !recordsTerminals()) {
        throw scope.refuse('invalid', 'A terminal can keep running only while terminals are restored at startup (the code settings)');
      }
      const session = runtime.sessions.get(terminal.state.sessionId);
      if (!session) throw scope.refuse('not-found', `No running terminal ${terminalId}`);
      await session.keep(kept);
      if (!runtime.isActive()) return;
      runtime.dispatch({ type: 'COMMIT_KEPT', terminalId, kept });
    },

    'terminal.REWIND': async ({ terminalId, cols, rows }, scope) => {
      const client = currentClient();
      const runtime = terminalRuntimes.get(scope.data.runtimeId);
      await awaitRestore(runtime?.restoreReady ?? null, scope.signal);
      if (!runtime?.isActive()) throw scope.refuse('not-found', `No terminal ${terminalId}`);
      const terminal = scope.data.terminals[terminalId];
      if (!terminal?.info.recorded) throw scope.refuse('not-found', `No terminal ${terminalId}`);

      if (client !== undefined) {
        for (const [session, meta] of Object.entries(scope.data.rewinds)) {
          if (meta.client === client) await closeRewindHandle(runtime, session).catch(() => {});
        }
      }
      const rewind = await services.terminal.rewind(recordingFor(terminalId), {
        cols: Math.max(1, Math.min(cols || terminal.info.cols, 500)),
        rows: Math.max(1, Math.min(rows || terminal.info.rows, 200)),
      });
      if (!runtime.isActive() || scope.signal.aborted) {
        void rewind.close().catch(() => {});
        throw scope.refuse('not-found', `No terminal ${terminalId}`);
      }
      if (client !== undefined) {
        for (const [session, meta] of Object.entries(scope.data.rewinds)) {
          if (meta.client === client) await closeRewindHandle(runtime, session).catch(() => {});
        }
      }
      if (!runtime.isActive() || scope.signal.aborted) {
        void rewind.close().catch(() => {});
        throw scope.refuse('not-found', `No terminal ${terminalId}`);
      }
      runtime.rewinds.set(rewind.id, rewind);
      runtime.dispatch({ type: 'ADD_REWIND', session: rewind.id, ...(client !== undefined ? { client } : {}) });
      const opened: OpenedRewind = { terminalId, session: rewind.id, first: rewind.first, last: rewind.last };
      return opened;
    },

    'terminal.REWIND_SEEK': async ({ session, at }, scope) => {
      const runtime = terminalRuntimes.get(scope.data.runtimeId);
      await awaitRestore(runtime?.restoreReady ?? null, scope.signal);
      const rewind = runtime?.rewinds.get(session);
      const sought = rewind ? await rewind.seek(at) : null;
      return sought === null ? null : { session, at: sought };
    },
  },
  states: {
    booting: {
      internal: {
        ATTACH_RUNTIME: ({ runtimeId }) => ({
          at: 'initializing',
          data: { runtimeId },
        }),
      },
    },
    initializing: {
      run: async (scope) => {
        scope.defer(() => {
          if (scope.signal.aborted) terminalRuntimes.get(scope.data.runtimeId)?.openRestore();
        });
        const codeSettings = featureSettings.forFeature('code').get();
        const runtime = terminalRuntimes.get(scope.data.runtimeId);
        if (codeSettings?.restoreTerminals === false) {
          logger.info('Terminal restoration disabled by settings');
        } else if (runtime) {
          await scope.outside(() => restoreAllTerminals(runtime, () => scope.data.terminals));
          logger.info('Terminal restoration complete');
        }
        if (runtime) {
          await scope.outside((signal) =>
            endUnclaimedKeptSessions(runtime, () => scope.data.terminals, signal).catch((error) => {
              logger.warn('Could not end unclaimed kept terminal sessions', { error });
            }),
          );
        }
        return { at: 'idle' };
      },
      failed: (error) => {
        reportError({
          error,
          title: 'Could not restore terminals',
          source: 'terminal',
          operation: 'restore',
        });
        return { at: 'idle' };
      },
    },
    idle: {
      setup: ({ data }) => {
        terminalRuntimes.get(data.runtimeId)?.openRestore();
      },
      on: {
        'terminal.STATUS_SEEN': ({ terminalId }, { data, broadcast }) => {
          const terminal = data.terminals[terminalId];
          const status = terminal?.status;
          if (!terminal || !status) return;
          const latest = Math.max(0, ...status.records.map((record) => record.changed));
          if (latest <= status.seen) return;
          const updated: TerminalRecord = {
            ...(terminal as TerminalRecord),
            status: { ...status, seen: latest },
          };
          repository.terminalCommands.recordStatusSeen(terminalId as EARS.EntityId, status.session, latest);
          const statuses: TerminalStatus[] = publishedTerminal(updated).statuses ?? [];
          broadcast(surfaceId, { type: 'terminal.STATUS', data: { terminalId, statuses } });
          return {
            data: {
              terminals: { ...data.terminals, [terminalId]: updated },
            },
          };
        },
        'terminal.REWIND_CLOSE': ({ session }, { call }) => {
          call('closeRewind', session);
        },
        'terminal.REWIND_RESIZE': ({ session, cols, rows }, { call }) => {
          call('resizeRewind', { session, cols, rows });
        },
      },
    },
  },
});
