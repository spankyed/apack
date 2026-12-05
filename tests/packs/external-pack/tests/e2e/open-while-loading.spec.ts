// A link to a pack's surface followed while that pack's frontend is loading opens the surface once it has loaded. The
// shell holds the request, since until the load settles it can't tell a surface still on its way from one no pack
// provides. Disabling the pack and enabling it again is how a test catches its frontend mid-load: a dev reload
// replaces only the pack's backend.
import type { Page } from '@playwright/test';
import { test, expect } from '@apackdev/testing';
import { frontendUnloaded } from './_support/pack-frontend.ts';

const PACK_ID = 'e2e-fixture';
const MEMOS = `${PACK_ID}/memos`;

/** Enables or disables the pack as its switch in the Packs tab does */
const togglePack = (page: Page) => page.evaluate((packId) => {
  (window as any).applicationState.sendToSurface('host/packs', { type: 'UI.TOGGLE_ENABLED', packId });
}, PACK_ID);
const hasMemos = (page: Page) => page.evaluate((memos) =>
  (window as any).applicationState.read().data.surfaces.some((surface: { id: string }) => surface.id === memos), MEMOS);

test("opens a pack's surface asked for while the pack's frontend loads, once it has loaded", async ({ app, appPage }) => {
  await app.waitForSurface('memos');
  await app.navigate('default-setup/threads');
  await togglePack(appPage);
  await frontendUnloaded(appPage, PACK_ID);
  expect(await hasMemos(appPage)).toBe(false);

  // The moment the shell is loading the pack's frontend without its surface registered, a link asks for the surface
  await appPage.evaluate(({ memos }) => {
    const win = window as any;
    win.__openedWhileLoading = false;
    win.__memosEvents = [];
    win.applicationState.onEvent(({ to, event }: { to: string; event: { type: string } }) => {
      if (to === memos) win.__memosEvents.push(event.type);
    });
    const unsubscribe = win.applicationState.system.subscribe((changed: readonly string[]) => {
      if (!changed.includes('host/application')) return;
      const snapshot = win.applicationState.read();
      if (!snapshot || win.__openedWhileLoading || !snapshot.data.packLoadRunning) return;
      if (snapshot.data.surfaces.some((surface: { id: string }) => surface.id === memos)) return;
      win.__openedWhileLoading = true;
      unsubscribe();
      win.applicationState.send({ type: 'OPEN_SURFACE', surface: memos, events: [{ type: 'E2E_LINK_FOLLOWED' }] });
    });
  }, { memos: MEMOS });

  await togglePack(appPage);

  await expect.poll(() => appPage.evaluate(() => (window as any).__openedWhileLoading)).toBe(true);
  await expect.poll(() => appPage.evaluate(() => (window as any).applicationState.read().data.activeSurface.id))
    .toBe(MEMOS);
  await expect.poll(() => appPage.evaluate(() => (window as any).__memosEvents as string[])).toContain('E2E_LINK_FOLLOWED');
});
