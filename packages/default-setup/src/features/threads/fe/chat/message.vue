<template>
  <div
    v-show="!groupedSuppressed"
    :data-chat-message="message.id"
    :data-native-selection-row="selectionRowId"
    :data-message-id="message.id"
    :class="[
      'relative flex pb-3 animate-fade-in w-full',
      isMarker ? 'justify-center' : (isUser || isCollapsedAsideAsUser) ? 'justify-end' : 'justify-start'
    ]"
  >
    <!-- Measure against the transcript width; native expansion can change the drawn bubble's width. -->
    <div v-if="hasNativeUserFrame" ref="originalUserBody" inert aria-hidden="true" class="pointer-events-none invisible absolute left-4 right-4 top-3 leading-relaxed text-[15px]" :class="{ compactImageMeasure: compactImageLayout }">
      <slot />
    </div>
    <!-- Marker message: compact divider with toggle -->
    <div v-if="isMarker" class="flex items-center gap-3 w-full px-4 py-1">
      <div class="flex-1 h-px bg-neutral-700/50"></div>
      <button
        @click="markerExpanded = !markerExpanded; $emit('toggle-compacted', message.id, !markerExpanded)"
        class="flex items-center gap-1.5 text-xs text-neutral-400 hover:text-neutral-200 transition-colors px-2 py-1 rounded hover:bg-neutral-800/50"
        :title="markerExpanded ? 'Collapse compacted messages' : 'Expand compacted messages'"
      >
        <component :is="markerExpanded ? ChevronUp : ChevronDown" :size="14" />
        <span class="italic">{{ message.text }}</span>
      </button>
      <div class="flex-1 h-px bg-neutral-700/50"></div>
    </div>

    <div v-show="!isMarker" class="group max-w-full min-w-0" :class="{ 'w-full': hasNativeToolFrame || nativeCompaction }">
      <p v-if="nativeCompaction === 'boundary'" class="flex items-center gap-3 px-4 py-1 text-xs text-neutral-400 before:h-px before:flex-1 before:bg-white/10 after:h-px after:flex-1 after:bg-white/10">{{ message.text }}</p>
      <details v-else-if="nativeCompaction === 'summary'" class="min-w-0 rounded-lg border border-white/10 px-3 py-2 text-sm">
        <summary class="cursor-pointer rounded text-neutral-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2">Compact summary</summary>
        <p class="mt-2 whitespace-pre-wrap [overflow-wrap:anywhere] text-neutral-300">{{ message.text }}</p>
      </details>

      <!-- Aside: collapsed interactive message (click to expand) -->
      <div v-else-if="message.autoHide && message.asideText && !expanded"
           class="text-xs italic py-1 px-2 cursor-pointer hover:bg-neutral-800/50 rounded transition-colors"
           @click="expanded = true">
        <span class="text-neutral-400">{{ asideOutcome }}</span>
        <span v-if="asideContext" class="text-neutral-600 ml-2">{{ asideContext }}</span>
      </div>

      <div v-else-if="nativeChannel" class="space-y-1 rounded-md border-l-2 border-blue-400/50 py-1 pl-3 pr-2">
        <p class="text-xs font-medium text-neutral-300 [overflow-wrap:anywhere]">Channel · {{ nativeChannel }}</p>
        <p class="text-sm whitespace-pre-wrap text-neutral-200 [overflow-wrap:anywhere]">{{ message.text }}</p>
      </div>

      <div v-else-if="nativeTeammateReports.length" class="space-y-2">
        <div v-for="(report, index) in nativeTeammateReports" :key="index" data-native-teammate-report
          class="space-y-1 rounded-md border-l-2 border-white/20 py-1 pl-3 pr-2">
          <p class="text-xs font-medium text-neutral-300 [overflow-wrap:anywhere]">{{ report.title }}</p>
          <p v-if="report.body" class="whitespace-pre-wrap text-sm text-neutral-200 [overflow-wrap:anywhere]">{{ report.body }}</p>
        </div>
      </div>

      <details v-else-if="nativeGoalVerdict" :data-native-goal-verdict="nativeGoalVerdict.outcome"
        class="min-w-0 rounded-md border border-white/10 px-3 py-2">
        <summary class="cursor-pointer rounded text-xs font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
          :class="nativeGoalVerdict.outcome === 'achieved' ? 'text-emerald-400' : nativeGoalVerdict.outcome === 'failed' ? 'text-amber-300' : 'text-neutral-300'">
          {{ message.text }}<span v-if="nativeGoalMetrics" class="ml-2 font-normal text-neutral-400">{{ nativeGoalMetrics }}</span>
        </summary>
        <p class="mt-2 whitespace-pre-wrap text-sm text-neutral-200 [overflow-wrap:anywhere]">{{ nativeGoalVerdict.condition }}</p>
        <p v-if="nativeGoalVerdict.reason" class="mt-1 whitespace-pre-wrap text-xs text-neutral-400 [overflow-wrap:anywhere]">{{ nativeGoalVerdict.reason }}</p>
      </details>

      <!-- System message: non-interactive aside -->
      <div v-else-if="isSystem" class="text-xs italic py-1 px-2 text-neutral-500">
        {{ message.text }}
      </div>

      <!-- Normal message rendering -->
      <div v-show="!isSystem && (!message.autoHide || !message.asideText || expanded)" class="message-layout relative">
      <!-- Bubble (visual styling + overflow constraint) -->
      <div
        :class="[
          'rounded-xl transition-all duration-200 overflow-hidden relative',
          isUser
            ? 'bg-neutral-800/80 text-neutral-100 border border-neutral-700/50'
            : ' text-neutral-100 border border-neutral-700/60',
          isUser && isCommand && 'command-bubble',
          message.status === 'cancelled' ? 'opacity-50' : 'hover:shadow-md',
          isUser && isTruncated && !userExpanded && 'max-h-[200px] cursor-pointer',
        ]"
        @click="isUser && isTruncated && !userExpanded && (userExpanded = true)"
      >
        <div ref="bubbleContentRef" class="px-4 py-3" :class="{ compactImageMessage: compactImageLayout }">
        <time v-if="bodyTimestamp" :datetime="bodyTimestamp.datetime" data-claude-message-timestamp
          class="mb-1 block break-words text-xs text-neutral-400" :class="{ 'text-right': isUser }">{{ bodyTimestamp.label }}</time>
        <!-- Attachments: files then images, horizontal scroll -->
        <div v-if="message.references?.files?.length || message.references?.images?.length" ref="attachmentStrip"
          class="flex items-end gap-2 mb-2 overflow-x-auto scrollbar-thin" :class="{ compactImageStrip: compactImageLayout }">
          <ImageThumbnail v-for="(img, index) in message.references.images" :key="'i-'+index"
            :src="img.url" :name="img.name" :compact="isClaudeCodeThread" @click="$emit('open-lightbox', img.url)" />
          <FileBlock v-for="(file, index) in message.references.files" :key="'f-'+index"
            :file="file" class="flex-shrink-0" />
        </div>

        <div v-if="message.references?.context?.length" class="mb-2 flex flex-wrap gap-1.5" aria-label="Attached context">
          <span v-for="reference in message.references.context" :key="`${reference.refType}:${reference.refId}`"
            :title="`${reference.refType}: ${reference.label}`"
            class="inline-flex max-w-full items-center gap-1.5 rounded-md border border-neutral-700/50 bg-neutral-900/60 px-2 py-1 text-xs text-neutral-300">
            <span v-if="reference.shortCode" class="shrink-0 font-mono text-neutral-500">{{ reference.shortCode }}</span>
            <span class="truncate">{{ reference.label }}</span>
          </span>
        </div>

        <!-- Tool-activity blocks render ABOVE text so the work log
             appears before the model's commentary, not after it. -->
        <template v-for="entry in aboveTextBlocks" :key="entry.blockIndex">
          <ThinkingBlock v-if="entry.thinking" class="mb-2" v-bind="entry.thinking"
            @view="open => reportBlockView(entry.blockIndex, open)">
            <template v-for="part in thinkingParts(entry.blockIndex, entry.thinking)" :key="part.kind === 'native' ? part.frame.uuid : `host-${part.start}`">
              <NativeTranscriptMessage v-if="part.kind === 'native'" :frame="part.frame"
                @press="(id, href) => emit('native-ui-press', id, href)" @field="emit('native-ui-field', $event)" />
              <pre v-else class="m-0 whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-neutral-400">{{ part.text }}</pre>
            </template>
          </ThinkingBlock>
          <InteractionContainer v-else class="mb-2" :blocks="[entry.block]" :message-id="message.id"
            :is-disabled="!!message.responseTimestamp" :response="message.blockResponse" />
        </template>

        <p v-if="closedInteractionLabel"
          class="mb-1 text-xs text-neutral-400">{{ closedInteractionLabel }}</p>

        <!-- Message content -->
        <div data-chat-message-content class="min-w-0 leading-relaxed text-[15px]">
          <slot v-if="!hasNativeTranscript" />
          <div v-else-if="!hasNativeUserFrame" hidden inert aria-hidden="true"><slot /></div>
          <template v-for="part in hasNativeTranscript ? nativeParts : []" :key="part.kind === 'native' ? part.frame.uuid : `host-${part.start}`">
            <time v-if="part.kind === 'native' && !isUser && assistantTimestamps.has(part.frame.uuid)"
              :datetime="assistantTimestamps.get(part.frame.uuid)?.datetime" data-claude-message-timestamp
              class="mb-1 block break-words text-xs text-neutral-400">{{ assistantTimestamps.get(part.frame.uuid)?.label }}</time>
            <NativeTranscriptMessage v-if="part.kind === 'native'" :frame="presentTranscriptFrame(part.frame)"
              @press="(id, href) => emit('native-ui-press', id, href)" @field="emit('native-ui-field', $event)" />
            <TiptapEditor v-else mode="viewer" variant="chat" :render-math="isClaudeCodeThread && message.sender === 'assistant'" :model-value="part.text" />
          </template>
        </div>

        <!-- Other block types (approval, choice, etc.) render BELOW text -->
        <InteractionContainer
          v-if="otherBlocks.length > 0"
          :blocks="otherBlocks"
          :message-id="message.id"
          :is-disabled="!!message.responseTimestamp"
          :response="message.blockResponse"
        />

        <!-- Typing indicator for AI messages -->
        <div
          v-if="!isUser && isTyping"
          class="flex gap-1.5 mt-2.5"
        >
          <span class="w-1.5 h-1.5 bg-neutral-500 rounded-full animate-pulse"></span>
          <span class="w-1.5 h-1.5 bg-neutral-500 rounded-full animate-pulse" style="animation-delay: 200ms"></span>
          <span class="w-1.5 h-1.5 bg-neutral-500 rounded-full animate-pulse" style="animation-delay: 400ms"></span>
        </div>

        </div>
        <!-- Truncation overlay for long user messages -->
        <div v-if="isUser && isTruncated && !userExpanded"
          class="absolute bottom-0 left-0 right-0 h-20 bg-gradient-to-t from-neutral-800 via-neutral-800/90 to-transparent flex items-end justify-center pb-2 pointer-events-none">
          <button v-if="hasNativeUserFrame" type="button" aria-label="Expand user message" class="pointer-events-auto flex items-center gap-1 rounded px-2 py-1 text-xs text-neutral-300 hover:bg-white/[0.06] focus-visible:outline focus-visible:outline-blue-400" @click.stop="userExpanded = true"><ChevronDown :size="14" /> Expand message</button>
          <span v-else class="text-xs text-neutral-400 flex items-center gap-1"><ChevronDown :size="14" /> Click to view</span>
        </div>
      </div>

      <!-- Message actions -->
      <div
        data-message-actions
        class="message-actions absolute z-10 pointer-events-none opacity-0 transition-opacity duration-200 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100"
        :class="isClaudeCodeThread && isUser ? 'bottom-0 right-0' : '-bottom-3 -right-4'"
      >
        <div class="flex items-center overflow-hidden border rounded-lg shadow-lg bg-neutral-800 border-neutral-700">
          <!-- Timestamp -->
          <span v-if="message.createdAt && !bodyTimestamp && !assistantTimestamps.size" class="text-xs text-neutral-400 px-3 py-1.5 border-r border-neutral-700 whitespace-nowrap">
            {{ formatMessageTime(new Date(message.createdAt)) }}
          </span>

          <!-- Revert — shared across all user message states (hidden on stale cancelled) -->
          <button
            v-if="isUser && (isTail || !message.status)"
            @click="$emit('revert', message.id)"
            @contextmenu.prevent="!message.status && openRevertMenu($event)"
            class="p-1.5 hover:bg-neutral-700 transition-colors text-neutral-300"
            :title="message.status ? 'Revert to input' : 'Revert (right-click for options)'"
          >
            <Undo2 :size="16" />
          </button>

          <!-- Status-specific actions -->
          <template v-if="isUser && message.status === 'queued'">
            <button
              @click="$emit('unqueue', message.id)"
              class="p-1.5 hover:bg-neutral-700 transition-colors text-neutral-300"
              title="Cancel queued message"
            >
              <X :size="16" />
            </button>
          </template>

          <template v-else-if="isUser && message.status === 'cancelled'">
            <button
              @click="copyMessageText"
              class="p-1.5 hover:bg-neutral-700 transition-colors text-neutral-300"
              title="Copy message text"
            >
              <Copy :size="16" />
            </button>
            <button
              v-if="isTail"
              @click="$emit('resend', message.id, userMessageText, message.references)"
              class="p-1.5 hover:bg-neutral-700 transition-colors text-neutral-300"
              title="Resend message"
            >
              <RotateCcw :size="16" />
            </button>
          </template>

          <template v-else>
            <button
              v-if="canFork"
              :disabled="forking"
              @click="forking = true; $emit('fork', message.id)"
              class="p-1.5 hover:bg-neutral-700 transition-colors text-neutral-300 disabled:opacity-30 disabled:pointer-events-none"
              title="Fork conversation"
            >
              <GitFork :size="16" />
            </button>

            <button
              v-if="message.autoHide && expanded"
              @click="expanded = false"
              class="p-1.5 hover:bg-neutral-700 transition-colors text-neutral-300"
              title="Collapse"
            >
              <ChevronsUpDown :size="16" />
            </button>

            <button
              v-if="isUser && isTruncated && userExpanded"
              @click="userExpanded = false"
              class="p-1.5 hover:bg-neutral-700 transition-colors text-neutral-300"
              title="Collapse"
            >
              <ChevronsUpDown :size="16" />
            </button>

            <button
              @click="copyMessageText"
              class="p-1.5 hover:bg-neutral-700 transition-colors text-neutral-300"
              title="Copy message text"
            >
              <Copy :size="16" />
            </button>
          </template>
        </div>
      </div>

      </div>

      <!-- Status indicator (queued / cancelled) -->
      <div v-if="statusIndicator" :class="['flex items-center justify-end gap-1.5 mt-1 px-1 text-xs', statusIndicator.textClass]">
        <span :class="['inline-block w-1.5 h-1.5 rounded-full', statusIndicator.dotClass]" />
        <span>{{ statusIndicator.label }}</span>
      </div>
    </div>

    <!-- Revert context menu (right-click on revert button) -->
    <ContextMenuPopup
      :show="revertMenu.showMenu.value"
      :pos="revertMenu.menuPos.value"
      :items="revertMenuItems"
      @close="revertMenu.showMenu.value = false"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch, provide, h } from 'vue'
