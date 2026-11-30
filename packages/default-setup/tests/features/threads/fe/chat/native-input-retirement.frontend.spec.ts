import { computed, createApp, h, nextTick, provide, reactive, ref } from 'vue'
import NativeUiField from '#features/threads/fe/chat/NativeUiField.vue'
import { claudeNativeSiteVisible } from '#features/threads/fe/chat/native-client-input.ts'

it('does not send an input composition from collapsed Session tools', async () => {
  const visibility = ref(true)
  const node = reactive({
    kind: 'input' as const, actionId: 'native-notes', focusId: 'native-notes',
    revision: 0, value: 'Original notes', autoFocus: false, rows: 2, submitLabel: 'Apply',
  })
  const onField = vi.fn()
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({
    setup() {
      provide(claudeNativeSiteVisible, computed(() => visibility.value))
      return () => h('div', { style: { display: visibility.value ? '' : 'none' } },
        h(NativeUiField, { node, onField }))
    },
  })
  app.mount(root)
  let input = root.querySelector('textarea')!
  const retired = input
  const change = (value: string, isComposing: boolean) => {
    input.value = value
    input.dispatchEvent(new InputEvent('input', { isComposing, bubbles: true }))
  }
  const end = (data: string) => input.dispatchEvent(new CompositionEvent('compositionend', { data, bubbles: true }))
  try {
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    change('Original notes 仮', true)
    expect(onField).not.toHaveBeenCalled()
    visibility.value = false
    await nextTick()
    input.value = 'Original notes 仮'
    end('仮')
    change('A late DOM value', false)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(onField).not.toHaveBeenCalled()

    visibility.value = true
    await nextTick()
    input = root.querySelector('textarea')!
    expect(input).not.toBe(retired)
    expect(input.value).toBe('Original notes')
    retired.value = 'Original notes 仮'
    retired.dispatchEvent(new CompositionEvent('compositionend', { data: '仮', bubbles: true }))
    retired.dispatchEvent(new InputEvent('input', { inputType: 'insertFromComposition', data: '仮', bubbles: true }))
    expect(onField).not.toHaveBeenCalled()
    expect(input.value).toBe('Original notes')

    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    change('Original notes 済', true)
    end('済')
    expect(onField).toHaveBeenCalledExactlyOnceWith({
      actionId: 'native-notes', kind: 'change', revision: 1, value: 'Original notes 済',
    })
  } finally {
    app.unmount()
    root.remove()
  }
})
