<template>
  <div ref="strip" v-if="nativeUi?.ide || nativeStatus || shownPermissionMode || nativeGoalActive || statusLine || nativeUi?.billing || nativeUi?.status === 'connecting' || nativeUi?.status === 'error' || hasContent" :style="{ minHeight: stripMinimumHeight }"
    class="flex min-h-0 min-w-0 flex-col overflow-hidden px-5 py-3 text-xs text-neutral-400" :class="{ 'shrink-0': !toolsExpanded, 'native-strip--open': toolsExpanded, 'native-strip--tools-and-billing': toolsBesideBilling, 'border-b border-white/[0.06]': toolsExpanded || nativeUi?.status === 'error' }" data-testid="composer-session-strip" @keydown="handleStripKey" @keydown.esc="returnToComposer">
    <div class="native-strip-header flex shrink-0 min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
      <button v-if="statusLine" type="button" class="inline-flex min-w-0 flex-1 items-center gap-2 rounded-md py-0.5 text-[11px] text-neutral-400 transition-colors hover:bg-white/[0.04] hover:text-neutral-300 focus-visible:outline focus-visible:outline-blue-400"
        :title="cwd || statusLine" @click="emit('click')"><FolderOpen v-if="cwd" :size="12" class="shrink-0" aria-hidden="true" /><span class="min-w-0" :class="'truncate'">{{ displayPath }}</span></button>
      <span v-if="shownPermissionMode" role="status" aria-label="Claude permission mode"
        :title="nativePermissionMode ? 'Current Claude Code permission mode' : 'Last confirmed Claude Code permission mode'"
        class="inline-flex shrink-0 items-center rounded border border-white/[0.08] px-1.5 py-0.5 text-[11px] text-neutral-300">{{ nativePermissionMode ? 'Permissions' : 'Last confirmed permissions' }}: {{ permissionLabels[shownPermissionMode] }}</span>
      <span v-if="nativeGoalActive" role="status" aria-label="Claude goal active" class="inline-flex shrink-0 items-center rounded border border-white/[0.08] px-1.5 py-0.5 text-[11px] text-neutral-300">Goal active</span>
      <span v-for="context in ideContext ? [ideContext] : []" :key="context.revision" role="status" aria-label="Claude IDE context" class="inline-flex min-w-0 max-w-[55%] items-center gap-1 text-[11px]" :title="context.text"><span class="truncate">{{ context.text }}</span><button type="button" aria-label="Dismiss IDE context" class="shrink-0 rounded px-1 py-0.5 hover:bg-white/5 focus-visible:outline focus-visible:outline-blue-400" @click="emit('press', context.actionId)">×</button></span>
      <button v-if="hasContent" ref="toolsToggle" type="button" aria-label="Session tools" :aria-expanded="toolsOpen" class="native-strip-toggle ml-auto inline-flex shrink-0 items-center gap-2 rounded-md px-2 py-1 text-[11px] font-medium text-neutral-300 hover:bg-white/[0.06] hover:text-white focus-visible:outline focus-visible:outline-blue-400" @click="toolsOpen = !toolsOpen">
        <span>Session tools</span> <ChevronDown :size="12" aria-hidden="true" class="transition-transform" :class="{ 'rotate-180': toolsOpen }" />
      </button>
    </div>
    <p v-if="nativeUi?.billing" role="status" aria-label="Claude billing status" data-testid="claude-billing-status" class="native-strip-billing mt-1 min-w-0 break-words text-[11px] leading-4" :class="nativeUi.billing?.info.isUsingOverage || nativeUi.billing?.info.status === 'rejected' ? 'text-amber-300' : 'text-neutral-400'" :title="nativeUi.billing ? 'Observed ' + new Date(nativeUi.billing.observedAt).toISOString() : undefined">{{ claudeBillingText(nativeUi.billing) }}</p>
    <div v-if="nativeStatus" ref="statusOutput" role="status" aria-label="Claude session status" tabindex="0" data-testid="composer-native-status" class="native-strip-output mt-1 max-h-12 shrink-0 min-h-0 min-w-0 overflow-y-auto overscroll-contain rounded focus-visible:outline focus-visible:outline-blue-400 text-[11px] leading-4 text-neutral-400"><NativeStatusText terminal-links :text="nativeStatus" /></div>
    <div v-if="nativeUi?.status === 'live' && hasContent" v-show="toolsOpen" ref="nativeSite" :style="nativeSitePaint" @focusin="reportFocusIn" @focusout="reportFocusOut" @compositionstart="composing = true" @compositionend="composing = false" @keydown="handleSiteKey" class="native-extension-surface rounded-lg bg-transparent px-0 py-3 max-h-80 flex-1 min-h-0 min-w-0 overflow-y-auto text-[13px] leading-5 outline-none" tabindex="0" @focus="focusNativeUi" @pointerover="hover.point" @pointermove="hover.point" @pointerleave="hover.leave" :class="{ 'mt-2 pb-2': statusLine }">
      <div data-native-scroll-content><NativeUiNode :node="nativeUi.tree" @press="(actionId, href) => emit('press', actionId, href)" @field="emit('field', $event)" /></div>
    </div>
    <p v-else-if="nativeUi?.status === 'error'" class="text-neutral-500" :title="nativeUi.message" role="status">Claude controls unavailable <button v-if="reconnect" type="button" class="ml-2 rounded px-1 py-0.5 text-neutral-300 underline underline-offset-2 hover:text-white focus-visible:outline focus-visible:outline-blue-400" @click="reconnect()">Reconnect controls</button></p>
    <span v-if="hasContent" ref="cellMeasure" aria-hidden="true" class="pointer-events-none invisible fixed -left-[9999px] whitespace-pre font-mono text-[13px]">0000000000</span>
  </div>
