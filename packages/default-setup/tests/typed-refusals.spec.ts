// Typed refusal kinds returned by backend answers when given invalid or missing input (no uncaught defects).
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { startApp, takeSystemErrors } from '@apackdev/testing/harness';

describe('typed backend answer refusals', () => {
  it('refuses invalid import payloads with kind "invalid" across flows, actions, prompts, notes, library, and threads', async () => {
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apack-typed-refusals-'));
    const app = await startApp({
      systems: ['flows', 'actions', 'prompts', 'notes', 'library', 'threads'],
    });
    try {
      expect(await app.ask('flows', { type: 'IMPORT_DSL', dsl: { badFlow: { steps: 'not-valid' } } }))
        .toMatchObject({ ok: false, failure: { kind: 'invalid' } });
      expect(await app.ask('actions', { type: 'IMPORT_ACTIONS', actions: 'not-an-array' }))
        .toMatchObject({ ok: false, failure: { kind: 'invalid' } });
      expect(await app.ask('prompts', { type: 'IMPORT_PROMPTS', prompts: 'not-an-array' }))
        .toMatchObject({ ok: false, failure: { kind: 'invalid' } });
      expect(await app.ask('notes', { type: 'IMPORT_NOTES', directory: emptyDir }))
        .toMatchObject({ ok: false, failure: { kind: 'invalid' } });
      expect(await app.ask('library', { type: 'IMPORT_LIBRARY', directory: emptyDir }))
        .toMatchObject({ ok: false, failure: { kind: 'invalid' } });
      expect(await app.ask('threads', { type: 'IMPORT_THREADS', directory: emptyDir }))
        .toMatchObject({ ok: false, failure: { kind: 'invalid' } });
      expect(await app.ask('threads', { type: 'FORK_THREAD', threadId: '', messageId: 'm-1' }))
        .toMatchObject({ ok: false, failure: { kind: 'invalid' } });
      expect(takeSystemErrors(), 'typed refusals must not report system errors').toEqual([]);
    } finally {
      await app.stop();
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});
