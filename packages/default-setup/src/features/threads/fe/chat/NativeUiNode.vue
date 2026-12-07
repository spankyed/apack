<template>
  <div v-if="node.kind === 'box'" :ref="hoverElement" class="min-w-0 native-box" :data-native-scroll-id="node.scrollId" :style="boxStyle" :data-native-border-dim="boxPaint?.borderDimColor === true ? 'true' : undefined" :data-native-plugin="node.plugin">
    <NativeUiNode v-for="{ child, index, key } in boxChildren" :key="key" :node="child" :scope-enabled="childScopeEnabled(index)" @composition-change="setChildComposition(child, key, $event)" @press="(actionId, href) => emit('press', actionId, href)" @field="emit('field', $event)" ><template #engine><slot name="engine" /></template></NativeUiNode>
  </div>
  <NativeUiClient v-else-if="node.kind === 'client'" :key="node.id" :node="node" @composition-change="emit('composition-change', $event)"><NativeUiNode v-for="(child,index) in node.children" :key="childKey(child, index)" :node="child" @press="(id,href)=>emit('press',id,href)" @field="emit('field',$event)" /></NativeUiClient>
  <NativeUiBrokerImage v-else-if="node.kind === 'broker-image'" :node="node" />
  <NativeUiImage v-else-if="node.kind === 'image'" :node="node" />
  <NativeUiRaster v-else-if="node.kind === 'raster'" :node="node" />
  <NativeUiSvg v-else-if="node.kind === 'svg'" :node="node" />
  <NativeUiDocument v-else-if="node.kind === 'markdown' || node.kind === 'code'" :node="node" @press="(actionId, href) => emit('press', actionId, href)" />
  <NativeUiField v-else-if="node.kind === 'input' || node.kind === 'select'" :key="node.actionId" :node="node" @composition-change="emit('composition-change', $event)" @field="emit('field', $event)" />
  <span v-else-if="node.kind === 'text'" :ref="hoverElement" class="native-inline-text" :class="textClasses" :style="[textPaint, textLayout.layout.value]" :data-native-text-wrap="inlineParent ? undefined : node.style?.wrap" :dir="node.style?.dir ?? (inlineParent ? undefined : 'auto')" :data-native-plugin="node.plugin"><span v-if="displayedText.text" class="native-text-run" :class="{ 'native-text-run--dim': runStyle.dimColor }" :style="textRunPaint">{{ displayedText.text }}</span><NativeUiNode v-for="(child, index) in displayedText.children" :key="index" :node="child" :scope-enabled="childScopeEnabled(index)" @press="(actionId, href) => emit('press', actionId, href)" @field="emit('field', $event)" ><template #engine><slot name="engine" /></template></NativeUiNode></span>
  <component :is="node.href ? 'a' : 'span'" v-else-if="node.kind === 'link'" :href="node.href" :data-native-plugin="node.plugin" :style="{ color: claudeUiColor(node.color) }" :class="node.href ? 'underline focus-visible:outline focus-visible:outline-current' : undefined" @click.prevent="node.href && openLink(node.href)" @auxclick.middle.prevent="node.href && openLink(node.href)">
    <NativeUiNode v-for="(child, index) in node.children" :key="index" :node="child" :scope-enabled="childScopeEnabled(index)" @press="(actionId, href) => emit('press', actionId, href)" @field="emit('field', $event)" ><template #engine><slot name="engine" /></template></NativeUiNode>
  </component>
  <button v-else-if="node.kind === 'button'" :aria-expanded="node.expanded" :ref="hoverElement" :style="buttonPaint" type="button" :disabled="!node.actionId && !node.renderId" :aria-disabled="!node.actionId && node.renderId ? true : undefined" :data-native-plugin="node.plugin"
    :aria-label="node.label" :aria-keyshortcuts="node.hotkey" :data-native-focus-id="node.focusId" :data-native-scroll-id="node.focusId" :data-native-hotkey="node.actionId ? node.hotkey : undefined" :data-native-autofocus="node.autoFocus === true && !!node.actionId ? 'true' : undefined"
    :data-native-role="node.role"
    class="inline-flex min-h-8 max-w-full self-start items-center justify-center gap-1.5 whitespace-normal break-words rounded-md border px-2.5 py-1.5 text-left text-xs font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400 disabled:opacity-40"
    :class="[node.variant === 'primary' ? 'border-blue-400/20 bg-blue-400/[0.12] text-blue-200 hover:border-blue-400/30 hover:bg-blue-400/20' : 'border-transparent bg-transparent text-neutral-400 hover:border-white/[0.06] hover:bg-white/[0.05] hover:text-neutral-100',
      buttonTextStyle.dimColor && 'opacity-60 hover:opacity-100 focus:opacity-100', node.role === 'dismiss' && 'ml-auto']"
    @click="node.actionId && emit('press', node.actionId)">
    <span v-if="node.role === 'dismiss'" aria-hidden="true">×</span>
    <template v-else-if="node.children?.length"><NativeUiNode v-for="(child, index) in node.children" :key="index" :node="child" :scope-enabled="childScopeEnabled(index)" @press="(actionId, href) => emit('press', actionId, href)" @field="emit('field', $event)" ><template #engine><slot name="engine" /></template></NativeUiNode></template>
    <template v-else>{{ node.label }}</template>
    <kbd v-if="node.hotkey" :style="{ color: claudeUiColor(node.hotkeyColor) }" aria-hidden="true" class="ml-1 inline-flex h-4 min-w-4 items-center justify-center rounded border border-current/15 px-1 font-mono text-[10px] leading-none opacity-60">{{ node.hotkey.toUpperCase() }}</kbd>
  </button>
  <slot v-else-if="node.component === 'engine'" name="engine" />
  <span v-else class="text-neutral-500" :data-native-plugin="node.plugin">Unsupported Claude component: {{ node.component }}</span>
