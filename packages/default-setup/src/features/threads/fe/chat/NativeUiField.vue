<template>
  <label ref="field" class="native-field flex min-w-0 flex-col gap-1.5" :style="fieldTheme" :data-native-plugin="node.plugin" :data-native-scroll-id="node.focusId">
    <span v-if="node.label || node.kind === 'input'" class="flex min-w-0 items-baseline justify-between gap-3">
      <span v-if="node.label" class="native-field-label min-w-0 text-[11px] leading-4 tracking-wide">{{ node.label }}</span>
      <span v-if="node.kind === 'input'" :style="{ visibility: focused ? 'visible' : 'hidden' }" :aria-hidden="!focused" class="native-field-hint shrink-0 whitespace-nowrap text-[10px]">Enter: {{ node.submitLabel }}</span>
    </span>
    <SelectRoot v-if="node.kind === 'select'" :model-value="selectToken" :open="visible && selectOpen" @update:open="selectOpen = visible && $event">
      <SelectTrigger :data-native-focus-id="node.focusId" :data-native-autofocus="node.autoFocus" :aria-label="node.label || 'Claude selection'"
        class="flex h-9 min-w-0 max-w-full items-center justify-between gap-3 rounded-lg border border-current bg-transparent px-2.5 text-[13px] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current" @keydown="selectKeydown">
        <span class="native-select-value truncate" :data-selected="selectedOption ? '' : undefined">{{ selectedLabel }}</span>
        <span class="native-select-chevron shrink-0" aria-hidden="true">{{ selectOpen ? '▴' : '▾' }}</span>
      </SelectTrigger>
      <SelectPortal>
        <SelectContent position="popper" :side-offset="4" @close-auto-focus="restoreSelectFocus" :style="{ ...fieldTheme, color: 'var(--native-field-text)' }" class="native-field z-50 max-h-[min(20rem,var(--reka-select-content-available-height))] min-w-[var(--reka-select-trigger-width)] overflow-hidden rounded-lg border border-current bg-[var(--native-field-inverse)] p-1 shadow-lg">
          <SelectViewport>
            <SelectItem v-for="option in node.options" :key="option.value" :value="optionToken(option.value)" @select="pickOption" class="cursor-default rounded px-3 py-2 text-[13px] outline-none data-[highlighted]:bg-[var(--native-field-text)] data-[highlighted]:text-[var(--native-field-inverse)]">
              <SelectItemText>{{ option.label }}</SelectItemText>
            </SelectItem>
          </SelectViewport>
        </SelectContent>
      </SelectPortal>
    </SelectRoot>
    <textarea v-else :key="textareaEpoch" ref="textarea" :data-native-focus-id="node.focusId" :data-native-autofocus="node.autoFocus" :value="draft" :rows="visibleRows" :style="{ maxHeight: maximumHeight + 'px' }" :placeholder="node.placeholder"
      :aria-label="node.label || 'Claude input'" :maxlength="nativeInputLimit" :aria-invalid="problem ? 'true' : undefined" :aria-describedby="problem ? 'native-field-problem-' + node.actionId : undefined"
      class="min-w-0 max-w-full resize-y rounded-lg border border-current bg-transparent px-3 py-2 text-[13px] leading-5 transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current"
      @input="change" @compositionstart="compositionStart" @compositionend="compositionEnd" @keydown="keydown" @focus="focused = true" @blur="focused = false" />
    <span v-if="problem" :id="'native-field-problem-' + node.actionId" role="alert" class="text-xs text-red-300">{{ problem }}</span>
  </label>
</template>