</template>

<script setup lang="ts">
import type { PermissionMode } from '#features/code/be/services/claude-code/types.ts'
import { claudeBillingText } from '#features/code/common/native-billing.ts'
import { computed, nextTick, provide, onBeforeUnmount, ref, watch } from 'vue'
import { FolderOpen, ChevronDown } from 'lucide-vue-next'
import type { ClaudeUiMountState, ClaudeUiNode, ClaudeUiFieldEvent } from '#generated/types.ts'
import type { ClaudeUiFocusEvent, ClaudeUiFocusReply } from '#features/code/be/services/claude-code/ui-presentation.ts'
import { useClaudeSiteScroll } from './native-site-scroll.ts'
import { claudeUiColor } from './native-ui-paint.ts'
import { nativeSelectTrigger, useNativeSelectFocus } from './native-select-focus.ts'
import NativeUiNode from './NativeUiNode.vue'
import { claudeNativeSiteVisible } from './native-client-input.ts'
import NativeStatusText from '#extensions/blocks/display/NativeStatusText.vue'
import { pressClaudeUiHotkey } from './native-ui-hotkeys.ts'
import { useClaudeHoverSurface, claudeHoverSurface } from './native-ui-hover.ts'
const hover = useClaudeHoverSurface()
provide(claudeHoverSurface, hover)
onBeforeUnmount(() => hover.dispose())
const props = defineProps<{ statusLine?: string; nativeStatus?: string; nativePermissionMode?: PermissionMode; lastClaudePermissionMode?: PermissionMode; nativeGoalActive?: boolean; cwd?: string; nativeUi?: ClaudeUiMountState; compactOpenHeader?: boolean; attachmentScope?: string; nativeFocus?: ClaudeUiFocusReply; reconnect?: () => void }>()
watch(() => props.nativeUi, () => hover.invalidate(), { flush: 'post' })
const shownPermissionMode = computed(() => props.nativePermissionMode ?? props.lastClaudePermissionMode)
const permissionLabels: Record<PermissionMode, string> = { default: 'Default', acceptEdits: 'Accept edits', plan: 'Plan', bypassPermissions: 'Bypass', dontAsk: "Don’t ask", auto: 'Auto' }
const ideContext = computed(() => props.nativeUi?.ide ? {...props.nativeUi.ide} : undefined)
const toolsOpen = ref(false)
watch(() => props.attachmentScope, () => { toolsOpen.value = false })
const toolsToggle = ref<HTMLButtonElement | null>(null)
provide(claudeNativeSiteVisible, computed(() => toolsOpen.value))
const isWorkspacePath = computed(() => !!props.statusLine && (props.statusLine === props.cwd || props.statusLine.startsWith('/') || /^[a-z]:[\\/]/i.test(props.statusLine)))
const displayPath = computed(() => {
  if (!isWorkspacePath.value) return props.statusLine
  const segments = props.statusLine!.split(/[\\/]/).filter(Boolean)
  return segments.length > 2 ? segments.at(-1) : props.statusLine
})
const emit = defineEmits<{ 'tools-expanded': [expanded: boolean]; click: []; 'return-focus': []; press: [actionId: string, href?: string]; field: [event: ClaudeUiFieldEvent]; 'focus-report': [event: ClaudeUiFocusEvent]; scroll: [event: import('#generated/types.ts').ClaudeUiScrollEvent] }>()
const statusOutput = ref<HTMLElement | null>(null)
watch(() => props.nativeStatus, text => {
  const output = statusOutput.value, focused = document.activeElement
  if (!output?.contains(focused) || !document.hasFocus()) return
  if (!text) {
    emit('return-focus')
    return
  }
  if (!(focused instanceof HTMLAnchorElement)) return
  const scope = props.attachmentScope
  // The latest result may replace a focused link while the caption itself stays visible.
  void nextTick(() => {
    if (!focused.isConnected && statusOutput.value === output && props.attachmentScope === scope
      && document.hasFocus() && document.activeElement === document.body) output.focus({ preventScroll: true })
  })
})
const strip = ref<HTMLElement | null>(null), minimumHeight = ref<number>(), naturalMinimumHeight = ref<number>()
const stripMinimumHeight = computed(() => {
  const natural = toolsExpanded.value && naturalMinimumHeight.value ? `min(${naturalMinimumHeight.value}px, calc(var(--composer-available-height) * 0.5))` : undefined
  return minimumHeight.value === undefined ? natural : natural ? `max(${minimumHeight.value}px, ${natural})` : minimumHeight.value + 'px'
})
const nativeSite = ref<HTMLElement | null>(null)
const nativeSitePaint = computed(() => {
  const palette = props.nativeUi?.promptPalette
  const color = claudeUiColor(palette?.text)
  const backgroundColor = claudeUiColor(palette?.inverseText)
  // The drawing already uses the Claude foreground. Supply its matching surface
  // so an independently themed app shell cannot make native controls unreadable.
  if (color && backgroundColor) return { color, backgroundColor }
}), cellMeasure = ref<HTMLElement | null>(null)
const scroll = useClaudeSiteScroll({ element: nativeSite, cellWidth: () => (cellMeasure.value?.getBoundingClientRect().width ?? 0) / 10, state: () => props.nativeUi?.scroll, emit: event => emit('scroll', event) })
let focusedFieldLayout: { field: HTMLElement; top: number } | undefined
// A sibling redraw can move a focused field without changing the site height.
function revealFocusedField(onlyIfMoved = false) {
  const site = nativeSite.value, active = document.activeElement
  if (!site || !(active instanceof HTMLElement) || !site.contains(active) || !active.matches('input, textarea, select, [role="textbox"]') || active.closest('[data-native-client]')) {
    focusedFieldLayout = undefined
    minimumHeight.value = undefined
    return
  }
  const field = active.closest<HTMLElement>('[data-native-scroll-id]')
  if (!field) return
  const bounds = site.getBoundingClientRect(), control = field.getBoundingClientRect()
  const top = control.top - bounds.top + site.scrollTop
  const moved = focusedFieldLayout?.field !== field || Math.abs(focusedFieldLayout.top - top) > 0.5
  focusedFieldLayout = { field, top }
  // Compare the field's content position, so scrolling by itself never triggers a reveal.
  if (onlyIfMoved && (!moved || !document.hasFocus())) return
  if (strip.value && site.clientHeight && active.matches('textarea, select')) {
    const paint = getComputedStyle(active), sitePaint = getComputedStyle(site)
    const number = (value: string) => parseFloat(value) || 0
    const oneRow = active.tagName === 'SELECT' ? active.getBoundingClientRect().height : (number(paint.lineHeight) || 20) + number(paint.paddingTop) + number(paint.paddingBottom) + number(paint.borderTopWidth) + number(paint.borderBottomWidth)
    const fieldChrome = Math.max(0, control.height - active.getBoundingClientRect().height)
    const stripChrome = Math.max(0, strip.value.getBoundingClientRect().height - bounds.height)
    minimumHeight.value = Math.ceil(stripChrome + number(sitePaint.paddingTop) + number(sitePaint.paddingBottom) + fieldChrome + oneRow)
  }
  if (control.top < bounds.top || control.height > bounds.height) scroll.reveal(site.scrollTop + control.top - bounds.top)
  else if (control.bottom > bounds.bottom) scroll.reveal(site.scrollTop + control.bottom - bounds.bottom)
}
watch(nativeSite, (site, _previous, cleanup) => {
  if (!site) return
  const measure = (onlyIfMoved: boolean) => {
    const content = site.querySelector<HTMLElement>('[data-native-scroll-content]'), owner = strip.value
    if (content && owner) {
      const paint = getComputedStyle(site)
      const padding = (parseFloat(paint.paddingTop) || 0) + (parseFloat(paint.paddingBottom) || 0)
      naturalMinimumHeight.value = Math.ceil(owner.getBoundingClientRect().height - site.getBoundingClientRect().height + padding + content.scrollHeight)
    }
    revealFocusedField(onlyIfMoved)
  }
  let resized = false, frame: number | undefined
  const schedule = (afterResize: boolean) => {
    resized ||= afterResize
    if (frame !== undefined) return
    frame = requestAnimationFrame(() => {
      frame = undefined
      const onlyIfMoved = !resized
      resized = false
      measure(onlyIfMoved)
    })
  }
  const observer = new ResizeObserver(() => schedule(true))
  observer.observe(site)
  // Feedback and row fitting can resize a focused field while its site stays unchanged.
  const content = site.querySelector<HTMLElement>('[data-native-scroll-content]')
  const mutations = new MutationObserver(() => schedule(false))
  if (content) {
    observer.observe(content)
    mutations.observe(content, { childList: true, subtree: true })
  }
  schedule(true)
  cleanup(() => {
    observer.disconnect()
    mutations.disconnect()
    if (frame !== undefined) cancelAnimationFrame(frame)
    focusedFieldLayout = undefined
    naturalMinimumHeight.value = undefined
  })
}, { flush: 'post' })
let focusRevision = 0
let applyingFocus = false
let autoEntering = false
let held = false
const composing = ref(false)
const selectFocus = useNativeSelectFocus(nativeSite, releaseNativeFocus, reportFocus)
function reportFocusIn(event: FocusEvent) {
  const site = nativeSite.value
  if (applyingFocus || !site || event.target !== document.activeElement) return
  revealFocusedField()
  if (selectFocus.returnsToTrigger(event.target) && held) return
  reportFocus(event.target)
}
function reportFocus(target: EventTarget | null) {
  held = true
  const element = target instanceof HTMLElement && !target.closest('[data-native-client]') ? target.closest<HTMLElement>('[data-native-focus-id]') : null
  emit('focus-report', { revision: ++focusRevision, isHeld: true, focusId: element?.dataset.nativeFocusId ?? (target === nativeSite.value ? null : undefined), by: autoEntering ? 'auto' : 'person' })
}
function reportFocusOut(event: FocusEvent) {
  if (nativeSite.value?.contains(event.relatedTarget as Node | null) || selectFocus.entersPopup(event.relatedTarget)) return
  releaseNativeFocus()
}
function releaseNativeFocus() {
  selectFocus.reset()
  minimumHeight.value = undefined
  if (!held) return
  held = false
  emit('focus-report', { revision: ++focusRevision, isHeld: false, by: 'person' })
}
watch(() => props.nativeFocus, reply => {
  const site = nativeSite.value
  if (!reply || reply.paneId || reply.revision !== focusRevision || composing.value || !held || !site || !site.contains(document.activeElement) || !document.hasFocus()) return
  const target = reply.focusId === null ? site : [...site.querySelectorAll<HTMLElement>('[data-native-focus-id]')].find(element => element.dataset.nativeFocusId === reply.focusId)
  if (!target || (target instanceof HTMLButtonElement && target.disabled)) return
  for (let element: HTMLElement | null = target; element; element = element.parentElement) {
    const style = getComputedStyle(element)
    if (element.hidden || element.hasAttribute('inert') || style.display === 'none' || style.visibility === 'hidden') return
    if (element === site) break
  }
  applyingFocus = true
  try {
    target.focus({ preventScroll: true })
    // Include a field's label and hint when revealing its native keyed element.
    const keyed = target.closest<HTMLElement>('[data-native-scroll-id]')
    const revealTarget = keyed?.dataset.nativeScrollId === reply.focusId ? keyed : target
    // Reveal the control in its own site without scrolling the surrounding conversation.
    if (target !== site) {
      const bounds = site.getBoundingClientRect(), control = revealTarget.getBoundingClientRect()
      if (control.top < bounds.top || control.height > bounds.height) scroll.reveal(site.scrollTop + control.top - bounds.top)
      else if (control.bottom > bounds.bottom) scroll.reveal(site.scrollTop + control.bottom - bounds.bottom)
      // Redirected focus must also be visible through the composer's nested scroll containers.
      // Stop at the input card so a native focus reply cannot move the surrounding conversation.
      for (let parent = site.parentElement; parent; parent = parent.parentElement) {
        const bounds = parent.getBoundingClientRect(), control = revealTarget.getBoundingClientRect()
        const toolbar = parent.hasAttribute('data-onboarding-id') ? parent.querySelector<HTMLElement>('[data-composer-toolbar]') : null
        const top = bounds.top + parent.clientTop, bottom = top + parent.clientHeight - (toolbar?.getBoundingClientRect().height ?? 0)
        if (control.top < top) parent.scrollTop += control.top - top
        else if (control.bottom > bottom) parent.scrollTop += control.bottom - bottom
        if (parent.hasAttribute('data-onboarding-id')) break
      }
    }
  } finally { applyingFocus = false }
})
function handleStripKey(event: KeyboardEvent) {
  // Tab belongs to the native site's DOM focus order, not the composer's phase shortcut.
  if (event.key === 'Tab' && !event.ctrlKey && !event.metaKey && !event.altKey) event.stopPropagation()
}
function handleSiteKey(event: KeyboardEvent) { pressClaudeUiHotkey(event, nativeSite.value) }
function returnToComposer(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing) return
  event.preventDefault(); event.stopPropagation(); emit('return-focus')
}
defineExpose({
  naturalMinimumHeight,
  pressComposerHotkey: (event: KeyboardEvent) => toolsOpen.value && pressClaudeUiHotkey(event, nativeSite.value, true),
})
function focusNativeUi(event: FocusEvent) {
  if (applyingFocus) return
  // Native autofocus chooses the first field when the person enters this site, never on redraw.
  const site = event.currentTarget as HTMLElement
  autoEntering = true
  try { site.querySelector<HTMLElement>('[data-native-autofocus="true"]')?.focus() } finally { autoEntering = false }
}
function visible(node: ClaudeUiNode): boolean {
  if (node.kind === 'client') return true
  if (node.kind === 'box' || node.kind === 'link') return node.children.some(visible)
  if (node.kind === 'text') return !!node.text.trim() || !!node.children?.some(visible)
  return node.kind !== 'unsupported' || node.component !== 'engine'
}
const hasContent = computed(() => props.nativeUi?.status === 'live' && visible(props.nativeUi.tree))
const toolsExpanded = computed(() => toolsOpen.value && hasContent.value)
const toolsBesideBilling = computed(() => hasContent.value && (!toolsExpanded.value || props.compactOpenHeader) && !!props.nativeUi?.billing
  && !props.statusLine && !shownPermissionMode.value && !props.nativeGoalActive && !ideContext.value)
