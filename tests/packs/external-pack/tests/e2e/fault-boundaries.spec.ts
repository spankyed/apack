import { test, expect } from '@apackdev/testing';

test('pack pane and form failures leave other panes and host settings usable', async ({ appPage, app }) => {
  await app.waitForSurface('faults');
  await app.navigate('faults');
  const canvas = appPage.locator('[data-contribution-owner="e2e-fixture/faults"][data-contribution-area="canvas"]');
  const panel = appPage.locator('[data-contribution-owner="e2e-fixture/faults"][data-contribution-area="panel"]');
  await expect(canvas.getByText('Fixture pane is healthy')).toBeVisible();
  await canvas.getByRole('button', { name: 'Break this pane' }).click();
  await expect(canvas.getByRole('alert')).toContainText('e2e-fixture/faults');
  await expect(panel.getByText('Fixture pane is healthy')).toBeVisible();
  await panel.getByRole('button', { name: 'Break this pane' }).click();
  await expect(panel.getByRole('alert')).toContainText('Fixture pane render failed');
  await canvas.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(canvas.getByText('Fixture pane is healthy')).toBeVisible();

  await app.navigate('host/settings');
  await appPage.evaluate(() => {
    const app = (window as any).applicationState;
    app.sendToSurface('host/settings', { type: 'TAB.SELECT', tab: 'features' });
    app.sendToSurface('host/settings', { type: 'FEATURE.SELECT', featureId: 'e2e-fixture/faults' });
  });
  const form = appPage.locator('[data-contribution-owner="e2e-fixture/faults"][data-contribution-area="settings form"]');
  await expect(form.getByRole('alert')).toContainText('Fixture custom form setup failed');
  await expect(appPage.getByRole('heading', { name: 'Fault fixture', exact: true })).toBeVisible();
  await expect(appPage.getByTitle('Reset to defaults')).toBeEnabled();
  await appPage.evaluate(() => {
    const app = (window as any).applicationState;
    app.sendToSurface('host/settings', { type: 'TAB.SELECT', tab: 'general' });
    app.sendToSurface('host/settings', { type: 'GENERAL_NAV.SELECT', item: 'json' });
  });
  await expect(appPage.getByRole('heading', { name: 'Settings JSON', exact: true })).toBeVisible();
  const defaults = await appPage.evaluate(() => {
    const model = (window as any).monaco.editor.getModels().find((model: any) => model.getLanguageId() === 'json');
    return JSON.parse(model.getValue()).features['e2e-fixture/faults'];
  });
  expect(defaults).toEqual({ message: 'Still here' });
  await appPage.evaluate(() => {
    (window as any).applicationState.sendToSurface('host/settings', { type: 'GENERAL_NAV.SELECT', item: 'personal' });
  });
  await expect(appPage.getByLabel('Full Name', { exact: true })).toBeVisible();
});