import { formatMessageTime } from './message-time.ts'
import type { MessageEntity } from '#generated/types.ts'
import { Undo2, GitFork, Copy, FileCode2, ChevronsUpDown, ChevronDown, ChevronUp, X, RotateCcw } from 'lucide-vue-next'
import NativeToolDrawing from './NativeToolDrawing.vue'
import NativeToolGroups from './NativeToolGroups.vue'
import { claudeToolDrawings } from '#extensions/blocks/display/native-tool-drawings.ts'
import NativeTranscriptMessage from './NativeTranscriptMessage.vue'
import ThinkingBlock from '#extensions/blocks/display/ThinkingBlock.vue'
import type { ThinkingBlockProps } from '#features/threads/be/types.ts'
import { claudeNativeMessageParts, claudeThinkingMessageParts } from './native-message-parts.ts'
import { claudeUserMessageText } from './native-user-message-text.ts'
import type { ClaudeUiTranscriptFrame, ClaudeUiFieldEvent } from '#features/code/be/services/claude-code/ui-presentation.ts'
import InteractionContainer from './interactions/InteractionContainer.vue'
import FileBlock from './FileBlock.vue'
import ImageThumbnail from './ImageThumbnail.vue'
import ContextMenuPopup from '@apackdev/ui/design/ContextMenuPopup'
import { useContextMenu } from '@apackdev/ui/composables/useContextMenu'