watch(toolsExpanded, value => emit('tools-expanded', value), { immediate: true })
watch([hasContent, toolsExpanded], ([available, expanded]) => {
  if (expanded) return
  // Read the old DOM before Vue removes the active control or hides the site.
  const active = document.activeElement
  const wasInSite = nativeSite.value?.contains(active) || !!nativeSelectTrigger(nativeSite.value, active)
  const toggleIsLeaving = !available && active === toolsToggle.value
  composing.value = false
  releaseNativeFocus()
  if (!document.hasFocus()) return
  if (toggleIsLeaving || (wasInSite && !available)) emit('return-focus')
  else if (wasInSite) toolsToggle.value?.focus({ preventScroll: true })
})
</script>

<style scoped>
.native-extension-surface { scrollbar-width: thin; scrollbar-color: #ffffff20 transparent; }
.native-strip--tools-and-billing {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  column-gap: .5rem;
}
.native-strip--tools-and-billing .native-strip-header { display: contents; }
.native-strip--tools-and-billing .native-strip-toggle { grid-area: 1 / 2; }
.native-strip--tools-and-billing .native-strip-billing { grid-area: 1 / 1; margin-top: 0; }
.native-strip--tools-and-billing .native-strip-output { grid-column: 1 / -1; margin-top: .125rem; }
.native-strip--tools-and-billing.native-strip--open { grid-template-rows: auto auto minmax(0, 1fr); }
.native-strip--tools-and-billing.native-strip--open .native-strip-output { grid-row: 2; }
.native-strip--tools-and-billing .native-extension-surface { grid-area: 3 / 1 / 4 / -1; align-self: stretch; }

@media (max-height: 700px) {
  .native-strip--open { min-height: 128px; }
}
@media (prefers-reduced-motion: reduce) { .transition-transform { transition: none; } }
</style>
