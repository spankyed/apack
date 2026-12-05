import { afterEach, describe, expect, it, vi } from 'vitest';
import { computed, effectScope, ref } from 'vue';
import { state, system, type System } from '@apackdev/state';
import type { Surface } from '@apackdev/sdk/fe';
import type { FeatureRef } from '@apackdev/sdk/ids';

const mockApp = vi.hoisted(() => ({
  system: undefined as unknown as System,
  readSurface: (id: string) => mockApp.system.read({ ref: id }),
}));

vi.mock('@/main', () => ({
  applicationState: mockApp,
}));

const { useSurfaceTrail } = await import('@/views/layout/useSurfaceTrail');

const notesState = state<
  { data: { nested: { title: string } }; states: { list: Record<string, never>; detail: Record<string, never> } },
  { type: 'OPEN'; title: string } | { type: 'BACK' }
>()({
  initial: 'list',
  data: { nested: { title: 'Root' } },
  states: {
    list: {
      on: {
        OPEN: (e) => ({ at: 'detail', data: { nested: { title: e.title } } }),
      },
    },
    detail: {
      on: {
        BACK: () => ({ at: 'list' }),
      },
    },
  },
});

const otherState = state<{ data: { label: string } }, { type: 'RENAME'; label: string }>()({
  data: { label: 'Other' },
  on: {
    RENAME: (e) => ({ data: { label: e.label } }),
  },
});

let sys: System | undefined;
afterEach(() => {
  sys?.stop();
  sys = undefined;
});

function makeNotesSurface(chromeSpy: (snap: unknown) => void): Surface {
  return {
    id: 'pack/notes' as FeatureRef,
    label: 'Notes',
    state: notesState,
    chrome: {
      breadcrumb: (snap: { data: { nested: { title: string } } }) => {
        chromeSpy(snap);
        return { label: snap.data.nested.title, target: 'list' };
      },
      menu: (snap: { data: { nested: { title: string } } }) => [
        { label: `Action ${snap.data.nested.title}`, event: { type: 'BACK' } },
      ],
      states: {
        detail: {
          breadcrumb: (snap: { data: { nested: { title: string } } }) => ({ label: `Detail: ${snap.data.nested.title}`, target: 'detail' }),
        },
      },
    },
  };
}

describe('useSurfaceTrail', () => {
  it('derives crumbs, menuItems, and target reactively from the state system and unsubscribes on dispose', () => {
    sys = system({ side: 'window' });
    mockApp.system = sys;
    const notesHandle = sys.start('pack/notes', notesState);
    const otherHandle = sys.start('pack/other', otherState);

    const chromeSpy = vi.fn();
    const notesSurface = makeNotesSurface(chromeSpy);
    const otherSurface: Surface = {
      id: 'pack/other' as FeatureRef,
      label: 'Other',
      state: otherState,
      chrome: {
        breadcrumb: (snap: { data: { label: string } }) => ({ label: snap.data.label, target: 'other' }),
      },
    };

    const active = ref<Surface>(notesSurface);
    const scope = effectScope();
    const trail = scope.run(() => useSurfaceTrail(computed(() => active.value)))!;

    expect(trail.value.crumbs.map((c) => c.label)).toEqual(['Root']);
    expect(trail.value.menuItems.map((m) => m.label)).toEqual(['Action Root']);
    expect(trail.value.target).toBe('list');

    // Unrelated surface updates do not trigger chrome re-evaluation
    const callsBeforeOther = chromeSpy.mock.calls.length;
    sys.send(otherHandle, { type: 'RENAME', label: 'Other 2' });
    expect(trail.value.crumbs.map((c) => c.label)).toEqual(['Root']);
    expect(chromeSpy.mock.calls.length).toBe(callsBeforeOther);

    // State transition updates crumbs, menuItems, and target
    sys.send(notesHandle, { type: 'OPEN', title: 'Alpha' });
    expect(trail.value.crumbs.map((c) => c.label)).toEqual(['Detail: Alpha']);
    expect(trail.value.menuItems.map((m) => m.label)).toEqual(['Action Alpha']);
    expect(trail.value.target).toBe('detail');

    // Switching displayed surface follows the new surface immediately
    active.value = otherSurface;
    expect(trail.value.crumbs.map((c) => c.label)).toEqual(['Other 2']);

    // Stopping the scope unsubscribes from future system steps
    scope.stop();
    const beforeDisposeUpdate = trail.value.crumbs.map((c) => c.label);
    sys.send(otherHandle, { type: 'RENAME', label: 'After Dispose' });
    expect(trail.value.crumbs.map((c) => c.label)).toEqual(beforeDisposeUpdate);
  });

  it('never passes fabricated empty data to chrome callbacks when a surface is not running or during teardown', () => {
    sys = system({ side: 'window' });
    mockApp.system = sys;
    const chromeSpy = vi.fn();
    const notesSurface = makeNotesSurface(chromeSpy);

    const active = ref<Surface>(notesSurface);
    const scope = effectScope();
    const trail = scope.run(() => useSurfaceTrail(computed(() => active.value)))!;

    // Surface has not started yet: chrome callbacks must NOT be invoked with `{}`
    expect(chromeSpy).not.toHaveBeenCalled();
    expect(trail.value.menuItems).toEqual([]);
    expect(trail.value.crumbs).toEqual([{ label: 'Notes', target: '' }]);

    // Start surface and update
    const handle = sys.start('pack/notes', notesState);
    sys.send(handle, { type: 'OPEN', title: 'Live' });
    expect(trail.value.crumbs.map((c) => c.label)).toEqual(['Detail: Live']);

    // Stop surface (e.g. reload/shutdown): retains last valid snapshot instead of crashing chrome with `{}`
    sys.stop(handle);
    expect(() => trail.value).not.toThrow();
    expect(trail.value.crumbs.map((c) => c.label)).toEqual(['Detail: Live']);

    scope.stop();
  });
});
