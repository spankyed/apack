<template>
  <Teleport :to="dockTarget ?? 'body'" :disabled="!docked">
  <section ref="panel" data-native-pane-panel :data-placement="docked ? 'dock' : 'inline'" @keydown="panelKey"
    class="native-pane-panel min-h-0 shrink-0 border-white/[0.06] bg-[#202022] px-5 py-3"
    :class="docked ? 'native-pane-dock relative flex flex-col border-l' : 'border-b'" :style="docked ? { width: dockWidth + 'px' } : undefined" aria-label="Claude panes">
    <header ref="header" class="native-pane-header mb-3 flex shrink-0 items-center gap-2 border-b border-white/[0.05] pb-2">
      <div v-if="panes.roster.panes.length > 1" class="flex min-w-0 flex-1 gap-1 overflow-x-auto" role="tablist" aria-label="Claude pane tabs">
        <button v-for="pane in panes.roster.panes" :key="pane.id" type="button" role="tab" :aria-selected="pane.id === shown" :tabindex="pane.id === shown ? 0 : -1"
          class="max-w-48 shrink-0 truncate rounded-md border border-transparent px-3 py-1.5 text-xs font-medium text-neutral-400 hover:text-neutral-200 focus-visible:outline focus-visible:outline-blue-400" :class="{ '!border-white/[0.08] bg-white/[0.06] !text-neutral-100': pane.id === shown }"
          @click="emit('operate', { kind: 'show', id: pane.id })" @keydown="tabKey($event, pane.id)">{{ pane.title }}</button>
      </div>
      <span v-else class="flex-1 truncate text-xs font-medium text-neutral-300">{{ title }}</span>
      <button v-if="(docked ? preferredColumns : preferredRows) !== undefined" type="button" class="rounded p-1 text-neutral-500 hover:bg-white/[0.06] hover:text-neutral-200 focus-visible:outline focus-visible:outline-blue-400" :aria-label="resetLabel" :title="resetLabel" @click="resize(undefined)"><RotateCcw :size="12" /></button>
      <button type="button" class="rounded p-1 text-neutral-500 hover:bg-white/[0.06] hover:text-neutral-200 focus-visible:outline focus-visible:outline-blue-400" :aria-label="`Close ${title}`" @click="emit('operate', { kind: 'close', id: shown })"><X :size="14" /></button>
    </header>
    <div ref="site" class="native-pane-surface min-w-0 overflow-auto text-[13px] leading-5 outline-none" :class="docked ? 'min-h-0 flex-1 overscroll-contain' : 'min-h-10'" :style="docked ? undefined : { height: `${bodyRows * rowPixels}px` }" role="tabpanel" :aria-label="title" tabindex="0"
      @focusin="focusIn" @focusout="focusOut" @compositionstart="composing = true" @compositionend="finishComposition"
      @keydown="siteKey" @pointerover="hover.point" @pointermove="hover.point" @pointerleave="hover.leave">
      <div data-native-scroll-content><NativeUiNode v-if="panes.body.status === 'live'" :node="panes.body.tree" @press="(id, href) => emit('press', id, href)" @field="emit('field', $event)" />
      <p v-else-if="panes.body.status === 'error'" role="status" class="text-xs text-neutral-500">Claude pane unavailable</p>
      <span v-else class="text-xs text-neutral-500" role="status">Loading pane…</span></div>
    </div>
    <div role="separator" aria-label="Resize Claude pane" :aria-orientation="docked ? 'vertical' : 'horizontal'" tabindex="0"
      :aria-valuemin="resizeMin" :aria-valuemax="resizeMax" :aria-valuenow="resizeSize" :aria-valuetext="`${resizeSize} ${docked ? 'columns' : 'rows'}`"
      class="group flex touch-none select-none items-center justify-center rounded-sm outline-none focus-visible:bg-blue-400/10 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-blue-400/60"
      :class="docked ? 'absolute inset-y-0 -left-1 z-10 w-3 cursor-col-resize' : 'native-pane-resize -mx-5 -mb-3 mt-2 h-3 cursor-row-resize'"
      @pointerdown="startResize" @pointermove="moveResize" @pointerup="endResize" @pointercancel="endResize" @lostpointercapture="endResize" @keydown="resizeKey">
      <span aria-hidden="true" class="rounded-full bg-white/10 transition-colors group-hover:bg-white/30 group-focus-visible:bg-blue-400/60" :class="docked ? 'h-8 w-0.5' : 'h-0.5 w-8'" />
    </div>
    <span aria-hidden="true" class="pointer-events-none invisible absolute left-0 top-0 size-0 overflow-hidden">
      <span ref="cardCeiling" class="block w-px" style="height: var(--composer-card-max-height, 0px)" />
    </span>
    <span ref="measure" data-pane-cell-measure aria-hidden="true" class="pointer-events-none invisible fixed -left-[9999px] whitespace-pre font-mono text-[13px]">0000000000</span>
  </section>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, ref, watch, provide, onBeforeUnmount, onMounted, nextTick } from 'vue'
