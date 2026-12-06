import { featureSettings } from '#generated/settings.ts';
import * as path from 'path';
import { randomBytes } from 'node:crypto';
import type { Read } from '@apackdev/state';
import type { CodeSettings, TerminalInfo, TerminalStatus } from '../types.ts';
import { EARS, transact } from '#generated/ears.ts';
import { repository } from '#generated/repository.ts';
import { createLogger } from '@apackdev/sdk/logger';
import { services } from '#generated/services.ts';
import type {
  ProgramStatusRecord,
  TerminalCellSize,
  TerminalCursorBlink,
  TerminalCursorStyle,
  TerminalEvent,
  TerminalSession,
  TerminalSessionSummary,
} from '@apackdev/sdk/services';
import { resolveAppEnvironment } from '@apackdev/sdk/env';
import { TERMINAL_COLORS } from '../terminal-colors.ts';
import { directoryToStart, shellToStart } from './known-shells.ts';
import { cwdAsReported } from '../utils/osc-cwd.ts';
import { toldStatuses } from '../utils/terminal-status.ts';
import { integrationDirectory, integrationFor, MARKS_KEY_VARIABLE } from './shell-integration.ts';

const logger = createLogger('terminal');

/** A pty's grid, and one cell of it in pixels where a window has measured one */
export interface TerminalGrid {
  readonly cols: number;
  readonly rows: number;
  readonly cell?: TerminalCellSize;
}

/**
 * **What this terminal's shell is doing, as one fact rather than four flags.**
 *
 * Stored in `terminalSystem.data` as plain JSON (holding only `sessionId`, never a live broker handle).
 * `publishedTerminal` derives `active` and `exited` from this field so no path can describe a terminal
 * as live and dead at once.
 */
export type TerminalShellState =
  | { readonly kind: 'live'; readonly sessionId: string; readonly opening: number }
  | { readonly kind: 'closing'; readonly sessionId: string; readonly opening: number }
  | { readonly kind: 'exited'; readonly code: number | null; readonly unreached?: true; readonly closing?: true };

/** Plain serializable record held per terminal in `terminalSystem.data.terminals`. */
export interface TerminalRecord {
  readonly info: Omit<TerminalInfo, 'active' | 'exited'>;
  readonly state: TerminalShellState;
  readonly resumes?: string;
  readonly fittedBy: Readonly<Record<string, TerminalGrid>>;
  readonly decided: TerminalGrid;
  readonly status?: {
    readonly session: string;
    readonly records: readonly ProgramStatusRecord[];
    readonly seen: number;
  };
  readonly sizing: number;
}

export const sameCell = (a: TerminalCellSize | undefined, b: TerminalCellSize | undefined): boolean =>
  a?.width === b?.width && a?.height === b?.height;

/**
 * The terminal as everything outside this feature sees it: what it is, plus what its shell is doing.
 * Derived on the way out and never stored.
 */
export const publishedTerminal = (terminal: Read<TerminalRecord>): TerminalInfo => ({
  ...terminal.info,
  active: terminal.state.kind !== 'exited',
  ...(terminal.state.kind === 'live' && { session: terminal.state.sessionId }),
  ...(terminal.state.kind === 'exited' && {
    exited: { code: terminal.state.code, ...(terminal.state.unreached && { unreached: true as const }) },
  }),
  ...(terminal.status?.records.length && {
    statuses: toldStatuses(terminal.status.records as readonly ProgramStatusRecord[], terminal.status.seen),
  }),
});

/**
 * The grid the pty should be running at: the smallest any window showing it has fitted.
 * With no entries, the terminal keeps its current `info` grid.
 */
export function gridInForce(terminal: Read<TerminalRecord>): TerminalGrid {
  let grid: TerminalGrid | undefined;
  for (const fit of Object.values(terminal.fittedBy)) {
    grid = grid === undefined
      ? fit
      : { cols: Math.min(grid.cols, fit.cols), rows: Math.min(grid.rows, fit.rows), cell: grid.cell ?? fit.cell };
  }
  return grid ?? { cols: terminal.info.cols, rows: terminal.info.rows };
}

/** The grid a pty is running at, and whether this call is what moved it. */
export interface AcceptedGrid {
  cols: number;
  rows: number;
  changed: boolean;
}

