import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { state } from '@apackdev/state';
import { _declarationRevision, PACK_SNAPSHOT_FORMAT } from '@apackdev/pack-format';
import { WROTE_OUTSIDE_A_STEP, WriteOutsideUnitError } from '@apackdev/sdk/ears';
import { _packEntityTypes } from '@apackdev/sdk/framework';
import { _createPackServices } from '@apackdev/sdk/services';
import { _openTestDatabase, _openTestRunHistory, nativePackDeclarationFixture, testRootEvents } from '@apackdev/sdk/testing';
import { bindHost } from '@apackdev/sdk/runtime';
import { unbindHost } from '@apackdev/sdk/runtime/internals';
import { createBus } from '../../src/bus/bus.ts';
import { openDatabaseStore } from '../../src/database/open.ts';
import { PACK_LAYOUT } from '../../src/packs/layout.ts';
import { eventContractsFixture, sealBuild } from '../packs/runtime/build-fixture.ts';
import {
  authorizeDevPackRequest,
  createApplicationSystem,
  createPacksSystem,
  createSettingsSystem,
  hostDeclaration,
  hostRegistration,
  APPLICATION_SYSTEM_EVENTS,
  packsEvents,
  settingsEvents,
} from '../../src/features/index.ts';
import { bindSettingsRequest } from '../../src/features/settings/be/access.ts';
import { SettingsRefusedError } from '../../src/features/settings/document.ts';
import { HOST_ENTITY_TYPES } from '../../src/app-state/index.ts';
import { createPackRegistry } from '../../src/packs/registry.ts';
import { createHostRuntime } from '../../src/services/index.ts';
import type { EarsDatabase } from '@elmdb/ears';

const mockDatabase = (): EarsDatabase => ({ isOpen: true } as unknown as EarsDatabase);

function startRuntimeWithBus() {
  const { database, engine } = _openTestDatabase({
    entityTypes: [...HOST_ENTITY_TYPES, 'Widget'],
  });
  const packs = createPackRegistry({
    nativeDeclarations: [hostDeclaration],
    settingsForPack: (packId) => runtime.services.settings.forPack(packId),
  });
  const runtime = createHostRuntime({
    database,
    runHistory: _openTestRunHistory(),
    engine,
    transport: { rootEvents: testRootEvents },
    appVersion: '1.0.0',
    packs,
  });
  bindHost(runtime);
  const steps: Array<{ target: string; event: string }> = [];

  packs.registerPack(hostRegistration({
    application: { machine: createApplicationSystem(packs), receives: APPLICATION_SYSTEM_EVENTS },
    settings: { machine: createSettingsSystem(), receives: [...settingsEvents] },
  }));

  const bus = createBus({
    registry: packs,
    transact: (fn) => runtime.ears.transact(fn),
    onOutgoing: () => {},
    listen: (send) => testRootEvents.onIncoming((message) => send({ type: 'INCOMING', message })),
    onStep: (step) => {
      for (const h of step.handled) {
        if (h.kind === 'ask' && h.name) steps.push({ target: h.ref, event: h.name });
      }
    },
  });
  bus.start();

  return {
    runtime,
    packs,
    bus,
    steps,
    cleanup() {
      bus.stop();
      unbindHost();
    },
  };
}

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
});

