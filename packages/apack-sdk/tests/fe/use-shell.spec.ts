// useShell() reads host/application on the window's `@apackdev/state` system for as long as the scope calling it
// lives: its refs follow the shell, stop when the scope is disposed, and it refuses to start outside a scope.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { effectScope } from 'vue';
import { useShell, type HostShellState } from '../../src/fe/shell.ts';
import { bindFeHost, unbindFeHost } from '../../src/runtime/fe-host.ts';

let observers: Array<(changed: readonly string[]) => void>;
let snapshot: { at: string; data: HostShellState };

const withSizes = (canvasHeight: number, at = 'running.connected'): { at: string; data: HostShellState } => ({
  at,
  data: {
    surfaceIds: ['memo-pack/memos'],
    activeSurfaceId: 'memo-pack/memos',
    surfaceVisibility: {},
    commands: [],
    panelSizes: { canvasHeight, inspectionWidth: 400 },
  },
});

beforeEach(() => {
  observers = [];
  snapshot = withSizes(50);
  const memoSurface = { id: 'memo-pack/memos', label: 'Memos' };
  const stateSystem = {
    read: ({ ref }: { ref: string }) => (ref === 'host/application' ? snapshot : undefined),
    subscribe: (observer: (changed: readonly string[]) => void) => {
      observers.push(observer);
      return () => { observers = observers.filter((o) => o !== observer); };
    },
    send: () => {},
  };
  bindFeHost({
    catalog: {} as never,
    stateSystem: stateSystem as never,
    secrets: {} as never,
    settings: {} as never,
    client: { send() {}, watchView: () => () => {} },
    packs: { surfaces: () => [memoSurface] } as never,
  });
});

afterEach(() => unbindFeHost());

it('follows the shell while its scope lives, and stops when the scope is disposed', () => {
  const scope = effectScope();
  const shell = scope.run(() => useShell())!;
  expect(shell.isOnboarding.value).toBe(false);

  snapshot = withSizes(80, 'onboarding.letter');
  for (const observer of observers) observer(['host/application']);
  expect(shell.panelSizes.value.canvasHeight).toBe(80);
  expect(shell.isOnboarding.value).toBe(true);

  scope.stop();
  expect(observers).toEqual([]);
});

it('refuses to start outside a scope, naming where it runs', () => {
  expect(() => useShell()).toThrow("useShell() runs in a component's setup or an effect scope");
  expect(observers).toEqual([]);
});
