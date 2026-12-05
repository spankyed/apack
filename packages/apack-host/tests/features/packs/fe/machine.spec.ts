// The Packs surface asks the `host/packs` system for what it shows, and tells the shell when a pack's surfaces
// are gone. It doesn't unload the pack's frontend itself: the shell loads a pack's frontend and the shell
// unloads it, so a pack that comes back is loaded once and taken out once.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Surface } from '@apackdev/sdk/fe';
import { _answered, _failedAnswer } from '@apackdev/sdk/events';
import { createShell, HOST, type ShellRuntime } from '../../../../src/fe/index.ts';
import packsMachine, { packsChrome } from '../../../../src/features/packs/fe/machine.ts';
import { fakeShell, settle, surface } from '../../application/fe/fakes.ts';

let app: ShellRuntime;
let shell: ReturnType<typeof fakeShell>;

/** The Packs tab as the renderer registers it: the host's state, with its declarative chrome */
const packsSurface = {
  id: 'host/packs',
  label: 'Packs',
  icon: 'Package',
  state: packsMachine,
  chrome: packsChrome,
  canvas: {},
} as unknown as Surface;

beforeEach(() => {
  shell = fakeShell({ surfaces: [surface('notes'), packsSurface] });
  app = createShell(shell.options, { ownsLastActiveSurface: false }).start();
  shell.client.connect();
  shell.client.receive({ to: 'host/application', event: { type: 'CLIENT_CONNECTED', hasOnboarded: true, surfaceVisibility: {} } });
});

afterEach(() => { app.stop(); });

/** What the `host/packs` system sent its surface */
const receive = (event: Record<string, unknown>) => shell.client.receive({ to: 'host/packs', event: event as never });
const packsTab = () => ({ send: (event: Record<string, unknown>) => app.sendToSurface('host/packs', event as never) });
const packsData = () => (app.system.read({ ref: 'host/packs' }) as { data: Record<string, unknown> }).data;

describe('the Packs surface', () => {
  it("has the shell unload a deactivated pack's frontend, rather than unloading it itself", () => {
    receive({ type: 'PACK_DEACTIVATED', packId: 'memo-pack' });

    expect(shell.packFrontends.unload).toHaveBeenCalledWith('memo-pack');
  });

  it('shows the packs the system lists', () => {
    receive({ type: 'PACKS_LIST', packs: [{ id: 'memo-pack', name: 'Memos' }], appPackSources: [], appPackSourceProblems: [] });

    expect(packsData().packs).toEqual([{ id: 'memo-pack', name: 'Memos' }]);
    expect(packsData().appPackSources).toEqual([]);
  });
});

it('keeps app default offers separate from installed rows and forwards explicit selection intent', async () => {
  const source = { id: 'default-pack', name: 'Default', version: '1.0.0', sourceRevision: 'a'.repeat(64) };
  receive({ type: 'PACKS_LIST', packs: [], appPackSources: [source], appPackSourceProblems: [] });
  expect(packsData().packs).toEqual([]);
  expect(packsData().appPackSources).toEqual([source]);
  packsTab().send({ type: 'UI.RESTORE', packId: source.id, sourceRevision: source.sourceRevision });
  const restoreCall = shell.client.send.mock.calls.at(-1)?.[0] as { call?: string } | undefined;
  expect(restoreCall).toMatchObject({ to: 'host/packs', event: {
    type: 'RESTORE_PACK', packId: source.id, sourceRevision: source.sourceRevision,
  } });
  // Complete restore before issuing replace so the in-flight install guard lets the next operation through
  shell.client.receive({
    to: HOST.application,
    answering: restoreCall?.call,
    event: _answered('RESTORE_PACK', { packId: source.id, packName: source.name, version: source.version }),
  });
  await settle();
  packsTab().send({ type: 'UI.REPLACE', packId: source.id, packSlug: '/fork', sourceKind: 'local' });
  expect(shell.client.send.mock.calls.at(-1)?.[0]).toMatchObject({ to: 'host/packs', event: {
    type: 'REPLACE_PACK', packId: source.id, packSlug: '/fork', sourceKind: 'local',
  } });
});

it('ignores overlapping install/replace/restore and update/updateApp clicks without corrupting pending state', () => {
  packsTab().send({ type: 'UI.INSTALL', packSlug: 'owner/first', sourceKind: 'github' });
  const countAfterFirstInstall = shell.client.send.mock.calls.length;
  expect(packsData().installing).toBe('owner/first');

  // Repeated UI.INSTALL and overlapping UI.REPLACE are ignored while first install is pending
  packsTab().send({ type: 'UI.INSTALL', packSlug: 'owner/second', sourceKind: 'github' });
  packsTab().send({ type: 'UI.REPLACE', packId: 'first', packSlug: '/fork', sourceKind: 'local' });
  expect(shell.client.send.mock.calls.length).toBe(countAfterFirstInstall);
  expect(packsData().installing).toBe('owner/first');

  packsTab().send({ type: 'UI.UPDATE', packId: 'pack-a' });
  const countAfterFirstUpdate = shell.client.send.mock.calls.length;
  expect(packsData().updatingPackId).toBe('pack-a');

  // Repeated UI.UPDATE and overlapping UI.UPDATE_APP are ignored while first update is pending
  packsTab().send({ type: 'UI.UPDATE', packId: 'pack-b' });
  packsTab().send({ type: 'UI.UPDATE_APP', packId: 'pack-c', sourceRevision: 'b'.repeat(64) });
  expect(shell.client.send.mock.calls.length).toBe(countAfterFirstUpdate);
  expect(packsData().updatingPackId).toBe('pack-a');
});

it('forwards selected app revisions and keeps a failed update visible through list refresh', async () => {
  packsTab().send({ type: 'UI.UPDATE_APP', packId: 'default-pack', sourceRevision: 'a'.repeat(64) });
  const sent = shell.client.send.mock.calls.at(-1)?.[0] as { call?: string } | undefined;
  expect(sent).toMatchObject({ to: 'host/packs', event: {
    type: 'UPDATE_APP_PACK', packId: 'default-pack', sourceRevision: 'a'.repeat(64),
  } });
  shell.client.receive({
    to: HOST.application,
    answering: sent?.call,
    event: _failedAnswer('UPDATE_APP_PACK', { kind: 'refused', message: 'Source changed; refresh before updating' }),
  });
  await settle();
  receive({ type: 'PACKS_LIST', packs: [], appPackSources: [], appPackSourceProblems: [] });
  expect(packsData().error).toBe('Source changed; refresh before updating');
  expect(packsData().updatingPackId).toBeNull();
});