</template>

<script setup lang="ts">
import { computed, inject, provide, ref, shallowRef, onBeforeUnmount, onBeforeUpdate, onUpdated, type ComponentPublicInstance, type CSSProperties } from 'vue'
import { openLink } from '@apackdev/sdk/fe'
import NativeUiClient from './NativeUiClient.vue'
import NativeUiSvg from './NativeUiSvg.vue'
import NativeUiRaster from './NativeUiRaster.vue'
import NativeUiImage from './NativeUiImage.vue'
import NativeUiBrokerImage from './NativeUiBrokerImage.vue'
import { claudeUiBoxPaint, claudeUiColor, claudeUiTextPaint, claudeTextPaint, claudeTextRunStyle, type ClaudeTextRunStyle, type ClaudeTextPaint } from './native-ui-paint.ts'
import { claudeHoverSurface, claudeHoverBox } from './native-ui-hover.ts'
import NativeUiDocument from './NativeUiDocument.vue'
import NativeUiField from './NativeUiField.vue'
import { claudeInlineTextParent, useClaudeTextLayout } from './use-native-text-layout.ts'
import type { ClaudeUiTextStyle } from '#features/code/be/services/claude-code/ui-presentation.ts'
import type { ClaudeUiNode, ClaudeUiFieldEvent } from '#generated/types.ts'
const props = withDefaults(defineProps<{ node: ClaudeUiNode; scopeEnabled?: boolean }>(), { scopeEnabled: true })
const surface = inject(claudeHoverSurface, undefined)
const parentBox = inject(claudeHoverBox, computed(() => false))
const inheritedPaint = inject(claudeTextPaint, computed<ClaudeTextPaint>(() => ({})))
const inheritedRunStyle = inject(claudeTextRunStyle, computed<ClaudeTextRunStyle>(() => ({})))
const inlineParent = inject(claudeInlineTextParent, computed(() => false))
provide(claudeInlineTextParent, computed(() => inlineParent.value || props.node.kind === 'text'))
const underPointer = ref(false)
const hover = computed(() => 'hover' in props.node ? props.node.hover : undefined)
const group = computed(() => hover.value?.group)
const keyedBox = computed(() => props.node.kind === 'box' && props.node.boxKey !== undefined)
const boxHovered = computed(() => keyedBox.value ? props.node.kind === 'box' && typeof props.node.boxKey === 'string' && props.scopeEnabled !== false && underPointer.value : parentBox.value)
provide(claudeHoverBox, boxHovered)
const hot = computed(() => group.value !== undefined ? surface?.groups.value.has(group.value) === true : boxHovered.value)
const overrides = computed(() => hot.value ? hover.value : undefined)
let unregister: (() => void) | undefined
let registeredElement: Element | undefined
function hoverElement(value: Element | ComponentPublicInstance | null) {
  textLayout.element.value = props.node.kind === 'text' && value instanceof HTMLElement ? value : undefined
  if (value === registeredElement) return
  unregister?.(); unregister = undefined; registeredElement = value instanceof HTMLElement ? value : undefined
  if (registeredElement instanceof HTMLElement && surface) unregister = surface.register({ element: registeredElement, underPointer, group })
}
onBeforeUnmount(() => unregister?.())
function childKey(child: ClaudeUiNode, index: number) {
  if (child.kind === 'client') return `client:${child.id}`
  if (child.kind === 'button') return child.renderId ?? child.actionId ?? index
  if (child.kind === 'input' || child.kind === 'select') return child.actionId ?? index
  return index
}
function boxIdentity(child: ClaudeUiNode) {
  if (child.kind === 'box' && typeof child.boxKey === 'string') return 'box:' + JSON.stringify([child.plugin, child.boxKey])
}
function compositionKey(child: ClaudeUiNode, key: string | number) {
  if (child.kind === 'box' && typeof key === 'string') return key
  if (child.kind === 'client') return `client:${child.id}`
  if (child.kind === 'input') return child.actionId
}
const composition = shallowRef<{ key: string; order: (string | number)[] }>()
const boxChildren = computed(() => {
  if (props.node.kind !== 'box') return []
  const identities = props.node.children.map(boxIdentity)
  const counts = new Map<string, number>()
  for (const key of identities) {
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const children = props.node.children.map((child, index) => {
    const identity = identities[index]
    const key = identity && counts.get(identity) === 1 ? identity : childKey(child, index)
    return { child, index, key }
  })
  const held = composition.value
  if (!held || !children.some(({ child, key }) => compositionKey(child, key) === held.key && (child.kind !== 'client' || child.keys))) return children
  // Reordering a focused textarea or one of its ancestors can discard Chromium's IME range.
  // Keep surviving siblings in order until composition ends, using the latest nodes and callbacks.
  const remaining = new Map(children.map(entry => [entry.key, entry]))
  const retained = held.order.flatMap(key => {
    const entry = remaining.get(key)
    if (!entry) return []
    remaining.delete(key)
    return [entry]
  })
  return [...retained, ...remaining.values()]
})
function setChildComposition(child: ClaudeUiNode, childRenderKey: string | number, active: boolean) {
  const key = compositionKey(child, childRenderKey)
  if (key === undefined) return
  if (active) {
    composition.value = { key, order: boxChildren.value.map(entry => entry.key) }
    emit('composition-change', true)
  } else if (composition.value?.key === key) {
    composition.value = undefined
    emit('composition-change', false)
  }
}
onBeforeUnmount(() => {
  if (composition.value) emit('composition-change', false)
})
let movingFocus: HTMLButtonElement | HTMLTextAreaElement | undefined
let clientAncestor: { element: Element; previous: Element | null; next: Element | null } | undefined
let restoreFocusFrame: number | undefined
onBeforeUnmount(() => {
  if (restoreFocusFrame !== undefined) cancelAnimationFrame(restoreFocusFrame)
})
onBeforeUpdate(() => {
  const active = document.activeElement, root = registeredElement
  movingFocus = undefined
  clientAncestor = undefined
  if (props.node.kind !== 'box' || !root || !active || !root.contains(active)) return
  if (active instanceof HTMLButtonElement || active instanceof HTMLTextAreaElement && active.closest('.native-field')) movingFocus = active
  if (!(active instanceof HTMLTextAreaElement) || !active.matches('[data-native-client-text-input]')) return
  movingFocus = active
  let element: Element = active
  while (element.parentElement && element.parentElement !== root) element = element.parentElement
  if (element.parentElement === root) clientAncestor = { element, previous: element.previousElementSibling, next: element.nextElementSibling }
})
onUpdated(() => {
  const target = movingFocus, ancestor = clientAncestor, root = registeredElement
  movingFocus = undefined
  clientAncestor = undefined
  if (target && root) {
    const restore = () => {
      // A replacement drawing or a different focused control owns its own focus.
      if (registeredElement === root && target.isConnected && !target.disabled && root.contains(target)
          && document.activeElement === document.body && document.hasFocus()) target.focus({ preventScroll: true })
    }
    restore()
    // Chromium may deliver the blur after Vue has applied the keyed ancestor move.
    if (ancestor?.element.parentElement === root
        && (ancestor.element.previousElementSibling !== ancestor.previous || ancestor.element.nextElementSibling !== ancestor.next)) {
      if (restoreFocusFrame !== undefined) cancelAnimationFrame(restoreFocusFrame)
      restoreFocusFrame = requestAnimationFrame(() => { restoreFocusFrame = undefined; restore() })
    }
  }
  surface?.refresh()
})
function childScopeEnabled(index: number): boolean {
  const node = props.node
  if (!('children' in node) || !node.children) return true
  const child = node.children[index]
  return child?.kind !== 'box' || child.boxKey === undefined || node.children.findIndex(sibling => sibling.kind === 'box' && sibling.boxKey === child.boxKey) === index
}
const boxPaint = computed(() => props.node.kind === 'box' ? { ...props.node.paint, ...overrides.value?.paint } : undefined)
const textStyle = computed<ClaudeUiTextStyle>(() => props.node.kind === 'text' ? { ...props.node.style, ...overrides.value?.text } : {})
const buttonTextStyle = computed<ClaudeUiTextStyle>(() => props.node.kind === 'button' ? { color: props.node.color, dimColor: props.node.dimColor, ...overrides.value?.text } : {})
const logicalPaint = computed<ClaudeTextPaint>(() => {
  const base = props.node.kind === 'button' ? {} : inheritedPaint.value
  const style: ClaudeTextPaint = props.node.kind === 'text' ? textStyle.value : props.node.kind === 'button' ? buttonTextStyle.value : {}
  const next = { ...base }
  for (const name of ['color', 'backgroundColor', 'inverse'] as const) if (style[name] !== undefined) Object.assign(next, { [name]: style[name] })
  if (boxPaint.value?.backgroundColor !== undefined) next.backgroundColor = boxPaint.value.backgroundColor
  if (next.inverse === false && base.inverse === true) { next.color ??= 'text'; next.backgroundColor ??= 'inverseText' }
  return next
})
provide(claudeTextPaint, logicalPaint)
// Carry decoration and dimming to each text run so an explicit child reset can clear them.
const runStyle = computed<ClaudeTextRunStyle>(() => {
  const next: ClaudeTextRunStyle = props.node.kind === 'button' ? {} : { ...inheritedRunStyle.value }
  const style = props.node.kind === 'text' ? textStyle.value : {}
  for (const name of ['underline', 'strikethrough', 'dimColor'] as const) if (style[name] !== undefined) next[name] = style[name]
  return next
})
provide(claudeTextRunStyle, runStyle)
const textRunPaint = computed<CSSProperties>(() => ({
  textDecorationLine: [runStyle.value.underline && 'underline', runStyle.value.strikethrough && 'line-through'].filter(Boolean).join(' ') || 'none',
}))
const buttonPaint = computed<CSSProperties>(() => ({ ...claudeUiTextPaint(props.node.kind === 'button' ? logicalPaint.value : {}),
  ...(overrides.value?.text?.bold !== undefined ? { fontWeight: overrides.value.text.bold ? 600 : 400 } : {}),
  ...(overrides.value?.text?.italic !== undefined ? { fontStyle: overrides.value.text.italic ? 'italic' : 'normal' } : {}),
  ...(overrides.value?.text?.underline !== undefined || overrides.value?.text?.strikethrough !== undefined ? { textDecorationLine: [overrides.value.text.underline && 'underline', overrides.value.text.strikethrough && 'line-through'].filter(Boolean).join(' ') || 'none' } : {}) }))
const boxStyle = computed<CSSProperties>(() => {
  if (props.node.kind !== 'box') return {}
  const layout = { ...props.node.layout, ...overrides.value?.layout }
  const result: CSSProperties = { display: 'flex', flexDirection: 'column', position: 'relative' }
  const scale = { xs: 0.25, sm: 0.5, md: 1, lg: 1.5, xl: 2 }
  // Desktop action rows have native xs spacing unless the author chooses a gap.
  if (layout.gap === undefined && ['row', 'row-reverse'].includes(layout.flexDirection ?? '') && props.node.children.length > 1 && props.node.children.every(child => child.kind === 'button')) result.gap = `${scale.xs}rem`
  for (const [name, value] of Object.entries(layout)) {
    const horizontal = /(?:Width|width|Left|left|Right|right|columnGap|X)$/.test(name)
    const unit = horizontal ? 'ch' : 'lh'
    const numeric = typeof value === 'number'
    const spacing = /^(?:gap|columnGap|rowGap|margin|padding)/.test(name)
    const converted = spacing ? numeric ? ['gap', 'margin', 'padding'].includes(name) ? `${value}lh ${value}ch` : `${value}${unit}` : `${scale[value as keyof typeof scale]}rem`
      : ['flexGrow', 'flexShrink'].includes(name) ? value
      : numeric ? `${value}${unit}` : value
    if (name.endsWith('X') || name.endsWith('Y')) {
      const base = name.slice(0, -1)
      Object.assign(result, name.endsWith('X') ? { [`${base}Left`]: converted, [`${base}Right`]: converted } : { [`${base}Top`]: converted, [`${base}Bottom`]: converted })
    } else Object.assign(result, { [name]: converted })
  }
  const paint = claudeUiBoxPaint(boxPaint.value)
  if (overrides.value?.paint?.borderStyle !== undefined) {
    const base = claudeUiBoxPaint(props.node.paint)
    // A hover restyles the existing border and must never move the Box or its siblings.
    for (const name of ['borderWidth', 'borderTopWidth', 'borderBottomWidth', 'borderLeftWidth', 'borderRightWidth'] as const) paint[name] = base[name] ?? base.borderWidth
  }
  return { ...result, ...paint }
})
const textPaint = computed<CSSProperties>(() => ({ ...claudeUiTextPaint(logicalPaint.value),
  // Default direction belongs to each paragraph; plain nested runs share it.
  unicodeBidi: inlineParent.value ? undefined : textStyle.value.dir === undefined ? 'plaintext' : 'isolate',
  ...(textStyle.value.italic !== undefined ? { fontStyle: textStyle.value.italic ? 'italic' : 'normal' } : {}),
  ...(overrides.value?.text?.bold !== undefined ? { fontWeight: overrides.value.text.bold ? 600 : 400 }
    : textStyle.value.bold === false && !textStyle.value.weight ? { fontWeight: 400 } : {}),
}))
const textLayout = useClaudeTextLayout(() => props.node, inlineParent, () => textPaint.value)
const displayedText = computed(() => textLayout.display.value.kind === 'text' ? textLayout.display.value : { text: '', children: [] })
const textClasses = computed(() => {
  if (props.node.kind !== 'text') return []
  const style = textStyle.value
  return [style.size && textSizes[style.size], style.weight ? textWeights[style.weight] : style.bold ? 'font-semibold' : undefined,
    { italic: style.italic, 'font-mono': style.mono, 'tabular-nums': style.tabular }]
})
const emit = defineEmits<{ press: [actionId: string, href?: string]; field: [event: ClaudeUiFieldEvent]; 'composition-change': [active: boolean] }>()
</script>

<script lang="ts">
const textSizes = { caption: 'text-[11px]', footnote: 'text-xs', body: 'text-[13px]', heading: 'text-sm', title: 'text-base' }
const textWeights = { regular: 'font-normal', medium: 'font-medium', semibold: 'font-semibold', bold: 'font-bold' }
</script>

<style scoped>
/* Fade only the ink so the browser's selection can paint at full contrast. */
.native-text-run--dim { color: color-mix(in srgb, currentColor 60%, transparent); }
.native-text-run--dim::selection { color: HighlightText; background-color: Highlight; }
.native-box { border-color: var(--native-border-color, currentColor); }
.native-box[data-native-border-dim="true"] { border-color: color-mix(in srgb, var(--native-border-color, currentColor) 60%, transparent); }
</style>
