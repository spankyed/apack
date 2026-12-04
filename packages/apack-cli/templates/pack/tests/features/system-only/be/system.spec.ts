// The __NAME__ headless system under the app's bus, without the app (@apackdev/testing/harness)
import { describe, expect, it } from 'vitest';
import { startApp } from '@apackdev/testing/harness';

describe('__NAME__ system', () => {
  it('answers its status ask directly', async () => {
    const app = await startApp({ systems: ['__NAME__'] });
    const outcome = await app.ask('__NAME__', { type: '__STATUS_ASK__' });
    expect(outcome).toEqual({ ok: true, value: { ready: true } });
  });
});