type ClaudeTranscriptTimestamp = import('#features/code/be/services/claude-code/ui-controls.ts').ClaudeTranscriptTimestamp

interface ChatMessageProps {
  message: MessageEntity
  nativeFrames?: ClaudeUiTranscriptFrame[]
  nativeTimestamps?: ReadonlyMap<string, ClaudeTranscriptTimestamp>
  nativeViewId?: string
  nativeBlockExpansion?: readonly number[]
  isTyping?: boolean
  isTail?: boolean
  isClaudeCodeThread?: boolean
}

interface ChatMessageEmits {
  (e: 'native-ui-press', actionId: string, href?: string): void
  (e: 'native-ui-field', event: ClaudeUiFieldEvent): void
  (e: 'native-ui-block-release', view: { messageId: string; blockIndex: number }): void
  (e: 'native-ui-block-view', view: { messageId: string; blockIndex: number; open: boolean }): void
  (e: 'native-ui-message-view', view: { messageId: string; isExpanded: boolean }): void
  (e: 'revert', messageId: string): void
  (e: 'revert-with-files', messageId: string): void
  (e: 'fork', messageId: string): void
  (e: 'open-lightbox', imageSrc: string): void
  (e: 'unqueue', messageId: string): void
  (e: 'resend', messageId: string, text: string, references?: any): void
  (e: 'toggle-compacted', markerId: string, compacted: boolean): void
}

