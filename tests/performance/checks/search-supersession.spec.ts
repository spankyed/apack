import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, expect } from '@apackdev/testing';
import { searchFixture } from '../../_support/conversations.ts';
import type { PerformanceWindow } from '../_support/window.ts';

// Controlled application counterfactual, not a latency sample. Transport callback generations have
// separate contract tests; this deliberately reaches the actor to prove its own stale-query guard.
test('a late old result cannot replace current search results, including after cancellation', async ({ app, appPage }) => {
  const fixture = searchFixture();
  const directory = mkdtempSync(path.join(tmpdir(), 'apack-search-supersession-'));
  try {
    writeFileSync(path.join(directory, 'exported-threads.json'), JSON.stringify(fixture.data));
    await app.waitForSurface('default-setup/threads');
    await app.navigate('default-setup/threads');
    await app.send('default-setup/threads', { type: 'IMPORT_THREADS', directory });
    await appPage.waitForFunction(() => {
      const sys = (window as unknown as PerformanceWindow).applicationState.system;
      const catalog = sys.read(sys.child({ ref: 'default-setup/threads' }, 'catalog'))?.data as { threadMap?: Record<string, unknown> } | undefined;
      return !!catalog?.threadMap?.['Thread-search-11'];
    });
    const stale = await appPage.evaluate(async () => {
      const sys = (window as unknown as PerformanceWindow).applicationState.system;
      const catalog = sys.child({ ref: 'default-setup/threads' }, 'catalog');
      const readSearch = () => (sys.read(catalog)!.data as { messageSearch: { query: string; searching: boolean; results: Array<{ messageId: string; threadId: string; timestamp: number }> } }).messageSearch;
      sys.send(catalog, { type: 'SEARCH_MESSAGES', query: 'quartzalpha' });
      await new Promise<void>((resolve, reject) => {
        const started = performance.now();
        const poll = () => {
          const search = readSearch();
          if (search.query === 'quartzalpha' && !search.searching && search.results.length === 20) return resolve();
          if (performance.now() - started > 10_000) return reject(Error('Missing old query result'));
          setTimeout(poll, 10);
        };
        poll();
      });
      return readSearch().results;
    });
    const dispatch = (query: string) => appPage.evaluate(query => {
      const sys = (window as unknown as PerformanceWindow).applicationState.system;
      sys.send(sys.child({ ref: 'default-setup/threads' }, 'catalog'), { type: 'SEARCH_MESSAGES', query });
    }, query);
    await dispatch('quartzbeta');
    await expect.poll(() => appPage.evaluate(() => {
      const sys = (window as unknown as PerformanceWindow).applicationState.system;
      const search = (sys.read(sys.child({ ref: 'default-setup/threads' }, 'catalog'))!.data as { messageSearch: { query: string; searching: boolean; results: Array<{ messageId: string; threadId: string; timestamp: number }> } }).messageSearch;
      return search.query === 'quartzbeta' && !search.searching && search.results.length === 20 && search.results.every(row => row.threadId === 'Thread-search-1');
    })).toBe(true);
    for (const cancelled of [false, true]) {
      if (cancelled) await dispatch('');
      const search = await appPage.evaluate(async stale => {
        const win = window as unknown as PerformanceWindow;
        const sys = win.applicationState.system;
        const catalog = sys.child({ ref: 'default-setup/threads' }, 'catalog');
        sys.send(catalog, { type: 'SEARCH.READ', query: 'quartzalpha', results: stale });
        await win.__performance.flushView();
        return (sys.read(catalog)!.data as { messageSearch: { query: string; searching: boolean; results: Array<{ messageId: string; threadId: string; timestamp: number }> } }).messageSearch;
      }, stale);
      expect(search.query).toBe(cancelled ? '' : 'quartzbeta');
      expect(search.searching).toBe(false);
      expect(search.results).toHaveLength(cancelled ? 0 : 20);
      expect(search.results.every(row => row.threadId === 'Thread-search-1')).toBe(true);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