/** What closing a terminal did. */
export type TerminalClose = 'ending' | 'closed' | 'refused' | 'unknown';

export type TerminalDbWrite =
  | { readonly kind: 'create'; readonly args: Parameters<typeof repository.terminalCommands.create>[0] }
  | { readonly kind: 'recordSession'; readonly id: EARS.EntityId; readonly session: string }
  | { readonly kind: 'markClosed'; readonly id: EARS.EntityId };

/** Applies a deferred terminal persistence write inside a `@apackdev/state` step transaction. */
export function applyTerminalDbWrite(write: TerminalDbWrite): void {
  switch (write.kind) {
    case 'create':
      transact(() => repository.terminalCommands.create(write.args));
      break;
    case 'recordSession':
      transact(() => repository.terminalCommands.recordSession(write.id, write.session));
      break;
    case 'markClosed':
      try {
        repository.terminalCommands.markClosed(write.id);
      } catch (error) {
        logger.error(`Could not close ${write.id}`, { error });
      }
      break;
  }
}

/** A recording opened to be looked back through, as the window that opened it is told of it */
export interface OpenedRewind {
  terminalId: string;
  /** The session a view attaches to */
  session: string;
  /** The moments it runs between, in milliseconds since the Unix epoch */
  first: number;
  last: number;
}

/**
 * The cursor a session starts with and returns to on a reset, from the code settings.
 */
export function cursorDefaultsOf(settings: CodeSettings | undefined): {
  style: TerminalCursorStyle;
  blink: TerminalCursorBlink;
} {
  const blink = settings?.cursorBlink;
  return {
    style: settings?.cursorStyle ?? 'bar',
    blink: blink === 'on' || blink === 'off' ? blink : 'program',
  };
}

/**
 * Where a terminal's recording is kept: what its shell printed, so the terminal can be reopened where it
 * left off and looked back through.
 */
export function recordingFor(id: string, userDataDir = resolveAppEnvironment().userDataDir): string {
  return path.join(userDataDir, 'apack', 'terminal-recordings', `${id}.recording`);
}

/**
 * A command line as the arguments it is: split at spaces, with quotes holding a part together and a
 * backslash taking the next character as it is.
 */
export function commandArguments(line: string): string[] {
  const parts: string[] = [];
  let part: string | undefined;
  let quote: string | undefined;
  for (let at = 0; at < line.length; at += 1) {
    const character = line[at]!;
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      else if (character === '\\' && quote === '"' && at + 1 < line.length) part = (part ?? '') + line[(at += 1)];
      else part = (part ?? '') + character;
    } else if (character === '"' || character === "'") {
      quote = character;
      part ??= '';
    } else if (character === '\\' && at + 1 < line.length) {
      part = (part ?? '') + line[(at += 1)];
    } else if (/\s/.test(character)) {
      if (part !== undefined) parts.push(part);
      part = undefined;
    } else {
      part = (part ?? '') + character;
    }
  }
  if (part !== undefined) parts.push(part);
  return parts;
}

/** Whether a terminal started on this machine under `settings` is recorded */
export function recordsTerminals(settings = featureSettings.forFeature('code').get()): boolean {
  return settings?.restoreTerminals !== false;
}

/** Recording and image options passed when spawning a local terminal session. */
export function drawnOptions(id: string, settings = featureSettings.forFeature('code').get(), restore: boolean) {
  if (!recordsTerminals(settings)) return { images: true };
  return { images: true, record: recordingFor(id), restore };
}

export class TerminalTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TerminalTargetError';
  }
}

/** The target a terminal was asked to run on, from the settings, or `undefined` for this machine. */
export function targetNamed(id: string | undefined, settings = featureSettings.forFeature('code').get()) {
  if (id === undefined) return undefined;
  const found = settings?.terminalTargets?.find((target) => target.id === id);
  if (!found) throw new TerminalTargetError(`No terminal target ${JSON.stringify(id)} in the code settings`);
  const command = commandArguments(found.command);
  if (command.length === 0) throw new TerminalTargetError(`The terminal target ${found.label} has no command to reach it with`);
  return { id: found.id, label: found.label, command };
}