const props = withDefaults(defineProps<ChatMessageProps>(), {
  isTyping: false,
  isTail: false,
  isClaudeCodeThread: false,
})

const closedInteractionLabel = computed(() => {
  const { context, responseTimestamp, blockResponse, blocks } = props.message
  if (!responseTimestamp || !blockResponse || typeof blockResponse !== 'object'
    || !('cancelled' in blockResponse) || blockResponse.cancelled !== true) return undefined
  if (context?.claudeNativeQuestion) return 'Question closed'
  if (props.isClaudeCodeThread && blocks?.some(block => block.type === 'approval')
    && blocks.some(block => block.type === 'tool-input')) return 'Approval cancelled'
})

const emit = defineEmits<ChatMessageEmits>()
provide(claudeToolDrawings, {
  groups: (toolUseIds,fallback) => h(NativeToolGroups,{toolUseIds},{default:({ids}:{ids:readonly string[]})=>fallback(ids)}),
  render: (component, toolUseId, fallback) => h(NativeToolDrawing, { component, toolUseId }, fallback),
  frames: computed(() => (props.nativeFrames ?? []).filter(frame => (frame.component === 'ToolResult' || frame.component === 'ToolUse' || frame.component === 'ToolProgress' || frame.component === 'ToolGroup'))),
  press: (id, href) => emit('native-ui-press', id, href),
  field: event => emit('native-ui-field', event),
  expanded: id => { const index = toolBlockIndex(id); return index >= 0 ? blockExpansion.get(index) : undefined },
  release: id => { const index = toolBlockIndex(id); if (index >= 0) emit('native-ui-block-release', { messageId: props.message.id, blockIndex: index }) },
  view: (id, open) => { const index = toolBlockIndex(id); if (index >= 0) reportBlockView(index, open) },
})