<script setup lang="ts">
import { computed, inject, ref, watch, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { SelectRoot, SelectTrigger, SelectPortal, SelectContent, SelectViewport, SelectItem, SelectItemText } from 'reka-ui'
import type { CSSProperties } from 'vue'
import { claudeUiColor } from './native-ui-paint.ts'
import { claudeNativeSiteVisible } from './native-client-input.ts'
import type { ClaudeUiNode, ClaudeUiFieldEvent } from '#generated/types.ts'
const props = defineProps<{ node: Extract<ClaudeUiNode, { kind: 'input' | 'select' }> }>()
const emit = defineEmits<{ field: [event: ClaudeUiFieldEvent]; 'composition-change': [active: boolean] }>()
const fieldTheme = computed<CSSProperties>(() => ({
  '--native-field-text': claudeUiColor(props.node.theme?.text ?? 'text'),
  '--native-field-inverse': claudeUiColor(props.node.theme?.inverseText ?? 'inverseText'),
}))
const field = ref<HTMLElement>(), textarea = ref<HTMLTextAreaElement>()
const maximumHeight = ref(Math.max(20, globalThis.innerHeight || 20))
const visibleRows = ref(props.node.kind === 'input' ? Math.min(props.node.rows, Math.max(1, Math.floor(maximumHeight.value / 20))) : 1)
let sizeObserver: ResizeObserver | undefined, sizeFrame: number | undefined
function measureRows() {
  const control = textarea.value, root = field.value
  if (!control || !root || props.node.kind !== 'input') return
  const style = getComputedStyle(control), line = parseFloat(style.lineHeight) || 20
  const padding = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0) + (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0)
  const viewport = globalThis.innerHeight || line + padding
  const previousRows = control.rows, previousMaxHeight = control.style.maxHeight
  const scrollPositions: [HTMLElement, number][] = [[control, control.scrollTop]]
  for (let parent = root.parentElement; parent; parent = parent.parentElement) scrollPositions.push([parent, parent.scrollTop])
  let available = viewport, chrome = 0
  try {
    // Measure the requested size before fitting it. Measuring only the already-fitted site
    // makes an intrinsically sized flex surface keep its compact one-row height forever.
    control.rows = Math.min(props.node.rows, Math.max(1, Math.floor((viewport - padding) / line)))
    control.style.maxHeight = viewport + 'px'
    const site = control.closest('[data-native-scroll-content]')?.parentElement
    if (site?.clientHeight) { const paint = getComputedStyle(site); available = Math.min(available, site.clientHeight - (parseFloat(paint.paddingTop) || 0) - (parseFloat(paint.paddingBottom) || 0)) }
    for (let parent = root.parentElement; parent; parent = parent.parentElement) {
      if (/auto|scroll|hidden|clip/.test(getComputedStyle(parent).overflowY) && parent.clientHeight) available = Math.min(available, parent.clientHeight)
    }
    chrome = Math.max(0, root.getBoundingClientRect().height - control.getBoundingClientRect().height)
  } finally {
    control.rows = previousRows
    control.style.maxHeight = previousMaxHeight
    for (const [element, top] of scrollPositions) element.scrollTop = top
  }
  maximumHeight.value = Math.max(line + padding, available - chrome)
  visibleRows.value = Math.min(props.node.rows, Math.max(1, Math.floor((maximumHeight.value - padding) / line)))
}
function scheduleRows() {
  if (sizeFrame !== undefined) cancelAnimationFrame(sizeFrame)
  sizeFrame = requestAnimationFrame(() => { sizeFrame = undefined; measureRows() })
}
onMounted(() => {
  sizeObserver = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(scheduleRows)
  if (field.value) sizeObserver?.observe(field.value)
  const site = field.value?.closest('[data-native-scroll-content]')?.parentElement
  if (site) sizeObserver?.observe(site)
  window.addEventListener('resize', scheduleRows)
  measureRows()
})
watch(() => [props.node.kind, props.node.kind === 'input' ? props.node.rows : 1], scheduleRows, { flush: 'post' })
onBeforeUnmount(() => { sizeObserver?.disconnect(); window.removeEventListener('resize', scheduleRows); if (sizeFrame !== undefined) cancelAnimationFrame(sizeFrame) })
// Frozen native ui_input bound; a drawn value may be longer than its callback permits.
const nativeInputLimit = 16384
const problem = ref<string>()
const originalSelection = computed(() => props.node.kind === 'select' ? props.node.selectedValue : undefined)
const draft = ref(originalSelection.value ?? props.node.value)
const visible = inject(claudeNativeSiteVisible, computed(() => true))
const selectOpen = ref(false)
const textareaEpoch = ref(0)
let retiredTextarea: HTMLTextAreaElement | undefined
function selectKeydown(event: KeyboardEvent) {
  // An open picker handles Escape itself. When closed, only a Pane claims that key.
  if (event.key === 'Escape' && !event.isComposing && !selectOpen.value && field.value?.closest('[data-native-pane-panel]')) return
  event.stopPropagation()
}
function restoreSelectFocus(event: Event) {
  // Reka normally returns focus to the trigger. A retired surface owns that decision.
  if (!visible.value || !field.value?.isConnected) event.preventDefault()
}
const selectedOption = computed(() => props.node.kind === 'select'
  ? props.node.options.find(option => option.value === draft.value)
  : undefined)
