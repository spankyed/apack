// @vitest-environment jsdom
// What a surface's component holds for the user survives the remount a reconnect causes: the draft is kept by
// the bound host and the surface's ref, so unmounting and remounting hands back the same ref.
import { afterEach, expect, it } from 'vitest';
import { createApp, defineComponent, h, nextTick, ref } from 'vue';
import type { FeatureRef } from '../../src/ids/index.ts';
import { useSurfaceDraft } from '../../src/fe/surface-draft.ts';
import { bindFeHost, unbindFeHost } from '../../src/runtime/fe-host.ts';

afterEach(() => unbindFeHost());

function bindWindow() {
  bindFeHost({
    catalog: {} as never,
    stateSystem: {} as never,
    secrets: {} as never,
    settings: {} as never,
    client: { send() {}, watchView: () => () => {} },
    packs: {} as never,
  });
}

/** A component that edits a draft, as an editor's `v-model` would */
const Editor = defineComponent({
  props: {
    surface: { type: String, required: true },
    initial: { type: String, required: true },
  },
  setup(props) {
    const text = useSurfaceDraft(props.surface as FeatureRef, 'text', props.initial);
    return () => h('input', { value: text.value, onInput: (e: Event) => { text.value = (e.target as HTMLInputElement).value; } });
  },
});

function mount(surface: FeatureRef, initial = 'initial') {
  const element = document.createElement('div');
  const generation = ref(0);
  const app = createApp(defineComponent({
    setup: () => () => h(Editor, { key: generation.value, surface, initial }),
  }));
  app.mount(element);
  const input = () => element.querySelector('input')!;
  return {
    value: () => input().value,
    type(value: string) { input().value = value; input().dispatchEvent(new Event('input')); },
    remount: () => { generation.value += 1; },
    unmount: () => app.unmount(),
  };
}

it('hands the remounted surface what was typed before a reconnect remount', async () => {
  bindWindow();
  const editor = mount('pack/notes' as FeatureRef);
  editor.type('typed');
  await nextTick();

  editor.remount();
  await nextTick();

  expect(editor.value(), 'the draft survives the remount a reconnect causes').toBe('typed');
  editor.unmount();
});

it("keeps each surface's draft to itself, and starts a newly bound window with none", async () => {
  bindWindow();
  const notes = mount('pack/notes' as FeatureRef);
  const other = mount('pack/other' as FeatureRef);
  notes.type('notes text');
  await nextTick();
  expect(other.value(), 'another surface has a draft of its own').toBe('initial');
  notes.unmount();
  other.unmount();

  unbindFeHost();
  bindWindow();
  const again = mount('pack/notes' as FeatureRef, 'fresh');
  expect(again.value(), 'a draft lasts as long as its window').toBe('fresh');
  again.unmount();
});