const hasNativeToolFrame = computed(() => (props.nativeFrames ?? []).some(frame => ['ToolUse', 'ToolResult', 'ToolProgress', 'ToolGroup'].includes(frame.component)))

const groupedSuppressed = computed(() => {
  if(props.message.text?.trim()||!props.message.blocks?.length||props.message.blocks.some(block=>block.type!=='tool-activity'))return false
  const groups=(props.nativeFrames??[]).filter(frame=>frame.component==='ToolGroup'&&frame.body.status==='live')
  return props.message.blocks.every(block=>block.props.entries?.length&&block.props.entries.every((entry:{id:string})=>groups.some(group=>group.component==='ToolGroup'&&group.tools[0]?.id!==entry.id&&group.tools.some(tool=>tool.id===entry.id))))
})
const userMessageText = computed(() => claudeUserMessageText(props.message))

function presentTranscriptFrame(frame: ClaudeUiTranscriptFrame): ClaudeUiTranscriptFrame {
  if (frame.component === 'UserMessage' && frame.text === props.message.text
    && frame.displayText === frame.text && userMessageText.value !== frame.text) {
    return { ...frame, displayText: userMessageText.value }
  }
  return frame
}

const hasNativeTranscript = computed(() => nativeParts.value.some(part => part.kind === 'native'))
const nativeParts = computed(() => claudeNativeMessageParts(props.message.id, props.message.text || '', props.message.sender === 'assistant' || props.message.sender === 'user' ? props.nativeFrames : []))