/** What a terminal's descriptor says of where it runs, for one that is not on this machine */
export function targetOf(target: { id: string; label: string } | undefined, session: TerminalSession) {
  return target && session.target !== null
    ? { target: { id: target.id, label: target.label, key: session.target } }
    : {};
}

export function shellFor(shell: string | undefined): string {
  const chosen = shellToStart(shell);
  if (chosen.refused !== undefined) {
    logger.warn(
      `This machine does not start ${chosen.refused}; using ${chosen.shell}. ` +
        'A shell has to be the login shell or listed in /etc/shells.',
    );
  }
  return chosen.shell;
}

export function directoryFor(cwd: string | undefined): string {
  const chosen = directoryToStart(cwd);
  if (chosen.refused !== undefined) {
    logger.warn(`${chosen.refused} is not a directory to start in; using ${chosen.cwd}`);
  }
  return chosen.cwd;
}

export function sanitizeTitle(title: string): string {
  // Remove any control characters and limit length
  // eslint-disable-next-line no-control-regex
  return title.replace(/[\x00-\x1F\x7F]/g, '').substring(0, 100);
}

/** Sends a session the cursor default the settings give (`SetCursorDefaults`). */
export async function arrangeCursor(session: TerminalSession, settings: CodeSettings | undefined): Promise<void> {
  const { style, blink } = cursorDefaultsOf(settings);
  await session
    .setCursorDefaults(style, blink)
    .catch((error: unknown) => logger.error('Could not set the cursor default of a terminal', { error }));
}

/** Writes shell integration startup hooks when enabled and supported for `shell`. */
export async function arrangeIntegration(shell: string, settings = featureSettings.forFeature('code').get()) {
  if (settings?.enableShellIntegration === false) return undefined;

  const directory = integrationDirectory();
  const arrangement = integrationFor(shell, directory);
  if (!arrangement) return undefined;

  try {
    for (const file of arrangement.files) {
      await services.filesystem.writeFile(path.join(directory, file.at), file.contents);
    }
  } catch (error) {
    logger.warn('Could not write shell integration; the terminal will not report its directory', { error });
    return undefined;
  }
  return arrangement;
}

/** Starts a terminal's shell on this machine (with integration + recording) or on a named target. */
export async function openTerminalSession(
  id: string,
  where: { shell: string; cwd: string; cols: number; rows: number; target?: { command: string[] } },
  restore: boolean,
  settings: CodeSettings | undefined,
  listeners: { onEvent(event: TerminalEvent): void; onExit(code: number | null): void },
): Promise<TerminalSession> {
  const { shell, cwd, cols, rows, target } = where;
  const session = target
    ? await services.terminal
        .at({ command: target.command })
        .open({ cols, rows, colors: TERMINAL_COLORS, images: true }, listeners)
    : await (async () => {
        const integration = await arrangeIntegration(shell, settings);
        const marksKey = integration?.keyed ? randomBytes(16).toString('hex') : undefined;
        return services.terminal.open(
          {
            cols,
            rows,
            shell,
            cwd,
            args: integration?.args,
            colors: TERMINAL_COLORS,
            env: marksKey ? { ...integration?.env, [MARKS_KEY_VARIABLE]: marksKey } : integration?.env,
            ...(marksKey && { marksKey }),
            ...drawnOptions(id, settings, restore),
          },
          listeners,
        );
      })();
  await arrangeCursor(session, settings);
  return session;
}

/** The sessions this machine's broker currently has, keyed by id. */
export async function runningBrokerSessions(): Promise<Map<string, TerminalSessionSummary>> {
  const sessions = await services.terminal.sessions().catch((): readonly TerminalSessionSummary[] => []);
  return new Map(sessions.map((session) => [session.id, session]));
}

/** What a live session's shell reports of itself (cwd shaped for this platform + finished command count). */
export async function reportedFactsOf(
  session: TerminalSession | undefined,
): Promise<{ cwd: string | undefined; finished: number } | undefined> {
  if (!session) return undefined;
  const { cwd, finished } = await session.facts();
  return { cwd: cwd === null ? undefined : cwdAsReported(cwd), finished };
}

/** Where a live session's shell says it is, shaped for this platform (X5). */
export async function reportedCwdOf(session: TerminalSession | undefined): Promise<string | undefined> {
  return (await reportedFactsOf(session))?.cwd;
}

export type { TerminalStatus };