import { X, RotateCcw } from 'lucide-vue-next'
import type { ClaudeUiPanePresentation, ClaudeUiPaneEvent, ClaudeUiFocusEvent, ClaudeUiFocusReply, ClaudeUiFieldEvent } from '#generated/types.ts'
import { useClaudeSiteScroll } from './native-site-scroll.ts'
import { useNativeSelectFocus } from './native-select-focus.ts'
import NativeUiNode from './NativeUiNode.vue'
import { useClaudeHoverSurface, claudeHoverSurface } from './native-ui-hover.ts'
import { pressClaudeUiHotkey } from './native-ui-hotkeys.ts'
const props = defineProps<{ panes: ClaudeUiPanePresentation; focus?: ClaudeUiFocusReply; grantFocus?: string | null; canGrantFocus?(): boolean; preferredRows?: number; preferredColumns?: number; dockTarget?: HTMLElement; inlineHeightLimit?: number; attachmentId?: string; initialFocusRevision?: number }>()
const emit = defineEmits<{ 'resize-rows': [rows: number | undefined]; 'resize-columns': [columns: number | undefined]; dock: [docked: boolean]; operate: [event: ClaudeUiPaneEvent]; press: [id: string, href?: string]; field: [event: ClaudeUiFieldEvent]; 'focus-report': [event: ClaudeUiFocusEvent]; 'return-focus': []; scroll: [event: import('#generated/types.ts').ClaudeUiScrollEvent] }>()
const shown = computed(() => props.panes.roster.shown_id)
const activePane = computed(() => props.panes.roster.panes.find(pane => pane.id === shown.value))
const title = computed(() => activePane.value?.title ?? 'Claude pane')
const minRows = 2, rowPixels = ref(20), bodyHeightBudget = ref(568), availableHeight = ref(768), paneChrome = ref(0)
const maxRows = computed(() => {
  const available = Math.min(bodyHeightBudget.value, props.inlineHeightLimit === undefined ? Infinity : props.inlineHeightLimit - paneChrome.value)
  return Math.max(minRows, Math.floor(available / rowPixels.value))
})
const bodyRows = computed(() => Math.max(minRows, Math.min(maxRows.value, props.preferredRows ?? activePane.value?.rows ?? Math.floor(availableHeight.value / rowPixels.value / 3))))
const docked = ref(false), cellWidth = ref(0), surfaceWidth = ref(0), dockChrome = ref(0)
const surfaceColumns = computed(() => cellWidth.value > 0 ? Math.floor(surfaceWidth.value / cellWidth.value) : 0)
const minColumns = 24
// Keep at least 48 columns for the desktop transcript and composer controls.
const maxColumns = computed(() => Math.max(minColumns, Math.floor((surfaceWidth.value - dockChrome.value) / (cellWidth.value || 1)) - 48))
const requestedColumns = computed(() => props.preferredColumns ?? activePane.value?.columns
  ?? Math.min(Math.floor(surfaceColumns.value * 0.45), 90, surfaceColumns.value - 70))
