// Terminal restore-gate abort safety: if terminalSystem stops (or an ask is cancelled)
// while terminal restoration is still pending, CREATE_TERMINAL and other gated asks abort immediately
// after await without spawning an orphaned PTY.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { system } from '@apackdev/state';
import { mockService, resetTestData } from '@apackdev/testing/harness';
import { EARS, newId } from '#generated/ears.ts';
import { repository } from '#generated/repository.ts';
import { defaultShell } from '#features/code/be/services/known-shells.ts';
import { terminalSystem } from '#features/code/be/features/terminal.ts';

afterEach(() => {
  vi.restoreAllMocks();
  resetTestData();
});

describe('terminalSystem restore gate abort safety', () => {
  it('aborts CREATE_TERMINAL without spawning a PTY when stopped during restore', async () => {
    let releaseRestore!: () => void;
    const restoreGate = new Promise<void>((resolve) => { releaseRestore = resolve; });
    let markRestoreStarted!: () => void;
    const restoreStarted = new Promise<void>((resolve) => { markRestoreStarted = resolve; });

    // Persist a terminal row with a session id so restoreAll blocks on `services.terminal.sessions()`
    const rowId = newId(EARS.Entity.Terminal);
    repository.terminalCommands.create({
      id: rowId,
      title: 'Restoring',
      shell: defaultShell(),
      cwd: '/tmp',
      cols: 80,
      rows: 24,
      session: 'session-before',
    });

    const openSpy = vi.fn();
    mockService('terminal', {
      sessions: async () => {
        markRestoreStarted();
        await restoreGate;
        return [];
      },
      adopt: async () => {
        throw new Error('gone');
      },
      open: openSpy,
    } as never);

    const sys = system({ side: 'backend' });
    sys.attach({
      tell: () => {},
      ask: () => () => {},
      follow: (_feature, _view, _args, _updated, failed) => {
        failed({ kind: 'unavailable', message: 'not used' });
        return { stop: () => {} };
      },
    });

    try {
      const handle = sys.start('default-setup/terminal', terminalSystem, {
        baseDirectory: '/tmp',
      });
      await restoreStarted;

      // Start CREATE_TERMINAL while restoreAll is still pending
      const createOutcomePromise = sys.ask(handle, 'terminal.CREATE_TERMINAL', { title: 'Test' });
      await Promise.resolve();

      // Stop the terminal system while restore is still pending: setup teardown resolves the restore gate,
      // and the ask's AbortSignal is aborted — CREATE_TERMINAL must NOT spawn a PTY.
      sys.stop();
      releaseRestore();

      const outcome = await createOutcomePromise;
      expect(outcome.ok).toBe(false);
      expect(openSpy).not.toHaveBeenCalled();
    } finally {
      releaseRestore();
      sys.stop();
    }
  });
});