// Native visibility ends on unmount; the conversation retains the reader’s disclosure choice.
const blockExpansion = new Map<number, boolean>((props.nativeBlockExpansion ?? []).map(index => [index, true]))
function toolBlockIndex(id: string) { return props.message.blocks?.findIndex(block => block.type === 'tool-activity' && block.props.entries?.some((entry: { id: string }) => entry.id === id)) ?? -1 }
function reportBlockView(blockIndex: number, open: boolean) {
  blockExpansion.set(blockIndex, open)
  emit('native-ui-block-view', { messageId: props.message.id, blockIndex, open })
}
watch(() => props.nativeViewId, () => {
  for (const [blockIndex, open] of blockExpansion) emit('native-ui-block-view', { messageId: props.message.id, blockIndex, open })
}, { flush: 'post' })

const expanded = ref(false)
const forking = ref(false)
const revertMenu = useContextMenu()

const isUser = computed(() => props.message.sender === 'user')
const compactImageLayout = computed(() => isUser.value && props.isClaudeCodeThread
  && props.message.references?.images?.length === 1 && !!userMessageText.value.trim()
  && !props.message.references.files?.length && !props.message.references.context?.length && !props.message.blocks?.length)
const assistantTimestamps = computed(() => {
  const sources = props.message.context?.claudeNativeMessages
  if (!props.isClaudeCodeThread || props.message.sender !== 'assistant' || !Array.isArray(sources)) return new Map<string, ClaudeTranscriptTimestamp>()
  const labels = new Map<string, ClaudeTranscriptTimestamp>()
  for (const row of sources) {
    if (row && typeof row.uuid === 'string') {
      const stamp = props.nativeTimestamps?.get(row.uuid)
      if (stamp) labels.set(row.uuid, stamp)
    }
  }
  return labels
})
const bodyTimestamp = computed(() => {
  if (!props.isClaudeCodeThread || !props.nativeTimestamps?.size) return
  const uuid = props.message.context?.cliUuid
  if (isUser.value && !props.message.status && typeof uuid === 'string') return props.nativeTimestamps.get(uuid)
  if (!hasNativeTranscript.value && assistantTimestamps.value.size === 1) return assistantTimestamps.value.values().next().value
})
const selectionRowId = computed(() => {
  const context = props.message.context
  if (!props.isClaudeCodeThread || !['user', 'assistant'].includes(props.message.sender) || Array.isArray(context?.claudeNativeMessages) && context.claudeNativeMessages.length > 1) return undefined
  return typeof context?.cliUuid === 'string' ? context.cliUuid : undefined
})
const statusIndicator = computed(() => {
  if (!isUser.value || !props.message.status) return null
  if (props.message.status === 'queued') return { label: 'Queued', dotClass: 'bg-amber-500 animate-pulse', textClass: 'text-neutral-400' }
  if (props.message.status === 'cancelled') return { label: 'Cancelled', dotClass: 'bg-neutral-500', textClass: 'text-neutral-500' }
  return null
})
const isMarker = computed(() => props.message.sender === 'marker')
const isSystem = computed(() => props.message.sender === 'system')
const nativeChannel = computed(() => {
  const channel = props.message.context?.claudeNativeChannel as { server?: unknown } | undefined
  if (props.isClaudeCodeThread && isSystem.value && typeof channel?.server === 'string') return channel.server
})
const nativeTeammateReports = computed(() => {
  const reports = props.message.context?.claudeNativeTeammateReports
  if (!props.isClaudeCodeThread || !isSystem.value || !Array.isArray(reports)) return []
  return reports.filter((report): report is { title: string; body: string } =>
    typeof report?.title === 'string' && typeof report?.body === 'string')
})
const nativeGoalVerdict = computed(() => {
  const verdict = props.message.context?.claudeNativeGoalVerdict as {
    outcome?: unknown; condition?: unknown; reason?: string; durationMs?: number; iterations?: number; tokens?: number
  } | undefined
  if (props.isClaudeCodeThread && isSystem.value && typeof verdict?.condition === 'string'
    && (verdict.outcome === 'achieved' || verdict.outcome === 'failed' || verdict.outcome === 'continuing')) return verdict
})
const nativeGoalMetrics = computed(() => {
  const verdict = nativeGoalVerdict.value
  if (!verdict || verdict.outcome === 'continuing') return ''
  const parts: string[] = []
  if (typeof verdict.durationMs === 'number') parts.push(Math.round(verdict.durationMs / 1000) + 's')
  if (typeof verdict.iterations === 'number') parts.push(verdict.iterations + (verdict.iterations === 1 ? ' turn' : ' turns'))
  if (typeof verdict.tokens === 'number') parts.push(verdict.tokens.toLocaleString() + ' tokens')
  return parts.join(' · ')
})
const nativeCompaction = computed(() => {
  const kind = props.message.context?.claudeNativeCompaction
  if (props.isClaudeCodeThread && isSystem.value && (kind === 'boundary' || kind === 'summary')) return kind
})
const isCollapsedAsideAsUser = computed(() =>
  props.message.autoHide && props.message.asideText && !expanded.value && props.message.asUser
)
const markerExpanded = ref(false)
const isCommand = computed(() => props.message.isCommand ?? false)
const canFork = computed(() => {
  if (props.message.forkable === false) return false
  if (!props.isClaudeCodeThread || props.message.sender !== 'assistant') return true
  return typeof (props.message.context as any)?.cliUuid === 'string'
})