// Reka retains option identities while the popup is open. Prefix the native value
// to preserve identity through redraws and keep the valid empty value selectable.
const optionToken = (value: string) => 'option-' + value
const selectToken = computed(() => selectedOption.value ? optionToken(selectedOption.value.value) : '')
const selectedLabel = computed(() => props.node.kind === 'select' ? selectedOption.value?.label ?? 'none' : '')
let revision = props.node.revision
let nativeValue = props.node.value
let lastChangeValue = props.node.value
let composing = false
function setComposing(active: boolean) {
  if (composing === active) return
  composing = active
  emit('composition-change', active)
}
onBeforeUnmount(() => setComposing(false))
let replacement: { value: string | undefined } | undefined
const focused = ref(false)
watch(() => [props.node.value, props.node.revision, props.node.kind === 'select' ? props.node.options.map(option => option.value).join('\u0000') : '', originalSelection.value] as const, ([value, completed, , selected], [, previousCompletion]) => {
  if (value !== nativeValue || (props.node.kind === 'select' && !props.node.options.some(option => option.value === draft.value))) replacement = { value }
  // A native ui.select hook can rewrite the pick before invoking the callback.
  if (selected !== undefined && completed === revision && completed > previousCompletion) replacement = { value: selected }
  nativeValue = value
  if (!composing) applyReplacement(completed)
})
function applyReplacement(completed: number) {
  if (completed < revision || replacement === undefined) return
  draft.value = replacement.value
  lastChangeValue = replacement.value
  replacement = undefined
  problem.value = undefined
}
function restoreTextarea() {
  if (textarea.value) textarea.value.value = draft.value ?? ''
}
watch(visible, shown => {
  if (shown) return
  selectOpen.value = false
  if (!composing) return
  setComposing(false)
  draft.value = lastChangeValue
  applyReplacement(props.node.revision)
  restoreTextarea()
  // A browser can send both compositionend and input after collapse, even after reopening.
  // Retire that DOM target so neither event can act on the next visible field.
  retiredTextarea = textarea.value
  focused.value = false
  ++textareaEpoch.value
}, { flush: 'sync' })
function send(kind: ClaudeUiFieldEvent['kind']) {
  if (!visible.value || typeof draft.value !== 'string') return
  if (draft.value.length > nativeInputLimit) { problem.value = 'Shorten this field to 16,384 characters before sending it to Claude.'; return }
  ++revision
  problem.value = undefined
  emit('field', { actionId: props.node.actionId, revision, kind, value: draft.value })
}
function updateDraft(value: string, isComposing = false) {
  draft.value = value
  if (!composing && !isComposing && value !== lastChangeValue) { lastChangeValue = value; send('change') }
}
function change(event: Event) {
  if (event.target === retiredTextarea) return
  if (!visible.value) { restoreTextarea(); return }
  updateDraft((event.target as HTMLTextAreaElement).value, 'isComposing' in event && event.isComposing === true)
}
function compositionStart(event: CompositionEvent) {
  if (visible.value && event.target !== retiredTextarea) setComposing(true)
}
function compositionEnd(event: CompositionEvent) {
  if (event.target === retiredTextarea) return
  if (!visible.value || !composing) { restoreTextarea(); return }
  const control = textarea.value
  const owner = control?.ownerDocument
  const wasFocused = control && owner?.activeElement === control
  setComposing(false)
  change(event)
  applyReplacement(props.node.revision)
  // The deferred redraw may move this field after Chromium commits the text.
  // Restore only the original, still-visible field when the window has no other focus.
  if (wasFocused && owner) void nextTick(() => {
    if (visible.value && textarea.value === control && control.isConnected
      && owner.hasFocus() && owner.activeElement === owner.body) control.focus({ preventScroll: true })
  })
}
function pickOption(event: CustomEvent<{ value?: unknown }>) {
  const option = visible.value && selectOpen.value && props.node.kind === 'select'
    ? props.node.options.find(option => optionToken(option.value) === event.detail.value)
    : undefined
  if (!option) {
    event.preventDefault()
    return
  }
  draft.value = option.value
  send('select')
}
function keydown(event: KeyboardEvent) {
  if (event.target === retiredTextarea || event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || composing) return
  // The outer message composer must never treat field Enter as message submission.
  event.stopPropagation()
  const multiline = props.node.kind === 'input' && props.node.rows > 1
  if (event.shiftKey && multiline) return
  event.preventDefault()
  const field = textarea.value
  if (multiline && field && !event.ctrlKey && !event.metaKey && !event.altKey) {
    const caret = field.selectionStart
    if (caret === field.selectionEnd && field.value[caret - 1] === '\\') {
      field.setRangeText('\n', caret - 1, caret, 'end')
      updateDraft(field.value)
      return
    }
  }
  send('submit')
}
</script>

<style scoped>
.native-field { color: var(--native-field-text); }
.native-field-label { font-weight: 400; }
.native-field:focus-within .native-field-label { font-weight: 600; }
.native-field textarea, .native-field select { color: inherit; }
.native-field textarea::placeholder { color: currentColor; opacity: 0.5; }
.native-field-hint, .native-select-chevron, .native-select-value:not([data-selected]) { opacity: 0.5; }
[role="combobox"][data-state="closed"]:focus-visible .native-select-value[data-selected] {
  color: var(--native-field-inverse);
  background-color: var(--native-field-text);
}
.native-field option { color: var(--native-field-text); background-color: var(--native-field-inverse); }
.native-field option:checked { color: var(--native-field-inverse); background-color: var(--native-field-text); }
</style>
