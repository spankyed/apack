// Reactive breadcrumbs, context menu, and active route target for the displayed surface.
// Derived directly from `@apackdev/state` `System` reads and subscriptions — no `TRAIL_UPDATE` double-commit loop.
import { computed, onScopeDispose, shallowRef, watch, type ComputedRef } from 'vue';
import type { Surface } from '@apackdev/sdk/fe';
import { computeCrumbs, type UpdateData } from '@apackdev/host/fe';
import { applicationState } from '@/main';

export function useSurfaceTrail(surface: ComputedRef<Surface>): ComputedRef<UpdateData> {
  const snapshot = shallowRef<{ readonly id: string; readonly at?: string; readonly data: unknown } | undefined>(undefined);

  const sync = () => {
    const current = surface.value;
    const snap = applicationState.readSurface(current.id);
    if (snap) {
      snapshot.value = { id: current.id, at: snap.at, data: snap.data };
    } else if (snapshot.value?.id !== current.id) {
      snapshot.value = undefined;
    }
  };

  watch(surface, sync, { immediate: true, flush: 'sync' });
  onScopeDispose(applicationState.system.subscribe((changed) => {
    if (changed.includes(surface.value.id)) sync();
  }));

  return computed(() => {
    const current = surface.value;
    const snap = snapshot.value?.id === current.id ? snapshot.value : undefined;
    return computeCrumbs({
      id: current.id,
      at: snap?.at,
      data: snap?.data ?? {},
      ...(snap ? { chrome: current.chrome } : {}),
    });
  });
}