// Long user message truncation
const bubbleContentRef = ref<HTMLElement | null>(null)
const userExpanded = ref(false)
const isTruncated = ref(false)
const MAX_USER_MSG_HEIGHT = 200
const originalUserBody = ref<HTMLElement | null>(null), attachmentStrip = ref<HTMLElement | null>(null)
const hasNativeUserFrame = computed(() => isUser.value && nativeParts.value.some(part => part.kind === 'native' && part.frame.component === 'UserMessage'))

watch([() => props.message.id, () => props.isClaudeCodeThread, () => isUser.value, () => isTruncated.value, () => userExpanded.value], () => {
  if (isUser.value && props.isClaudeCodeThread) emit('native-ui-message-view', { messageId: props.message.id, isExpanded: !isTruncated.value || userExpanded.value })
}, { immediate: true })

// Observe natural content rather than the bubble whose height truncation changes.
// Measurement runs after layout, including rich-text transactions outside Vue's render cycle.
watch([bubbleContentRef, originalUserBody, attachmentStrip, isUser, hasNativeUserFrame], ([bubble, original, attachments, user, native], _prev, onCleanup) => {
  const content = native ? original : bubble
  if (!content || !user) return
  const observer = new ResizeObserver(() => {
    const textHeight = content.offsetHeight
    const attachmentHeight = attachments?.offsetHeight ?? 0
    const attachmentLayout = attachments?.parentElement
    const inlineImage = attachmentLayout && getComputedStyle(attachmentLayout).display === 'grid'
    const bodyHeight = inlineImage ? Math.max(textHeight, attachmentHeight) : textHeight + attachmentHeight
    const height = native ? bodyHeight + 26 : textHeight
    isTruncated.value = height > MAX_USER_MSG_HEIGHT
  })
  observer.observe(content, { box: 'border-box' })
  if (native && attachments) observer.observe(attachments, { box: 'border-box' })
  onCleanup(() => observer.disconnect())
}, { flush: 'post' })

