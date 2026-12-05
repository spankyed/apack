// Internal `@apackdev/state` `System`-backed readers for generated `#generated/fe` contract readers
// (`useSurfaceState` / `readSurfaceState`, used for cross-pack published state contracts and detached `effectScope`
// reference providers). Component code within a pack uses `useState` from `#generated/state-fe` directly.
import { getCurrentScope, onScopeDispose, shallowReadonly, shallowRef, type Ref } from 'vue';
import type { System } from '@apackdev/state';
import { splitRef } from '../ids/refs.ts';
import { boundFeHost } from '../runtime/fe-host.ts';

function assertSurfaceRef(ref: string): void {
  if (!splitRef(ref)) throw new Error(`"${ref}" doesn't name a surface: a surface is named "<packId>/<featureId>"`);
}

function readFromSystem<TData>(sys: System, ref: string): { running: true; data: TData } | { running: false } {
  const snap = sys.read({ ref }) as { data: TData } | undefined;
  return snap ? { running: true, data: snap.data } : { running: false };
}

/** @internal Whether a surface is running at `ref` on the window's `@apackdev/state` system. */
export function _surfaceRunning(ref: string): boolean {
  assertSurfaceRef(ref);
  return readFromSystem(boundFeHost().stateSystem, ref).running;
}

/** @internal Follows a surface's `data` on the window's `@apackdev/state` system within the current Vue scope. */
export function _useSurfaceData<TData, TSelected>(
  ref: string,
  selector: (data: TData) => TSelected,
  options?: { readonly retainOnStop?: boolean },
): Readonly<Ref<TSelected | undefined>> {
  if (!getCurrentScope()) {
    throw new Error(`useSurfaceState("${ref}") runs in a component's setup or an effect scope: its ref follows the surface until that scope is disposed. Outside one, read it once with readSurfaceState()`);
  }
  assertSurfaceRef(ref);
  const sys = boundFeHost().stateSystem;
  const retainOnStop = options?.retainOnStop === true;
  const initial = readFromSystem<TData>(sys, ref);
  const selected = shallowRef<TSelected | undefined>(initial.running ? selector(initial.data) : undefined);
  const stop = sys.subscribe((changed) => {
    if (!changed.includes(ref)) return;
    const next = readFromSystem<TData>(sys, ref);
    if (next.running) selected.value = selector(next.data);
    else if (!retainOnStop) selected.value = undefined;
  });
  onScopeDispose(stop);
  return shallowReadonly(selected) as Readonly<Ref<TSelected | undefined>>;
}

/** @internal One-shot read of a surface's `data` from the window's `@apackdev/state` system. */
export function _readSurfaceData<TData, TSelected>(
  ref: string,
  selector: (data: TData) => TSelected,
): TSelected | undefined {
  assertSurfaceRef(ref);
  const current = readFromSystem<TData>(boundFeHost().stateSystem, ref);
  return current.running ? selector(current.data) : undefined;
}