describe('host write ownership under enforced bare-write guard', () => {
  it('routes services.onboarding.complete() through applicationSystem COMPLETE_ONBOARDING step', () => {
    const env = startRuntimeWithBus();
    cleanup = env.cleanup;

    expect(env.runtime.services.onboarding.isComplete()).toBe(false);
    env.runtime.services.onboarding.complete();

    expect(env.runtime.services.onboarding.isComplete()).toBe(true);
    expect(env.steps).toContainEqual({ target: 'host/application', event: 'COMPLETE_ONBOARDING' });
  });

  it('routes pack/action services.settings writes through settingsSystem and refuses during data replacement', async () => {
    const env = startRuntimeWithBus();
    cleanup = env.cleanup;

    const generated = _createPackServices();
    const settingsDecl = {
      schema: {
        schema: {
          type: 'object',
          properties: {
            count: { type: 'number', default: 1 },
          },
        },
        defaults: { count: 1 },
      },
    };
    const registration = {
      id: 'owner-pack',
      name: 'Owner Pack',
      version: '1.0.0',
      settings: settingsDecl,
      bindServices: generated.bindServices,
      repositories: {
        widgetCommands: {
          createWidget: (name: string) => env.runtime.ears.create('Widget', { name }).id(),
        },
      },
    };
    const declaration = {
      ...nativePackDeclarationFixture(registration),
      consumes: {
        services: ['host/settings', 'host/repository'],
      },
    };
    const beforeNative = env.packs.catalog.getSnapshot().native;
    env.packs.catalog.setNative([...beforeNative, declaration as any]);
    env.packs.registerPack(registration);

    const actionServices = generated.servicesForAction('save-pref') as {
      settings: typeof generated.services.settings;
      repository: { widgetCommands: { createWidget: (name: string) => string } };
    };

    const target = { kind: 'pack' as const, packId: 'owner-pack', groupId: 'schema' };
    actionServices.settings.set(target, ['count'], 42);
    expect(actionServices.settings.get<{ count: number }>(target)).toEqual({ count: 42 });
    expect(env.steps).toContainEqual({ target: 'host/settings', event: 'UPDATE_SETTINGS' });

    actionServices.settings.reset(target);
    expect(actionServices.settings.get<{ count: number }>(target)).toEqual({ count: 1 });
    expect(env.steps).toContainEqual({ target: 'host/settings', event: 'RESET_SETTINGS' });

    // While settingsSystem is in replacingData:
    // 1. Host-owned initialization/migration writes inside the active `whileReplacingData` scope succeed.
    // 2. Unrelated callers outside the replacement scope are refused by settingsSystem with SettingsRefusedError.
    let releaseReplacement!: () => void;
    let enteredReplacement!: () => void;
    const replacementEntered = new Promise<void>((resolve) => { enteredReplacement = resolve; });
    const replacementGate = new Promise<void>((resolve) => { releaseReplacement = resolve; });
    const replacing = env.runtime.services.settings.whileReplacingData(async () => {
      actionServices.settings.set(target, ['count'], 55);
      enteredReplacement();
      await replacementGate;
    });
    await replacementEntered;
    expect(() => actionServices.settings.set(target, ['count'], 99)).toThrow(SettingsRefusedError);
    releaseReplacement();
    await replacing;
    expect(actionServices.settings.get<{ count: number }>(target)).toEqual({ count: 55 });

    // Category B action repository calls execute inside an explicit transact() unit...
    const widgetId = actionServices.repository.widgetCommands.createWidget('from-action');
    expect(env.runtime.ears.query.ids(widgetId as any).pickOne()).toMatchObject({ name: 'from-action' });

    // ...while a bare repository write outside a step is refused by WROTE_OUTSIDE_A_STEP.
    const rawRepo = env.packs.repository('widgetCommands') as { createWidget: (name: string) => string };
    let caught: unknown;
    try {
      rawRepo.createWidget('bare-outside-step');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(WriteOutsideUnitError);
    expect((caught as WriteOutsideUnitError).code).toBe(WROTE_OUTSIDE_A_STEP);
  });

  it('commits onboarding transactionally in headless runtimes with no running bus', () => {
    const { engine } = _openTestDatabase({ entityTypes: [...HOST_ENTITY_TYPES] });
    const packs = createPackRegistry({ nativeDeclarations: [hostDeclaration] });
    const runtime = createHostRuntime({
      database: mockDatabase(),
      runHistory: _openTestRunHistory(),
      engine,
      transport: { rootEvents: testRootEvents },
      appVersion: '1.0.0',
      packs,
    });

    expect(runtime.services.onboarding.isComplete()).toBe(false);
    runtime.services.onboarding.complete();
    expect(runtime.services.onboarding.isComplete()).toBe(true);
  });

  it('handles re-entrant services.settings.set and services.onboarding.complete inside a synchronous backend step (draining === true)', async () => {
    const env = startRuntimeWithBus();
    cleanup = env.cleanup;

    const generated = _createPackServices();
    const settingsDecl = {
      schema: {
        schema: {
          type: 'object',
          properties: {
            count: { type: 'number', default: 1 },
          },
          additionalProperties: false,
        },
        defaults: { count: 1 },
      },
    };
    const target = { kind: 'pack' as const, packId: 'reentrant-pack', groupId: 'schema' };

    type CallerAsks = {
      SET_COUNT: { args: { value: unknown }; answer: { ok: boolean } };
      COMPLETE_ONBOARDING_INLINE: { args: {}; answer: { complete: boolean } };
    };
    const callerMachine = state<{ states: { idle: {} } }, never, CallerAsks>()({
      initial: 'idle',
      answers: {
        SET_COUNT: ({ value }) => {
          generated.services.settings.set(target, ['count'], value);
          return { ok: true };
        },
        COMPLETE_ONBOARDING_INLINE: () => {
          env.runtime.services.onboarding.complete();
          return { complete: env.runtime.services.onboarding.isComplete() };
        },
      },
      states: { idle: {} },
    });

    const registration = {
      id: 'reentrant-pack',
      name: 'Reentrant Pack',
      version: '1.0.0',
      settings: settingsDecl,
      bindServices: generated.bindServices,
      features: {
        caller: {
          system: {
            machine: callerMachine,
            receives: ['SET_COUNT', 'COMPLETE_ONBOARDING_INLINE'],
            asks: { SET_COUNT: [], COMPLETE_ONBOARDING_INLINE: [] },
          },
        },
      },
    };
    const declaration = {
      ...nativePackDeclarationFixture(registration),
      consumes: { services: ['host/settings'] },
    };
    const beforeNative = env.packs.catalog.getSnapshot().native;
    env.packs.catalog.setNative([...beforeNative, declaration as any]);
    env.packs.registerPack(registration);
    env.bus.send({ type: 'RELOAD_PACK', packId: 'reentrant-pack', systemIds: ['reentrant-pack/caller'] });

    // Valid re-entrant settings write succeeds synchronously inside the outer step transaction.
    const valid = await new Promise<any>((resolve) => {
      env.bus.ask({
        to: 'reentrant-pack/caller',
        name: 'SET_COUNT',
        args: { value: 7 },
        onProgress: () => {},
        onDone: resolve,
      });
    });
    expect(valid).toEqual({ ok: true, value: { ok: true } });
    expect(generated.services.settings.get<{ count: number }>(target)).toEqual({ count: 7 });

    // Invalid re-entrant settings write throws synchronously (refused by schema validation), leaving value unchanged.
    const invalid = await new Promise<any>((resolve) => {
      env.bus.ask({
        to: 'reentrant-pack/caller',
        name: 'SET_COUNT',
        args: { value: 'not-a-number' },
        onProgress: () => {},
        onDone: resolve,
      });
    });
    expect(invalid.ok).toBe(false);
    expect(generated.services.settings.get<{ count: number }>(target)).toEqual({ count: 7 });

    // During replacingData, an unrelated re-entrant settings write (outside the replacement scope)
    // is refused synchronously (not enqueued/bypassed).
    let releaseReplacement!: () => void;
    const replacementGate = new Promise<void>((resolve) => { releaseReplacement = resolve; });
    const replacing = env.runtime.services.settings.whileReplacingData(() => replacementGate);
    try {
      const duringReplace = await new Promise<any>((resolve) => {
        env.bus.ask({
          to: 'reentrant-pack/caller',
          name: 'SET_COUNT',
          args: { value: 99 },
          onProgress: () => {},
          onDone: resolve,
        });
      });
      expect(duringReplace.ok).toBe(false);
    } finally {
      releaseReplacement();
      await replacing;
    }
    expect(generated.services.settings.get<{ count: number }>(target)).toEqual({ count: 7 });

    // Re-entrant services.onboarding.complete() commits inside the active outer step transaction.
    expect(env.runtime.services.onboarding.isComplete()).toBe(false);
    const onboarded = await new Promise<any>((resolve) => {
      env.bus.ask({
        to: 'reentrant-pack/caller',
        name: 'COMPLETE_ONBOARDING_INLINE',
        args: {},
        onProgress: () => {},
        onDone: resolve,
      });
    });
    expect(onboarded).toEqual({ ok: true, value: { complete: true } });
    expect(env.runtime.services.onboarding.isComplete()).toBe(true);
  });

  it('INSTALL_PACK and DEV_INSTALL declare new pack entity types outside host.transact without outsideUnit errors', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'write-ownership-packs-'));
    const origEnv = { env: process.env.APACK_ENV, userDataDir: process.env.APACK_USER_DATA_DIR };
    process.env.APACK_ENV = 'test';
    process.env.APACK_USER_DATA_DIR = tmpDir;

    const packs = createPackRegistry({
      nativeDeclarations: [hostDeclaration],
      settingsForPack: (packId) => runtime.services.settings.forPack(packId),
    });
    const { database, engine } = openDatabaseStore({
      path: path.join(tmpDir, 'app.elmdb'),
      schema: packs,
    });
    const runHistory = _openTestRunHistory();
    const runtime = createHostRuntime({
      database,
      runHistory,
      engine,
      transport: { rootEvents: testRootEvents },
      appVersion: '1.0.0',
      packs,
    });
    let bus: ReturnType<typeof createBus> | undefined;
    cleanup = () => {
      bus?.stop();
      unbindHost();
      database.close();
      runHistory.database.close();
      for (const [key, value] of [['APACK_ENV', origEnv.env], ['APACK_USER_DATA_DIR', origEnv.userDataDir]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    };
    bindHost(runtime);

    packs.registerPack(hostRegistration({
      application: { machine: createApplicationSystem(packs), receives: APPLICATION_SYSTEM_EVENTS },
      settings: { machine: createSettingsSystem(), receives: [...settingsEvents] },
      packs: { machine: createPacksSystem(packs), receives: [...packsEvents] },
    }));

    bus = createBus({
      registry: packs,
      transact: (fn) => runtime.ears.transact(fn),
      onOutgoing: () => {},
      listen: (send) => testRootEvents.onIncoming((message) => send({ type: 'INCOMING', message })),
    });
    bus.start();

    const writeLocalPack = (id: string, entityType: string) => {
      const source = path.join(tmpDir, `src-${id}`);
      const manifest = {
        id,
        name: id,
        version: '1.0.0',
        data: { entities: { [entityType]: {} } },
      };
      fs.mkdirSync(path.join(source, 'dist', 'runtime'), { recursive: true });
      fs.mkdirSync(path.join(source, 'dist', 'types'), { recursive: true });
      fs.writeFileSync(path.join(source, 'apack.json'), JSON.stringify(manifest));
      const revision = _declarationRevision(manifest);
      const declaredEntities = _packEntityTypes(manifest);
      fs.writeFileSync(
        path.join(source, 'dist', PACK_LAYOUT.runtimeEntry),
        `module.exports = { registration: { id: '${id}', declarationRevision: '${revision}', ears: { entities: ${JSON.stringify(declaredEntities)}, relKinds: {}, roles: {} } } };`,
      );
      fs.writeFileSync(path.join(source, 'dist', PACK_LAYOUT.snapshot), JSON.stringify({
        declarationRevision: revision,
        format: PACK_SNAPSHOT_FORMAT,
        manifest,
        eventContracts: eventContractsFixture(manifest),
        types: { entities: { [entityType]: `export interface ${entityType} { label: string }` }, relKinds: {}, roles: {} },
        entityDestinations: {},
        facades: {},
      }));
      sealBuild(source);
      return { source, entityTypeName: Object.values(declaredEntities)[0]! };
    };

    // 1. INSTALL_PACK with a brand-new entity type (triggers admin.declare via openDatabaseStore)
    const { source: installSource, entityTypeName: freshGadgetType } = writeLocalPack('fresh-install-pack', 'FreshGadget');
    const installOutcome = await new Promise<any>((resolve) => {
      bus!.ask({
        to: 'host/packs',
        name: 'INSTALL_PACK',
        args: { packSlug: installSource, sourceKind: 'local' },
        onProgress: () => {},
        onDone: resolve,
      });
    });
    expect(installOutcome).toMatchObject({ ok: true, value: { packId: 'fresh-install-pack' } });
    // Newly declared entity type is immediately writable inside a transaction.
    runtime.ears.transact(() => {
      runtime.ears.create(freshGadgetType, { label: 'installed' });
    });
    expect(runtime.ears.query(freshGadgetType).ids()).toHaveLength(1);

    // 2. DEV_INSTALL with another brand-new entity type (triggers admin.declare outside host.transact)
    const { source: devSource, entityTypeName: devWidgetType } = writeLocalPack('fresh-dev-pack', 'DevWidget');
    const devArgs = authorizeDevPackRequest({ root: devSource });
    const devOutcome = await new Promise<any>((resolve) => {
      bus!.ask({
        to: 'host/packs',
        name: 'DEV_INSTALL',
        args: devArgs,
        onProgress: () => {},
        onDone: resolve,
      });
    });
    expect(devOutcome).toMatchObject({ ok: true, value: { packId: 'fresh-dev-pack' } });
    runtime.ears.transact(() => {
      runtime.ears.create(devWidgetType, { label: 'dev-installed' });
    });
    expect(runtime.ears.query(devWidgetType).ids()).toHaveLength(1);
  });

  it('RESET_APP runs real engine.admin.clear() outside host.transact and emits APP_RESET_COMPLETE', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'write-ownership-reset-'));
    const origEnv = { env: process.env.APACK_ENV, userDataDir: process.env.APACK_USER_DATA_DIR };
    process.env.APACK_ENV = 'test';
    process.env.APACK_USER_DATA_DIR = tmpDir;
    const packs = createPackRegistry({
      nativeDeclarations: [hostDeclaration],
      settingsForPack: (packId) => runtime.services.settings.forPack(packId),
    });
    const { database, engine } = openDatabaseStore({
      path: path.join(tmpDir, 'app.elmdb'),
      schema: packs,
    });
    const runHistory = _openTestRunHistory();
    const runtime = createHostRuntime({
      database,
      runHistory,
      engine,
      transport: { rootEvents: testRootEvents },
      appVersion: '1.0.0',
      packs,
    });
    let bus: ReturnType<typeof createBus> | undefined;
    cleanup = () => {
      bus?.stop();
      unbindHost();
      database.close();
      runHistory.database.close();
      for (const [key, value] of [['APACK_ENV', origEnv.env], ['APACK_USER_DATA_DIR', origEnv.userDataDir]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    };
    bindHost(runtime);

    packs.registerPack(hostRegistration({
      application: { machine: createApplicationSystem(packs), receives: APPLICATION_SYSTEM_EVENTS },
      settings: { machine: createSettingsSystem(), receives: [...settingsEvents] },
    }));

    const outgoing: Array<{ to: string; event: { type: string } }> = [];
    let resolveReset!: () => void;
    let rejectReset!: (error: Error) => void;
    const resetDone = new Promise<void>((resolve, reject) => {
      resolveReset = resolve;
      rejectReset = reject;
    });

    bus = createBus({
      registry: packs,
      transact: (fn) => runtime.ears.transact(fn),
      onOutgoing: (message) => {
        outgoing.push({ to: message.to, event: message.event as { type: string } });
        if (message.event.type === 'APP_RESET_COMPLETE') resolveReset();
        if (message.event.type === 'APP_RESET_FAILED') {
          rejectReset(new Error((message.event as { error?: string }).error ?? 'APP_RESET_FAILED'));
        }
      },
      listen: (send) => testRootEvents.onIncoming((message) => send({ type: 'INCOMING', message })),
    });
    bus.start();
    bus.send({ type: 'CLIENT_CONNECTED' });
    runtime.services.onboarding.complete();
    expect(runtime.services.onboarding.isComplete()).toBe(true);

    const resetEvent = { type: 'RESET_APP' as const };
    bindSettingsRequest(resetEvent, () => ({ kind: 'host', service: runtime.services.settings }));
    bus.send({ type: 'INCOMING', message: { to: 'host/settings', event: resetEvent } });

    await resetDone;
    expect(outgoing.some((m) => m.to === 'host/settings' && m.event.type === 'APP_RESET_COMPLETE')).toBe(true);
    expect(runtime.services.onboarding.isComplete()).toBe(false);
  });
});