const revertMenuItems = [
  {
    label: 'Revert & restore files',
    icon: FileCode2,
    class: 'text-neutral-200',
    action: () => emit('revert-with-files', props.message.id),
  },
]

function openRevertMenu(e: MouseEvent) {
  revertMenu.open(e, revertMenuItems.length)
}

// Split aside text into primary outcome and secondary context at the " — " separator
const asideOutcome = computed(() => {
  const text = props.message.asideText ?? ''
  const idx = text.indexOf(' — ')
  return idx === -1 ? text : text.slice(0, idx)
})
const asideContext = computed(() => {
  const text = props.message.asideText ?? ''
  const idx = text.indexOf(' — ')
  return idx === -1 ? '' : text.slice(idx + 3)
})

// Split blocks by type so tool-activity and thinking render above text while
// other block types (approval, choice, etc.) render below text.
const ABOVE_TEXT_BLOCKS = new Set(['tool-activity', 'thinking'])
function thinkingProps(block: { type: string; props?: unknown }): ThinkingBlockProps | undefined {
  if (block.type !== 'thinking' || !block.props || typeof block.props !== 'object') return
  const value = block.props as Partial<ThinkingBlockProps>
  if (typeof value.content !== 'string' || typeof value.label !== 'string' || (value.state !== 'streaming' && value.state !== 'done')) return
  return value as ThinkingBlockProps
}
const aboveTextBlocks = computed(() => (props.message.blocks ?? []).map((block, blockIndex) => ({ block, blockIndex, thinking: thinkingProps(block) })).filter(entry => ABOVE_TEXT_BLOCKS.has(entry.block.type)))
const thinkingParts = (blockIndex: number, block: ThinkingBlockProps) => claudeThinkingMessageParts(props.message.id, blockIndex, block, props.isClaudeCodeThread ? props.nativeFrames : [])
const otherBlocks = computed(() =>
  (props.message.blocks ?? []).filter((b: any) => !ABOVE_TEXT_BLOCKS.has(b.type))
)

const copyMessageText = async () => {
  try {
    await navigator.clipboard.writeText(userMessageText.value)
  } catch (error) {
    console.error('Failed to copy text:', error)
  }
}

</script>

<style lang="scss" scoped>
// Keep the toolbar clear of interactive transcript content and after it in tab order.
.message-layout:has(:deep(.native-field)) > .message-actions,
.message-layout:has(:deep([data-native-transcript] :is(button:enabled:not([aria-disabled="true"]), a[href], [data-native-client]))) > .message-actions {
  position: static;
  display: flex;
  justify-content: flex-end;
  margin-block-start: 0.375rem;
}

@keyframes fade-in {
  from {
    opacity: 0;
    transform: translateY(10px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.animate-fade-in {
  animation: fade-in 0.3s ease-out;
}

@media (max-height: 700px) {
  .compactImageMessage { display: grid; grid-template-columns: 3rem minmax(0, 1fr); align-items: center; gap: 0.75rem; padding-block: 0.5rem; }
  .compactImageStrip { margin-bottom: 0; overflow: visible; }
  .compactImageMeasure { padding-inline-start: 3.75rem; }
}

.command-bubble {
  border-color: rgba(180, 180, 255, 0.3);
  box-shadow: 0 0 8px -2px rgba(180, 180, 255, 0.12);
}

</style>