const bodyColumns = computed(() => Math.max(minColumns, Math.min(maxColumns.value, requestedColumns.value)))
const dockWidth = computed(() => Math.ceil(bodyColumns.value * cellWidth.value + dockChrome.value))
const resizeMin = computed(() => docked.value ? minColumns : minRows)
const resizeMax = computed(() => docked.value ? maxColumns.value : maxRows.value)
const resizeSize = computed(() => docked.value ? bodyColumns.value : bodyRows.value)
const resetLabel = computed(() => docked.value ? 'Use requested pane width' : 'Use requested pane height')
function resize(size: number | undefined) {
  const bounded = size === undefined ? undefined : Math.max(resizeMin.value, Math.min(resizeMax.value, size))
  if (docked.value) emit('resize-columns', bounded)
  else emit('resize-rows', bounded)
}
let drag: { id: number; origin: number; size: number; element: HTMLElement } | undefined
function pointerPosition(event: PointerEvent) { return docked.value ? -event.clientX : event.clientY }
function startResize(event: PointerEvent) {
  if (event.button !== 0) return
  event.preventDefault()
  const element = event.currentTarget as HTMLElement
  drag = { id: event.pointerId, origin: pointerPosition(event), size: resizeSize.value, element }
  element.setPointerCapture?.(event.pointerId)
}
function moveResize(event: PointerEvent) {
  if (!drag || drag.id !== event.pointerId) return
  event.preventDefault()
  const unit = docked.value ? cellWidth.value : rowPixels.value
  resize(drag.size + Math.round((pointerPosition(event) - drag.origin) / unit))
}
function endResize() {
  const previous = drag; drag = undefined
  if (previous?.element.hasPointerCapture?.(previous.id)) previous.element.releasePointerCapture(previous.id)
}
function resizeKey(event: KeyboardEvent) {
  if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
  const arrows: Record<string, number> = docked.value ? { ArrowLeft: 1, ArrowRight: -1 } : { ArrowUp: -1, ArrowDown: 1 }
  const bounds: Record<string, number> = { Home: resizeMin.value, End: resizeMax.value }
  const step = ({ PageUp: -4, PageDown: 4 } as Record<string, number>)[event.key] ?? arrows[event.key]
  const size = step === undefined ? bounds[event.key] : resizeSize.value + step
  if (size === undefined) return
  event.preventDefault()
  event.stopPropagation()
  resize(size)
}
const site = ref<HTMLElement | null>(null)
const scroll = useClaudeSiteScroll({ element: site, cellWidth: () => (measure.value?.getBoundingClientRect().width ?? 0) / 10, state: () => props.panes.scroll, paneId: () => shown.value ?? undefined, emit: event => emit('scroll', event) })
const panel = ref<HTMLElement | null>(null), header = ref<HTMLElement | null>(null), measure = ref<HTMLElement | null>(null)
const cardCeiling = ref<HTMLElement | null>(null)
let inlineCard: HTMLElement | null = null
let lastLayout = ''
let movingPane = false
const hover = useClaudeHoverSurface(); provide(claudeHoverSurface, hover); onBeforeUnmount(() => hover.dispose())
watch(() => props.panes.body, () => hover.invalidate(), { flush: 'post' })
let revision = props.initialFocusRevision ?? 0, applying = false, held = false, autoEntering = false
let consumedGrant: string | null = null
const composing = ref(false)
function finishComposition() {
  composing.value = false
  updatePlacement()
}
function updatePlacement() {
  if (!composing.value) docked.value = !!props.dockTarget && surfaceColumns.value >= 110
}
watch(docked, async (dock) => {
  const target = document.activeElement
  const focused = target instanceof HTMLElement && panel.value?.contains(target) ? target : null
  endResize()
  movingPane = !!focused
  emit('dock', dock)
  await nextTick()
  if (focused?.isConnected && document.activeElement === document.body && document.hasFocus()) focused.focus({ preventScroll: true })
  movingPane = false
  if (focused && !panel.value?.contains(document.activeElement)) releaseFocus()
  reportLayout()
})
onBeforeUnmount(() => emit('dock', false))
const selectFocus = useNativeSelectFocus(site, releaseFocus, reportFocus, panel)
function revealBelowHeader(target: EventTarget | null) {
  const heading = header.value, card = inlineCard
  if (docked.value || !heading || !card?.scrollTop || !(target instanceof HTMLElement) || target === site.value || getComputedStyle(heading).position !== 'sticky') return
  const field = target.closest<HTMLElement>('label[data-native-scroll-id]') ?? target
  const overlap = heading.getBoundingClientRect().bottom + 4 - field.getBoundingClientRect().top
  if (overlap > 0) card.scrollTop -= overlap
}
function focusIn(event: FocusEvent) {
  if (applying || movingPane || !shown.value || !site.value || event.target !== document.activeElement) return
  revealBelowHeader(event.target)
  if (selectFocus.returnsToTrigger(event.target) && held) return
  reportFocus(event.target)
}
function reportFocus(element: EventTarget | null) {
  if (!shown.value) return
  held = true
  const target = element instanceof HTMLElement && !element.closest('[data-native-client]') ? element.closest<HTMLElement>('[data-native-focus-id]') : null
  emit('focus-report', { paneId: shown.value, revision: ++revision, isHeld: true, focusId: target?.dataset.nativeFocusId ?? (element === site.value ? null : undefined), by: autoEntering ? 'auto' : 'person' })
}
function focusOut(event: FocusEvent) {
  if (applying || movingPane || panel.value?.contains(event.relatedTarget as Node | null) || selectFocus.entersPopup(event.relatedTarget)) return
  releaseFocus()
}
function releaseFocus() {
  selectFocus.reset()
  if (!held || !shown.value) return
  held = false; emit('focus-report', { paneId: shown.value, revision: ++revision, isHeld: false, by: 'person' })
}
function panelKey(event: KeyboardEvent) { if (!site.value?.contains(event.target as Node)) siteKey(event) }
function siteKey(event: KeyboardEvent) {
  if (event.isComposing || composing.value) return
  if (event.key === 'Tab') event.stopPropagation()
  if (event.key === 'Escape') {
    event.preventDefault(); event.stopPropagation()
    if (activePane.value?.close_on_escape) emit('operate', { kind: 'close', id: shown.value })
    else { emit('operate', { kind: 'focus', id: null }); emit('return-focus') }
    return
  }
  pressClaudeUiHotkey(event, site.value)
}
function tabKey(event: KeyboardEvent, id: string) {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
  const panes = props.panes.roster.panes, index = panes.findIndex(pane => pane.id === id)
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? panes.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + panes.length) % panes.length
  event.preventDefault(); event.stopPropagation(); emit('operate', { kind: 'show', id: panes[next].id })
  const tabs = (event.currentTarget as HTMLElement).parentElement?.querySelectorAll<HTMLElement>('[role="tab"]'); tabs?.[next]?.focus()
}
function reportLayout() {
  const element = site.value, id = shown.value, cell = cellWidth.value
  if (!element || !id || cell <= 0 || element.clientHeight <= 0 || element.clientWidth <= 0) return
  const line = rowPixels.value
  const layout: ClaudeUiPaneEvent = {
    kind: 'layout', id,
    placement: docked.value ? 'dock' : 'inline',
    columns: Math.max(1, Math.floor(element.clientWidth / cell)),
    rows: Math.max(1, Math.floor(element.clientHeight / line)),
    offset: Math.max(0, Math.floor(element.scrollTop / line)),
    viewport: { columns: Math.max(1, surfaceColumns.value), rows: Math.max(1, Math.floor(availableHeight.value / line)) },
  }
  const key = JSON.stringify(layout)
  if (key !== lastLayout) { lastLayout = key; emit('operate', layout) }
}
let observer: ResizeObserver | undefined, siblings: MutationObserver | undefined
onMounted(() => {
  const pane = panel.value
  const body = site.value
  if (!pane || !body) return
  const area = pane.closest<HTMLElement>('[data-testid="chat-composer-area"]')
  const workspace = pane.closest<HTMLElement>('[data-native-pane-workspace]') ?? area
  const card = inlineCard = pane.parentElement
  const update = () => {
    if (workspace && (!workspace.clientWidth || !workspace.clientHeight)) return
    availableHeight.value = workspace?.clientHeight || window.innerHeight || 768
    surfaceWidth.value = workspace?.clientWidth || window.innerWidth
    cellWidth.value = (measure.value?.getBoundingClientRect().width ?? 0) / 10
    const chrome = getComputedStyle(pane)
    dockChrome.value = (parseFloat(chrome.paddingLeft) || 0) + (parseFloat(chrome.paddingRight) || 0) + 1
    rowPixels.value = Number.parseFloat(getComputedStyle(body).lineHeight) || 20
    const cardLimit = card && Number.parseFloat(getComputedStyle(card).maxHeight)
    bodyHeightBudget.value = availableHeight.value - 200
    if (!docked.value) paneChrome.value = pane.offsetHeight - body.offsetHeight
    if (!docked.value && card && cardLimit && Number.isFinite(cardLimit)) {
      // The sticky toolbar covers the draft if a pane takes space the card has already
      // reserved for the transcript. Measure the remaining space in this card.
      let reserved = pane.offsetHeight - body.offsetHeight + card.offsetHeight - card.clientHeight
      for (const sibling of card.children) {
        if (!(sibling instanceof HTMLElement) || sibling === pane || !sibling.offsetHeight) continue
        const style = getComputedStyle(sibling)
        if (style.position === 'absolute' || style.position === 'fixed') continue
        reserved += sibling.offsetHeight + (Number.parseFloat(style.marginTop) || 0) + (Number.parseFloat(style.marginBottom) || 0)
      }
      bodyHeightBudget.value = Math.min(bodyHeightBudget.value, cardLimit - reserved)
    }
    updatePlacement()
    void nextTick(reportLayout)
  }
  observer = new ResizeObserver(update)
  const observe = () => {
    observer?.disconnect()
    observer?.observe(body)
    // The card's ceiling can change while its current content still fits at the same height.
    if (cardCeiling.value) observer?.observe(cardCeiling.value)
    if (workspace) observer?.observe(workspace)
    if (card) {
      observer?.observe(card)
      for (const child of card.children) observer?.observe(child)
    }
    update()
  }
  if (card) {
    siblings = new MutationObserver(observe)
    siblings.observe(card, { childList: true })
  }
  observe()
})
onBeforeUnmount(() => { endResize(); siblings?.disconnect(); observer?.disconnect() })
watch(shown, () => { selectFocus.reset(); held = false; void nextTick(reportLayout) })
watch(() => props.attachmentId, () => { lastLayout = ''; void nextTick(reportLayout) })
watch([() => props.panes.roster.focused_id, () => props.grantFocus, () => props.panes.body.status], async ([id, grant, status]) => {
  if (!grant) consumedGrant = null
  if (!id || id !== grant || consumedGrant === grant || id !== shown.value || status !== 'live') return
  await nextTick()
  if (props.grantFocus !== grant || props.panes.roster.focused_id !== id) return
  const element = site.value
  if (!element || panel.value?.contains(document.activeElement)) return
  consumedGrant = grant
  if (!document.hasFocus() || props.canGrantFocus?.() === false) {
    emit('operate', { kind: 'focus', id: null })
    return
  }
  autoEntering = true
  try { (element.querySelector<HTMLElement>('[data-native-autofocus="true"]') ?? element).focus() } finally { autoEntering = false }
})
watch(() => props.focus, reply => {
  const element = site.value
  if (!reply || reply.paneId !== shown.value || reply.revision !== revision || !held || composing.value || !element?.contains(document.activeElement) || !document.hasFocus()) return
  const target = reply.focusId === null ? element : [...element.querySelectorAll<HTMLElement>('[data-native-focus-id]')].find(item => item.dataset.nativeFocusId === reply.focusId)
  if (!target || (target instanceof HTMLButtonElement && target.disabled)) return
  applying = true
  try {
    target.focus({ preventScroll: true })
    const bounds = element.getBoundingClientRect(), control = target.getBoundingClientRect()
    if (control.top < bounds.top) scroll.reveal(element.scrollTop + control.top - bounds.top)
    else if (control.bottom > bounds.bottom) scroll.reveal(element.scrollTop + control.bottom - bounds.bottom)
    revealBelowHeader(target)
  } finally { applying = false }
})
</script>

<style scoped>
@media (max-height: 700px) {
  .native-pane-panel { padding-block: 6px; }
  .native-pane-header {
    position: sticky;
    top: 0;
    z-index: 1;
    background: #202022;
    margin-bottom: 4px;
    padding-bottom: 6px;
  }
  .native-pane-resize { margin-bottom: -6px; }
  .native-pane-dock .native-pane-header { position: static; }
}
</style>
