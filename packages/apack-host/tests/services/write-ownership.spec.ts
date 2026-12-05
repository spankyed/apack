import { afterEach, describe, expect, it } from 'vitest';
import { WROTE_OUTSIDE_A_STEP, WriteOutsideUnitError } from '@apackdev/sdk/ears';
import { _createPackServices } from '@apackdev/sdk/services';
import { _openTestDatabase, _openTestRunHistory, nativePackDeclarationFixture, testRootEvents } from '@apackdev/sdk/testing';
import { bindHost } from '@apackdev/sdk/runtime';
import { unbindHost } from '@apackdev/sdk/runtime/internals';
import { createBus } from '../../src/bus/bus.ts';
import { createApplicationSystem, createSettingsSystem, hostDeclaration, hostRegistration, APPLICATION_SYSTEM_EVENTS, settingsEvents } from '../../src/features/index.ts';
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

    // While settingsSystem is in replacingData, action writes are refused by settingsSystem (not bypassed).
    await env.runtime.services.settings.whileReplacingData(async () => {
      expect(() => actionServices.settings.set(target, ['count'], 99)).toThrow(SettingsRefusedError);
    });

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
});
