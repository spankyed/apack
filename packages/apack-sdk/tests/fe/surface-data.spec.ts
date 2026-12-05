import { afterEach, describe, expect, it, vi } from 'vitest';
import { effectScope } from 'vue';
import { state, system } from '@apackdev/state';
import { _readSurfaceData, _surfaceRunning, _useSurfaceData } from '../../src/fe/surface-data.ts';
import { startFeTestRuntime } from '../../src/testing/fe-runtime.ts';

const counterState = state<{ data: { count: number } }, { type: 'INC' }>()({
  data: { count: 0 },
  on: {
    INC: (_event, { data }) => ({ data: { count: data.count + 1 } }),
  },
});

let stopRuntime: (() => void) | undefined;
let sys: ReturnType<typeof system> | undefined;

afterEach(() => {
  sys?.stop();
  sys = undefined;
  stopRuntime?.();
  stopRuntime = undefined;
});

describe('surface-data helpers on @apackdev/state System', () => {
  it('follows a surface arriving, updating, reloading, and stopping, ignores unrelated refs, and cleans up on scope dispose', () => {
    sys = system({ side: 'window' });
    stopRuntime = startFeTestRuntime({ stateSystem: sys });

    expect(_surfaceRunning('pack/counter')).toBe(false);
    expect(_readSurfaceData('pack/counter', (d: { count: number }) => d.count)).toBeUndefined();

    const selector = vi.fn((d: { count: number }) => d.count);
    const scope = effectScope();
    const count = scope.run(() => _useSurfaceData('pack/counter', selector))!;
    expect(count.value).toBeUndefined();
    expect(selector).not.toHaveBeenCalled();

    // Unrelated ref activity must not invoke the selector
    const sibling = sys.start('pack/sibling', counterState);
    sys.send(sibling, { type: 'INC' });
    expect(selector).not.toHaveBeenCalled();

    const handle = sys.start('pack/counter', counterState);
    expect(_surfaceRunning('pack/counter')).toBe(true);
    expect(_readSurfaceData('pack/counter', (d: { count: number }) => d.count)).toBe(0);
    expect(count.value).toBe(0);
    expect(selector).toHaveBeenCalledTimes(1);

    sys.send(handle, { type: 'INC' });
    expect(count.value).toBe(1);

    // Stop drops dependency value to undefined, then reload picks up the restarted state
    sys.stop(handle);
    expect(_surfaceRunning('pack/counter')).toBe(false);
    expect(count.value).toBeUndefined();

    const reloaded = sys.start('pack/counter', counterState);
    expect(count.value).toBe(0);
    sys.send(reloaded, { type: 'INC' });
    expect(count.value).toBe(1);

    // After scope disposal, subsequent updates must neither update the ref nor call selector
    const callsBeforeDispose = selector.mock.calls.length;
    scope.stop();
    sys.send(reloaded, { type: 'INC' });
    expect(count.value).toBe(1);
    expect(selector).toHaveBeenCalledTimes(callsBeforeDispose);
  });

  it('retains the last value on stop when retainOnStop is true and survives unbindFeHost before sys.stop()', () => {
    sys = system({ side: 'window' });
    stopRuntime = startFeTestRuntime({ stateSystem: sys });

    const handle = sys.start('pack/counter', counterState);
    sys.send(handle, { type: 'INC' });

    const scope = effectScope();
    const count = scope.run(() => _useSurfaceData('pack/counter', (d: { count: number }) => d.count, { retainOnStop: true }))!;
    expect(count.value).toBe(1);

    // Unbinding the frontend host before sys.stop() must not throw in the subscriber
    stopRuntime();
    stopRuntime = undefined;
    expect(() => sys!.stop(handle)).not.toThrow();
    expect(count.value).toBe(1);

    scope.stop();
  });

  it('rejects a bare name that is not a feature ref', () => {
    sys = system({ side: 'window' });
    stopRuntime = startFeTestRuntime({ stateSystem: sys });
    expect(() => _surfaceRunning('counter')).toThrow('doesn\'t name a surface');
  });

  it('refuses _useSurfaceData outside a reactive scope', () => {
    sys = system({ side: 'window' });
    stopRuntime = startFeTestRuntime({ stateSystem: sys });
    expect(() => _useSurfaceData('pack/counter', (d: { count: number }) => d.count)).toThrow('effect scope');
  });
});
