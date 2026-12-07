<template>
  <section ref="selectionRoot" v-show="active" data-native-pane-workspace aria-label="Focused Agent conversation" class="flex min-h-0 min-w-0 flex-1"
    :tabindex="backgroundWorker ? -1 : undefined" @keydown.esc="escape" @keydown.capture="nativeActionKey($event, selectionRoot)" @focusout="nativeActionKey.leave($event, selectionRoot)">
  <div class="native-agent-view flex min-h-0 min-w-0 flex-1 flex-col" :class="{ 'native-agent-view--background': backgroundWorker, 'native-agent-view--inline-pane': pane && !paneDocked }">
    <header v-show="!panelActive || panelDecisionPending" class="mx-4 mb-2 flex shrink-0 items-start justify-between gap-3 border-b border-white/10 pb-3 pt-2">
      <div class="min-w-0"><p class="native-agent-eyebrow mb-1 text-[10px] uppercase tracking-widest text-neutral-500">Agent conversation</p><h2 class="truncate text-sm font-medium text-neutral-200" :title="displayName">{{ displayName }}</h2><p class="mt-1 text-[11px] text-neutral-500">{{ state?.agent?.status === 'killed' ? 'Stopped' : state?.agent?.status ?? 'Connecting' }}<template v-if="state?.agent?.metadata?.model"> · {{ state.agent.metadata.model }}</template></p></div>
      <div class="flex shrink-0 flex-wrap justify-end gap-2">
      <button v-if="backgroundWorker" ref="backgroundReplyButton" type="button" class="shrink-0 rounded-lg border border-white/10 px-3 py-1.5 text-xs text-neutral-300 hover:bg-white/5 disabled:opacity-40"
        :aria-expanded="backgroundComposerOpen" :disabled="pending || backgroundReturning || approvalPending || !canFocusInput || !snapshot?.attachmentId || state?.status === 'disconnected' || state?.status === 'error'"
        @click="toggleBackgroundComposer">{{ backgroundComposerOpen ? 'Hide reply' : draft ? 'Continue draft' : 'Message Agent' }}</button>
      <button v-if="!backgroundWorker" type="button" class="rounded-lg px-3 py-1.5 text-xs text-red-300 hover:bg-red-400/10 disabled:opacity-40" :disabled="pending || returning || stopping || commandActive || !canStopAgent" @click="stopAgent">{{ stopping ? 'Stopping…' : 'Stop Agent' }}</button>
      <button type="button" class="shrink-0 rounded-lg border border-white/10 px-3 py-1.5 text-xs text-neutral-300 hover:bg-white/5 disabled:opacity-40" :disabled="pending || returning || stopping || commandActive || (!selectedOwner && !backgroundWorker) || backgroundReturning" @click="returnToParent">{{ returning || backgroundReturning ? 'Returning…' : 'Back to conversation' }}</button>
      </div>
    </header>
    <nav v-if="!backgroundWorker && ancestors.length" v-show="!panelActive && !panelDecisionPending" aria-label="Agent ancestry"
      class="mx-4 mb-1 flex shrink-0 items-center gap-1 overflow-x-auto whitespace-nowrap text-xs text-neutral-400">
      <template v-for="ancestor in ancestors" :key="ancestor.taskId">
        <button type="button" class="rounded px-1 py-1 hover:bg-white/5 hover:text-neutral-200 focus-visible:outline focus-visible:outline-blue-400 disabled:opacity-50"
          :disabled="!canNavigateAncestor" @click="navigateToAncestor(ancestor.taskId)">{{ ancestor.name }}</button>
        <span aria-hidden="true">/</span>
      </template>
      <span aria-current="page" class="px-1 text-neutral-200">{{ displayName }}</span>
    </nav>
    <NativeManagedSettingsNotice v-if="active && managedSettingsDiagnostics?.length" :diagnostics="managedSettingsDiagnostics"
      :can-recheck="canRecheckManagedSettings" :recheck="managedSettingsRecheck" @recheck="recheckManagedSettings" @return-focus="restoreComposerFocus" />
    <details v-show="!panelActive && !panelDecisionPending" v-if="state?.agent?.metadata" class="native-agent-details mx-4 mb-2 max-h-[30%] shrink-0 overflow-y-auto overscroll-contain text-xs text-neutral-400"><summary class="sticky top-0 cursor-pointer bg-[#1c1c1c] py-1">Agent details</summary><div class="py-2"><NativeAgentDetails :details="state.agent" :show-handback="false" /></div></details>
    <p v-show="!panelDecisionPending" v-if="problem || state?.agentProblem || state?.status === 'error'" role="alert" class="mx-4 mb-2 text-xs text-red-300">{{ problem || state?.agentProblem || (state?.status === 'error' ? state.message : '') }}</p>
    <NativeIdePanel v-show="!panelDecisionPending" v-if="panelActive && state?.agentInput?.panel?.commandName === 'ide'" :key="state.agentInput.panel.id" :state="state.agentInput.settings" :owner-label="`Agent · ${displayName}`" @operate="settingsOperation" @close="panelInput()" />
    <NativeHelpPanel class="native-agent-command-panel" v-show="!panelDecisionPending" v-else-if="panelActive && state?.agentInput?.panel?.commandName === 'help'" :key="state.agentInput.panel.id" :state="state.agentInput.settings" :owner-label="`Agent · ${displayName}`" @operate="settingsOperation" @close="panelInput()" />
    <NativeSettingsPanel class="native-agent-command-panel" v-show="!panelDecisionPending" v-else-if="panelActive && state?.agentInput?.panel && ['config','model','status','usage','theme'].includes(state.agentInput.panel.commandName)" :key="state.agentInput.panel.id" :subject="state.agentInput.panel.commandName === 'model' ? 'model' : state.agentInput.panel.commandName === 'theme' ? 'theme' : 'settings'" :owner-label="`Agent · ${displayName}`" :state="state.agentInput.settings" @operate="settingsOperation" @close="panelInput()" />
    <NativePermissionsPanel class="native-agent-command-panel" v-show="!panelDecisionPending" v-else-if="panelActive && state?.agentInput?.panel?.commandName === 'permissions'" :key="state.agentInput.panel.id" :state="state.agentInput.settings" :owner-label="`Agent · ${displayName}`" hide-terminal-fallback @operate="settings" />
    <NativeRewindPanel v-show="!panelDecisionPending" v-else-if="panelActive && state?.agentInput?.panel?.commandName === 'rewind'" :key="state.agentInput.panel.id" :state="state.agentInput.rewind" :can-resume-previous="!!backgroundWorker" :can-open-terminal="!!backgroundWorker && !approvalPending && active" :opening-terminal="!!rewindHandoff" @action="rewind" @dismiss="panelInput()" @open-terminal="openRewindTerminal" />
    <NativeCommandPanel v-show="!panelDecisionPending" v-else-if="panelActive && state?.agentInput?.panel && selectedOwner" :key="state.agentInput.panel.id" :name="state.agentInput.panel.commandName" :owner-label="`Agent · ${displayName}`" :owner-id="selectedOwner.ownerId" :terminal-session="terminal?.state?.terminalSession" :input-blocked="terminal?.state?.inputBlocked" @input="panelInput" @close="panelInput()" @resize="panelResize" />
    <div v-show="!panelActive && !outputActive && !panelDecisionPending" class="native-agent-messages flex min-h-[6.5rem] flex-1">
    <div ref="transcriptViewport" style="overflow-anchor: none" class="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain py-3 pl-4 pr-1" role="region" tabindex="0" aria-label="Agent transcript">
      <div ref="transcriptContent">
      <p v-if="!state?.agent && state?.status !== 'error'" class="text-sm text-neutral-500">Loading Agent conversation…</p>
      <div v-if="(selectedOwner || backgroundWorker) && state?.agent?.olderBefore" class="mb-4">
        <button type="button" class="rounded-lg border border-white/10 px-3 py-1.5 text-xs text-neutral-200 hover:bg-white/5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 aria-disabled:opacity-50"
          :aria-disabled="state.agentHistory?.status === 'pending'" :aria-busy="state.agentHistory?.status === 'pending'"
          @click="loadEarlierMessages">{{ state.agentHistory?.status === 'pending' ? 'Loading earlier messages…' : 'Load earlier messages' }}</button>
        <p v-if="state.agentHistory?.problem" role="status" class="mt-2 text-xs text-amber-200">{{ state.agentHistory.problem }}</p>
      </div>
      <article v-for="{ message, teammate } in transcript" :key="message.uuid" :data-native-agent-message="message.uuid" class="mb-5 min-w-0 last:mb-0">
        <template v-if="message.role === 'system'">
          <p v-if="message.compaction === 'boundary'" class="flex items-center gap-3 text-xs text-neutral-400 before:h-px before:flex-1 before:bg-white/10 after:h-px after:flex-1 after:bg-white/10">Conversation compacted</p>
          <details v-else class="rounded-lg border border-white/10 px-3 py-2 text-sm">
            <summary class="cursor-pointer rounded text-neutral-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2">Compact summary</summary>
            <p class="mt-2 whitespace-pre-wrap break-words text-neutral-300">{{ message.text }}</p>
          </details>
        </template>
        <template v-else>
          <p class="mb-2 text-[10px] uppercase tracking-wider text-neutral-500">{{ message.toolResult?.tool ?? teammate?.sender ?? (message.role === 'user' ? 'You' : name) }}</p>
          <time v-if="timestamps.has(message.uuid)" :datetime="timestamps.get(message.uuid)?.datetime" data-claude-message-timestamp
            class="mb-1 block break-words text-xs text-neutral-400">{{ timestamps.get(message.uuid)?.label }}</time>
          <div v-if="message.assistantBlocks" class="space-y-2">
            <template v-for="(block, blockIndex) in message.assistantBlocks" :key="blockIndex">
              <TiptapEditor v-if="block.kind === 'text'" mode="viewer" variant="chat" render-math :model-value="block.text" />
              <template v-else>
                <NativeToolGroup v-if="mixedGroupAnchors.get(message.uuid)?.get(blockIndex)" :frame="mixedGroupAnchors.get(message.uuid)!.get(blockIndex)!" members-in-transcript @press="press" @field="field" />
                <template v-if="!collapsedTools.has(block.id)">
                  <NativeTranscriptMessage v-if="toolUseFrames.get(message.uuid)?.get(block.id)" :frame="toolUseFrames.get(message.uuid)!.get(block.id)!" @press="press" @field="field" />
                  <p v-else class="text-sm text-neutral-300">{{ block.tool }}</p>
                </template>
              </template>
            </template>
          </div>
          <template v-else>
            <NativeToolGroup v-if="groupAnchors.get(message.uuid)" :frame="groupAnchors.get(message.uuid)!" members-in-transcript @press="press" @field="field" />
            <NativeSavedBashOutput v-if="message.toolResult?.outputFile" :path="message.toolResult.outputFile" />
            <NativeTranscriptMessage v-if="frames.get(message.uuid)" :frame="frames.get(message.uuid)!" @press="press" @field="field">
              <template v-if="teammate" #engine><TiptapEditor mode="viewer" variant="chat" :model-value="teammate.text" /></template>
            </NativeTranscriptMessage>
            <TiptapEditor v-else-if="!groupAnchors.has(message.uuid)" mode="viewer" variant="chat" :render-math="!teammate && message.role === 'assistant'" :model-value="teammate?.text ?? message.text" />
          </template>
        </template>
      </article>
      <NativeAgentHandback v-if="state?.agent?.handback" :report="state.agent.handback" />
      <p v-if="state?.agent?.textTruncated || state?.agent?.truncated && !state.agent.olderBefore" class="text-xs text-neutral-400">Some message text was shortened.</p>
      </div>
    </div>
    <div class="relative w-11 shrink-0">
      <ScrollToBottomFob :visible="!transcriptScroll.following.value" aria-label="Jump to latest Agent message" @click="jumpToLatest" />
    </div>
    </div>
    <section v-show="!panelDecisionPending" v-if="outputActive && state?.agentInput?.output" aria-label="Native command output" class="mx-4 mb-3 flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-white/10 bg-white/[0.025]">
      <header class="flex shrink-0 items-center justify-between gap-3 border-b border-white/10 px-3 py-2">
        <span class="text-xs text-neutral-400">/{{ state.agentInput.output.commandName }}</span>
        <button type="button" class="shrink-0 rounded-lg px-2 py-1 text-xs text-neutral-400 hover:bg-white/5 hover:text-neutral-200" @click="dismissOutput">Back to messages</button>
      </header>
      <div class="min-h-0 flex-1 overflow-auto overscroll-contain p-3">
        <pre :class="state.agentInput.output.text.includes('\n') ? 'whitespace-pre' : 'whitespace-pre-wrap break-words'" class="text-xs leading-relaxed text-neutral-300">{{ state.agentInput.output.text }}</pre>
      </div>
    </section>
    <p v-show="!panelDecisionPending" v-if="state?.agentInput?.status === 'blocked'" role="status" class="mx-4 mb-2 text-xs text-amber-200">{{ state.agentInput.problem }}</p>
    <section v-show="!panelDecisionPending" v-if="commandConfirmation" ref="commandPanel" aria-label="Native command confirmation" class="native-agent-confirmation mx-4 mb-3 shrink-0 rounded-xl border border-amber-300/20 bg-amber-300/5 p-3">
      <p class="text-sm text-neutral-200 [overflow-wrap:anywhere]">{{ commandConfirmation.title }}</p>
      <div class="mt-3 flex flex-wrap gap-2">
        <button ref="cancelCommand" type="button" :disabled="commandSending" class="rounded-lg border border-white/10 px-3 py-1.5 text-xs text-neutral-300 hover:bg-white/5 disabled:opacity-40" @click="decideCommand('cancel')">Cancel</button>
        <button type="button" :disabled="commandSending" class="rounded-lg bg-blue-600 px-3 py-1.5 text-xs text-white hover:bg-blue-500 disabled:opacity-40" @click="decideCommand('confirm')">{{ commandConfirmLabel }}</button>
      </div>
    </section>
    <p v-if="selectedOwner && state?.agent?.externalPane && state.agent.status === 'running'" class="mx-4 mb-2 text-xs text-neutral-400">Reply directly in the teammate’s terminal pane.</p>
    <div class="mx-4 shrink-0 overflow-hidden rounded-xl" :class="{ 'mb-2 border border-white/10': pane && !paneDocked }">
      <NativePanePanel v-if="pane && paneDockTarget" :panes="pane" :focus="snapshot?.focus" :dock-target="paneDockTarget"
        :attachment-id="snapshot?.attachmentId" :initial-focus-revision="paneFocusRevision" :grant-focus="paneFocusGrant" :can-grant-focus="canGrantPaneFocus"
        :preferred-rows="paneRows" :preferred-columns="paneColumns" :inline-height-limit="Math.max(90, Math.min(200, availableHeight / 3))"
        @dock="paneDocked = $event" @resize-rows="paneRows = $event" @resize-columns="paneColumns = $event"
        @operate="operatePane" @press="press" @field="field" @scroll="scroll" @focus-report="reportPaneFocus" @return-focus="returnPaneFocus" />
    </div>
    <NativeAgentComposer v-if="!backgroundWorker || backgroundComposerOpen" :local-draft="!!backgroundWorker" :live-draft-snapshot="!!backgroundWorker" :confirmation-pending="!!commandConfirmation" :thread-id="threadId" v-show="!panelActive && !approvalPending && !panelDecisionPending" ref="agentComposer" :draft="draft" :draft-snapshot="draftSnapshot" :disabled="!active || approvalPending || panelDecisionPending || (!selectedOwner && !backgroundWorker) || backgroundReturning || returning || stopping || panelActive || commandActive || !canFocusInput || state?.status === 'disconnected' || state?.status === 'connecting'" :mount-id="uiMount" :attachment-id="snapshot?.attachmentId" :prompt-revision="snapshot?.promptRevision" :prompt="snapshot?.prompt" :host-request="snapshot?.promptHostRequest" :completion-revision="snapshot?.completionRevision" :completions="snapshot?.completions" :ui="backgroundWorker ? undefined : state" :focus="snapshot?.focus" :status-text="statusText" :send="send" :open-settings="openSettings"
      @draft-snapshot="value => emit('draft-snapshot', target, value)" @leave="backgroundWorker ? toggleBackgroundComposer() : returnToParent()" @draft="emit('draft', target, $event)" @pending="setPending" @edit="edit" @complete="complete" @host="host" @press="press" @field="field" @scroll="scroll" @notice="notice" @focus-report="focus" />
    <slot name="decision" :restore-focus="restoreComposerFocus" />
  </div>
  <div ref="paneDockTarget" class="flex shrink-0" />
  </section>
</template>
<script setup lang="ts">
import { canRecheckLinuxManagedSettings } from '#features/code/common/native-managed-settings-diagnostic.ts'
import { provideClaudeHoverGroups } from './native-ui-hover.ts'
import { claudeTranscriptLayout } from './native-transcript-layout.ts'
import { createClaudeActionKeyHandler } from './native-action-keys.ts'
import { provideClaudeUiSelection } from './native-ui-selection.ts'
import { computed, nextTick, onMounted, onBeforeUnmount, provide, ref, watch, watchEffect } from 'vue'
import { useState, useSurface } from '@apackdev/sdk/fe'
import { queueClaudeUiRetirement, useClaudeViewUnmount } from './native-ui-retirement.ts'
import TiptapEditor from '@apackdev/ui/components/tiptap/TiptapEditor'
import ScrollToBottomFob from '@apackdev/ui/design/ScrollToBottomFob'
import { useClaudeAgentScroll, type ClaudeAgentScrollPosition } from './native-agent-scroll.ts'
import NativeAgentHandback from '#extensions/blocks/display/NativeAgentHandback.vue'
import NativeAgentDetails from '#extensions/blocks/display/NativeAgentDetails.vue'
import NativeSavedBashOutput from '#extensions/blocks/display/NativeSavedBashOutput.vue'
import NativeAgentComposer from './NativeAgentComposer.vue'
import NativePanePanel from './NativePanePanel.vue'
import { claudeClientInput, claudeClientReturnFocus } from './native-client-input.ts'
import type { ClaudeAgentComposerSubmitResult } from './native-submit.ts'
import type { ClaudeAgentDraftSnapshot } from './native-agent-draft.ts'
import NativeRewindPanel from './NativeRewindPanel.vue'
import type { ClaudeRewindAction } from '#features/code/common/native-rewind.ts'
import NativeCommandPanel from './NativeCommandPanel.vue'
import NativeSettingsPanel from './NativeSettingsPanel.vue'
import NativePermissionsPanel from './NativePermissionsPanel.vue'
import NativeHelpPanel from './NativeHelpPanel.vue'
import NativeIdePanel from './NativeIdePanel.vue'
import type { ClaudeUiTranscriptFrame } from '#features/code/be/services/claude-code/ui-presentation.ts'
import NativeTranscriptMessage from './NativeTranscriptMessage.vue'
import NativeToolGroup from './NativeToolGroup.vue'
import NativeManagedSettingsNotice from './NativeManagedSettingsNotice.vue'
import type { ThreadsState } from '../state.ts'
import { CLAUDE_UI_TEXT_LIMIT_MESSAGE, CLAUDE_UI_TEXT_MAX_LENGTH } from '#features/code/common/native-prompt-limits.ts'
import type { ClaudeBackgroundAgentView, ClaudeBackgroundUiTarget } from '#features/code/common/native-background.ts'
import type { ClaudeNativeAgentUiTarget } from '#features/code/common/native-terminal.ts'
import type { ClaudePromptEdit, ClaudePromptCompletionRequest, ClaudePromptHostResponse, ClaudeUiFieldEvent, ClaudeUiScrollEvent, ClaudeUiFocusEvent, ClaudeUiNoticeEvent, ClaudeUiPaneEvent } from '#generated/types.ts'
const props = defineProps<{ threadId: string; target: ClaudeNativeAgentUiTarget; name: string; statusText?: string; draft: string; draftSnapshot?: ClaudeAgentDraftSnapshot; active: boolean; approvalPending?: boolean; panelDecisionPending?: boolean; scrollPosition?: ClaudeAgentScrollPosition; backgroundWorker?: ClaudeBackgroundUiTarget & {agent: ClaudeBackgroundAgentView}; backgroundReturning?: boolean }>()
const emit = defineEmits<{ draft: [target: ClaudeNativeAgentUiTarget, text: string]; 'draft-snapshot': [target: ClaudeNativeAgentUiTarget, snapshot: ClaudeAgentDraftSnapshot]; pending: [value: boolean]; returning: [value: boolean]; returned: []; 'return-background': []; 'open-background-terminal': [ownerId: string]; 'confirm-background-clear': [commandId: string, text: string]; 'confirm-background-rewind': [panelId: string, text: string]; scrollPosition: [target: ClaudeNativeAgentUiTarget, position: ClaudeAgentScrollPosition] }>()
const paneRows = defineModel<number>('paneRows')
const paneColumns = defineModel<number>('paneColumns')
const paneDockTarget = ref<HTMLElement>()
const paneDocked = ref(false), availableHeight = ref(0)
const paneFocusGrant = ref<string | null>(null)
let paneFocusRevision = 0, clientSequence = 0
const transcriptViewport = ref<HTMLElement>(), transcriptContent = ref<HTMLElement>()
const scrollTarget = props.target
let loadedHistoryPages = 0
const transcriptScroll = useClaudeAgentScroll({
  viewport: transcriptViewport,
  content: transcriptContent,
  active: () => props.active,
  initial: props.scrollPosition,
  // The journal survives a worker reconnection, while Clear changes the active session.
  journalKey: props.backgroundWorker && JSON.stringify([
    props.threadId, props.backgroundWorker.jobSessionId, scrollTarget.sessionId, scrollTarget.taskId,
  ]),
  historyPages: () => loadedHistoryPages,
  save: position => emit('scrollPosition', scrollTarget, position),
})
const actor: ThreadsState = useSurface(), uiMount = ref<string>(), terminalMount = crypto.randomUUID()
const { state: threads, send: sendToThreads } = useState(actor)
const unmountView = useClaudeViewUnmount(actor, sendToThreads)
const context = computed(() => threads.value.data)
const snapshot = computed(() => uiMount.value ? context.value.nativeUiViews[uiMount.value] : undefined)
const state = computed(() => snapshot.value?.state)
const selectionRoot = ref<HTMLElement | null>(null)
// Budget the composer from its assigned pane, leaving header and readable transcript space.
watch(selectionRoot, (element, _previous, cleanup) => {
  if (!element) return
  const update = () => {
    availableHeight.value = element.clientHeight
    element.style.setProperty('--agent-available-height', availableHeight.value + 'px')
  }
  const observer = new ResizeObserver(update)
  observer.observe(element); update()
  cleanup(() => observer.disconnect())
}, { flush: 'post' })
const pageSelection = provideClaudeUiSelection(() => selectionRoot.value)
watch(() => JSON.stringify([uiMount.value, state.value?.agent?.messages.filter(message => message.role === 'user').at(-1)?.uuid]), pageSelection.clear)

// Native teammate messages have their own sender and body. Keep the original row and hook source intact.
const teammateHeader = /^<teammate-message\s+teammate_id="([A-Za-z0-9][A-Za-z0-9._@-]{0,127})"(?:\s+color="[^"<>]*")?(?:\s+summary="[^"<>]*")?(?:\s+verified="(false)")?>/
const teammateFooter = '</teammate-message>'
const groupFrames = computed(() => (state.value?.transcriptMessages ?? []).filter((frame): frame is Extract<ClaudeUiTranscriptFrame, { component: 'ToolGroup' }> => frame.component === 'ToolGroup' && frame.body.status === 'live'))
const groupAnchors = computed(() => new Map(groupFrames.value.map(frame => [frame.messageId, frame])))
function indexAgentFrames<Key, Frame extends ClaudeUiTranscriptFrame>(frames: readonly Frame[], key: (frame: Frame) => Key) {
  const index = new Map<string, Map<Key, Frame>>()
  for (const frame of frames) {
    let row = index.get(frame.messageId)
    if (!row) { row = new Map(); index.set(frame.messageId, row) }
    row.set(key(frame), frame)
  }
  return index
}
const mixedGroupAnchors = computed(() => indexAgentFrames(groupFrames.value, frame => frame.blockIndex))
const toolUseFrames = computed(() => indexAgentFrames(
  (state.value?.transcriptMessages ?? []).filter(frame => frame.component === 'ToolUse'), frame => frame.uuid,
))
const collapsedTools = computed(() => new Set(groupFrames.value.flatMap(frame =>
  frame.usesEngine && (frame.groupExpanded ?? frame.isExpanded) ? [] : frame.tools.map(tool => tool.id))))
const transcript = computed(() => (state.value?.agent?.messages ?? []).filter(message => {
  if (message.role === 'system' || groupAnchors.value.has(message.uuid)) return true
  const toolId = message.toolUse?.id ?? message.toolResult?.toolUseId
  return !toolId || !collapsedTools.value.has(toolId)
}).map(message => {
  if (message.role !== 'user' || message.origin?.kind !== 'unclassified' || message.renderText !== message.text
    || !message.text.endsWith(teammateFooter)) return { message }
  const header = teammateHeader.exec(message.text)
  if (!header) return { message }
  const text = message.text.slice(header[0].length, -teammateFooter.length).trim()
  if (!text || text.includes('<teammate-message') || text.includes(teammateFooter)) return { message }
  const sender = header[1] === 'team-lead' ? 'Team lead' : header[1]
  return { message, teammate: { sender: header[2] ? sender + ' (unverified)' : sender, text } }
}))
const frames = computed(() => new Map(state.value?.transcriptMessages?.filter(frame => frame.component !== 'ToolGroup').map(frame => [frame.component === 'ToolResult' || frame.component === 'ToolUse' ? frame.messageId : frame.uuid, frame])))
const timestamps = computed(() => new Map((selectedOwner.value || props.backgroundWorker) ? state.value?.transcriptTimestamps?.map(timestamp => [timestamp.uuid, timestamp]) : []))
const terminal = computed(() => context.value.nativeTerminalViews[terminalMount])
const selectedOwner = computed(() => {
  const owner = terminal.value?.state, selected = owner?.view
  return owner?.status === 'live' && owner.ownerId === props.target.ownerId && owner.sessionId === props.target.sessionId && selected?.kind === 'agent' && selected.taskId === props.target.taskId && selected.revision === props.target.revision ? owner : undefined
})
const displayName = computed(() => {
  const details = state.value?.agent
  if ((!selectedOwner.value && !props.backgroundWorker) || details?.taskId !== props.target.taskId) return props.name
  return details.teammateName ?? (props.name === props.target.taskId ? details.name : props.name)
})
const ancestors = computed(() => selectedOwner.value && state.value?.agent?.taskId === props.target.taskId
  ? state.value.agent.ancestors ?? [] : [])
provideClaudeHoverGroups(() => props.active && (selectedOwner.value || props.backgroundWorker) && snapshot.value && ['live', 'rendering'].includes(snapshot.value.state.status) && snapshot.value.attachmentId
  ? JSON.stringify([props.threadId, uiMount.value, snapshot.value.attachmentId, props.target.ownerId, props.target.sessionId, props.target.taskId, props.target.revision]) : undefined)
const canFocusInput = computed(() => {
  const details = state.value?.agent
  return details?.taskId === props.target.taskId && (details.canFocusInput ?? details.canInput)
})
const canStopAgent = computed(() => {
  const status = selectedOwner.value?.tasks.find(task => task.id === props.target.taskId)?.status
  const details = state.value?.agent
  // Native roster labels describe activity. A quiet teammate may still have a running task.
  if (status !== 'running' && status !== 'waiting' && status !== 'idle') return false
  return details?.taskId === props.target.taskId && details.status === 'running'
})
const agentComposer = ref<InstanceType<typeof NativeAgentComposer>>(), commandPanel = ref<HTMLElement>(), cancelCommand = ref<HTMLButtonElement>(), commandSending = ref(false)
const managedSettingsDiagnostics = computed(() => selectedOwner.value ? state.value?.managedSettingsDiagnostics : undefined)
const canRecheckManagedSettings = computed(() => props.active && !!selectedOwner.value && !selectedOwner.value.inputBlocked
  && canRecheckLinuxManagedSettings(managedSettingsDiagnostics.value))
const managedSettingsRecheck = computed(() => {
  const operation = terminal.value?.policyRecheck
  if (selectedOwner.value && operation?.sessionId === props.target.sessionId && operation.viewRevision === props.target.revision) return operation
})
function recheckManagedSettings() {
  if (!canRecheckManagedSettings.value) return
  const {ownerId, sessionId, taskId, revision: viewRevision} = props.target
  sendToThreads({type:'CLAUDE_TERMINAL_POLICY_RECHECK', ...terminalIdentity(), ownerId, sessionId, taskId, viewRevision})
}
function restoreComposerFocus() {
  const mount = uiMount.value
  void nextTick(() => {
    if (document.hasFocus() && document.activeElement === document.body && mount && uiMount.value === mount && props.active && selectedOwner.value
      && !managedSettingsDiagnostics.value?.length && !props.approvalPending && !props.panelDecisionPending && !commandActive.value && !outputActive.value
      && !returning.value && !stopping.value && canFocusInput.value) agentComposer.value?.focus()
  })
}
const dismissedOutput = ref<string>()
const outputActive = computed(() => state.value?.agentInput?.status === 'command_output' && !!state.value.agentInput.output && state.value.agentInput.output.messageId !== dismissedOutput.value)
let historyRequest: string | undefined
let restoreHistory: { uuid: string; pages: number; intent: number } | undefined
function requestEarlierMessages(before: string) {
  historyRequest = before
  sendToThreads({ type: 'CLAUDE_UI_AGENT_HISTORY', ...identity(), before })
}
function loadEarlierMessages() {
  const before = state.value?.agent?.olderBefore
  if (!props.active || (!selectedOwner.value && !props.backgroundWorker) || !uiMount.value || !before
    || state.value?.agentHistory?.status === 'pending') return
  transcriptViewport.value?.focus({ preventScroll: true })
  transcriptScroll.keepReading()
  restoreHistory = undefined
  requestEarlierMessages(before)
}
// The native mount starts with the newest page. Replay the pages the reader had
// loaded only until the saved row is present. Each read uses the current owner's cursor.
watchEffect(() => {
  const agent = state.value?.agent, receipt = state.value?.agentHistory
  if (!props.active || !uiMount.value || !snapshot.value?.attachmentId || !agent || agent.taskId !== scrollTarget.taskId
    || (!selectedOwner.value && !props.backgroundWorker) || receipt?.status === 'pending') return
  const before = agent.olderBefore
  if (historyRequest) {
    if (receipt?.before !== historyRequest) return
    if (receipt.status === 'error') {
      historyRequest = undefined
      restoreHistory = undefined
      return
    }
    if (before === historyRequest) return
    historyRequest = undefined
    loadedHistoryPages++
  }
  const restore = restoreHistory
  if (!restore || (!before && !agent.messages.length)) return
  if (transcriptScroll.following.value || restore.intent !== transcriptScroll.intentRevision()
    || agent.messages.some(message => message.uuid === restore.uuid)
    || !before || loadedHistoryPages >= restore.pages) {
    restoreHistory = undefined
    return
  }
  requestEarlierMessages(before)
})
function jumpToLatest() {
  transcriptViewport.value?.focus({ preventScroll: true })
  transcriptScroll.latest()
}
function dismissOutput() { dismissedOutput.value = state.value?.agentInput?.output?.messageId; void nextTick(() => transcriptViewport.value?.focus({ preventScroll: true })) }
const panelActive = computed(() => state.value?.agentInput?.status === 'panel')
const rewindHandoff = ref<{panelId: string; revision: number; attachmentId: string; ownerId: string; problem?: string}>()
const commandConfirmLabel = computed(() => {
  const input = state.value?.agentInput
  if (props.backgroundWorker && input?.status === 'deciding' && input.decision === 'confirm') {
    if (input.command?.commandName === 'compact') return 'Compacting conversation…'
    if (input.command?.commandName === 'clear') return 'Clearing conversation…'
    if (input.command?.commandName === 'rewind') return 'Opening Rewind…'
  }
  return input?.command?.confirmLabel
})
const commandActive = computed(() => panelActive.value || commandSending.value || state.value?.agentInput?.status === 'confirmation' || state.value?.agentInput?.status === 'deciding')
const commandConfirmation = computed(() => commandActive.value ? state.value?.agentInput?.command : undefined)
let commandFocusOwned = false
let commandDraft: { revision: number; text: string } | undefined
const pending = ref(false), returning = ref(false), stopping = ref(false), problem = ref<string>()
const backgroundComposerOpen = ref(false)
const backgroundReplyButton = ref<HTMLButtonElement>()
function toggleBackgroundComposer() {
  if (pending.value) return
  backgroundComposerOpen.value = !backgroundComposerOpen.value
  void nextTick(() => {
    if (!props.active) return
    if (backgroundComposerOpen.value) agentComposer.value?.focus()
    else backgroundReplyButton.value?.focus({preventScroll: true})
  })
}
let heartbeat: ReturnType<typeof setInterval> | undefined, revision = 0, returnRevision = 0, stopRevision = 0
let ancestorTarget: string | undefined
const canNavigateAncestor = computed(() => props.active && !props.approvalPending && !props.panelDecisionPending &&
  !!selectedOwner.value && !selectedOwner.value.inputBlocked && !pending.value && !returning.value && !stopping.value && !commandActive.value)
let submission: { attachmentId: string; revision: number; text: string; preserveDraft: boolean; scrollIntent: number; resolve(result?: ClaudeAgentComposerSubmitResult): void; reject(error: Error): void } | undefined
const nativeActionKey = createClaudeActionKeyHandler(() => ({
  scope: props.active && uiMount.value && snapshot.value?.attachmentId ? `${uiMount.value}:${snapshot.value.attachmentId}` : undefined,
  keys: state.value?.actionKeys, result: snapshot.value?.actionKeyResult,
}), request => {
  const attachmentId = snapshot.value?.attachmentId
  if (uiMount.value && attachmentId) sendToThreads({ type: 'CLAUDE_UI_KEY', ...identity(), attachmentId, ...request })
})
const identity = () => ({ threadId: props.threadId, mountId: uiMount.value! })

function retireSubmission() {
  const request = submission
  submission = undefined
  request?.reject(Error('Agent view changed before acknowledgment. Your draft was kept.'))
}
watch(() => snapshot.value?.attachmentId, attachmentId => {
  if (submission && submission.attachmentId !== attachmentId) retireSubmission()
})
const terminalIdentity = () => ({ threadId: props.threadId, mountId: terminalMount })
function renew() {
  const worker = props.backgroundWorker
  if (uiMount.value) sendToThreads({ type: 'CLAUDE_UI_MOUNT', promptFocused: !worker && document.hasFocus(), ...identity(),
    ...(worker ? {backgroundView: worker} : {nativeView: props.target}) })
  if (!worker) sendToThreads({type: 'CLAUDE_TERMINAL_MOUNT', ...terminalIdentity()})
}
function detach() {
  if (heartbeat) clearInterval(heartbeat); heartbeat = undefined
  if (uiMount.value) {
    const snapshot = actor.getSnapshot()
    const resumeKey = snapshot.context.nativeUiViews[uiMount.value]?.resumeKey
    if (resumeKey) queueClaudeUiRetirement({ ...identity(), resumeKey })
    unmountView('CLAUDE_UI_UNMOUNT', identity())
  }
  uiMount.value = undefined
  clientSequence = 0
  paneFocusGrant.value = null
  retireSubmission()
}
watch(() => props.active, active => {
  detach()
  historyRequest = undefined
  loadedHistoryPages = 0
  const position = transcriptScroll.position()
  restoreHistory = active && !transcriptScroll.following.value && position.anchor && position.historyPages
    ? { uuid: position.anchor.uuid, pages: position.historyPages, intent: transcriptScroll.intentRevision() }
    : undefined
  if (active) {
    uiMount.value = crypto.randomUUID()
    renew()
    heartbeat = setInterval(renew, 10000)
  }
}, { immediate: true })
function setPending(value: boolean) { pending.value = value; emit('pending', value || returning.value || stopping.value || commandActive.value) }
function send(text: string, options: { preserveDraft?: boolean } = {}): Promise<ClaudeAgentComposerSubmitResult> {
  if (text.length > CLAUDE_UI_TEXT_MAX_LENGTH) return Promise.reject(Error(CLAUDE_UI_TEXT_LIMIT_MESSAGE))
  const attachmentId = snapshot.value?.attachmentId
  if (!uiMount.value || !attachmentId || props.approvalPending || props.panelDecisionPending || commandActive.value || stopping.value || returning.value || props.backgroundReturning || (!selectedOwner.value && !props.backgroundWorker) || submission || !text.trim()) return Promise.reject(Error('Agent input is unavailable. Your draft was kept.'))
  problem.value = undefined
  const request = ++revision
  return new Promise((resolve, reject) => {
    submission = { attachmentId, revision: request, text, preserveDraft: options.preserveDraft === true, scrollIntent: transcriptScroll.intentRevision(), resolve, reject }
    sendToThreads({ type: 'CLAUDE_UI_AGENT_INPUT', ...identity(), attachmentId, revision: request, text })
  })
}
async function openSettings() {
  const result = await send('/config', { preserveDraft: true })
  if (result && 'text' in result) throw Error('Claude requested input review before opening settings. Use /config to review it.')
}
watch(() => state.value?.agentInput, value => {
  if (value?.status === 'panel' && value.panel?.commandName === 'rewind') commandSending.value = false
  if (value?.status === 'command_done' || value?.status === 'error') {
    commandSending.value = false
    const restoreFocus = commandFocusOwned || commandPanel.value?.contains(document.activeElement)
    commandFocusOwned = false
    if (commandDraft?.revision === value.revision) {
      if (value.status === 'command_done' && value.decision === 'confirm' && props.draft === commandDraft.text) emit('draft', props.target, '')
      commandDraft = undefined
    }
    if (value.status === 'error' && !submission) problem.value = value.problem
    emit('pending', pending.value || returning.value || stopping.value)
    if (restoreFocus) void nextTick(() => { if (props.active && document.activeElement === document.body) agentComposer.value?.focus() })
  }
  if (!submission || submission.attachmentId !== snapshot.value?.attachmentId || value?.revision !== submission.revision || value.status === 'pending') return
  const request = submission; submission = undefined
  if (value.status === 'done' && value.receipt) { transcriptScroll.latest(request.scrollIntent); request.resolve({ accepted: true }) }
  else if (value.status === 'panel' && value.panel) { if (!request.preserveDraft && props.draft === request.text) emit('draft', props.target, ''); request.resolve() }
  else if (value.status === 'command_output' && value.output) { if (!request.preserveDraft && props.draft === request.text) emit('draft', props.target, ''); request.resolve() }
  else if (value.status === 'confirmation' && value.command) { if (!request.preserveDraft) commandDraft = { revision: request.revision, text: request.text }; request.resolve({ commandPending: true }); void nextTick(() => cancelCommand.value?.focus({ preventScroll: true })) }
  else if (value.status === 'review' && value.review) request.resolve(value.review)
  else if (value.status === 'blocked') request.resolve({ commandPending: true })
  else request.reject(Error(value.problem ?? 'Agent input was refused'))
})
function navigateToAncestor(taskId: string) {
  if (!canNavigateAncestor.value || !ancestors.value.some(ancestor => ancestor.taskId === taskId)) return
  const { ownerId, sessionId, revision: viewRevision } = props.target
  ancestorTarget = taskId
  returning.value = true; emit('returning', true); emit('pending', true); problem.value = undefined
  returnRevision = Math.max(returnRevision, stopRevision, terminal.value?.task?.revision ?? 0) + 1
  sendToThreads({ type: 'CLAUDE_TERMINAL_TASK', ...terminalIdentity(), ownerId, sessionId, taskId,
    revision: returnRevision, operation: 'foreground', fromAgent: { taskId: props.target.taskId, revision: viewRevision } })
}
function returnToParent() {
  if (props.backgroundWorker) {
    if (props.active && !props.backgroundReturning && !pending.value && !submission) emit('return-background')
    return
  }
  const owner = selectedOwner.value
  if (!owner || pending.value || returning.value || stopping.value || commandActive.value) return
  returning.value = true; emit('returning', true); emit('pending', true); problem.value = undefined
  returnRevision = Math.max(returnRevision, stopRevision, terminal.value?.task?.revision ?? 0) + 1
  const { taskId, revision: viewRevision } = props.target
  sendToThreads({ type: 'CLAUDE_TERMINAL_TASK', ...terminalIdentity(), ownerId: owner.ownerId, sessionId: owner.sessionId,
    taskId, revision: returnRevision, operation: 'background', fromAgent: { taskId, revision: viewRevision } })
}
function stopAgent() {
  const owner = selectedOwner.value
  if (!owner || !canStopAgent.value || pending.value || returning.value || stopping.value || commandActive.value) return
  stopping.value = true; emit('pending', true); problem.value = undefined
  stopRevision = Math.max(returnRevision, stopRevision, terminal.value?.task?.revision ?? 0) + 1
  sendToThreads({ type: 'CLAUDE_TERMINAL_TASK', ...terminalIdentity(), ownerId: owner.ownerId, sessionId: owner.sessionId, taskId: props.target.taskId, revision: stopRevision, operation: 'stop' })
}
// A different window can retire the source view before our navigation reaches native.
watch(selectedOwner, owner => {
  if (owner || !returning.value) return
  if (!ancestorTarget && terminal.value?.task?.revision === returnRevision && terminal.value.task.operation === 'background') return
  ancestorTarget = undefined
  returning.value = false
  emit('returning', false)
  emit('pending', false)
})
watch(terminal, view => {
  const result = view?.task
  if (stopping.value && result?.revision === stopRevision && result.ownerId === props.target.ownerId && result.taskId === props.target.taskId && result.operation === 'stop' && result.status !== 'pending') {
    stopping.value = false; emit('pending', pending.value || returning.value)
    if (result.status === 'error') problem.value = result.problem ?? 'Agent could not be stopped'
  }
  const operation = ancestorTarget ? 'foreground' : 'background'
  if (!returning.value || result?.revision !== returnRevision || result.ownerId !== props.target.ownerId ||
    result.sessionId !== props.target.sessionId || result.taskId !== (ancestorTarget ?? props.target.taskId) ||
    result.operation !== operation || result.status === 'pending') return
  const selection = view?.state?.view
  const arrived = ancestorTarget
    ? selection?.kind === 'agent' && selection.taskId === ancestorTarget && result.view?.taskId === ancestorTarget
    : selection?.kind === 'main' && result.view?.taskId === null
  if (!(result.status === 'done' && arrived) && result.status !== 'error') return
  returning.value = false; emit('returning', false); emit('pending', false)
  if (result.status === 'error') problem.value = result.problem
  else if (!ancestorTarget) emit('returned')
  ancestorTarget = undefined
})
function decideCommand(decision: 'confirm' | 'cancel') {
  const input = state.value?.agentInput
  if (!uiMount.value || commandSending.value || input?.status !== 'confirmation' || !input.command) return
  commandFocusOwned = !!commandPanel.value?.contains(document.activeElement)
  commandSending.value = true; emit('pending', true); problem.value = undefined
  if (props.backgroundWorker && decision === 'confirm' && input.command.commandName === 'clear' && commandDraft)
    emit('confirm-background-clear', input.command.id, commandDraft.text)
  sendToThreads({ type: 'CLAUDE_UI_COMMAND_DECISION', ...identity(), revision: input.revision, commandId: input.command.id, decision })
}
watch(panelActive, (value, previous) => { if (previous && !value) void nextTick(() => { if (props.active) agentComposer.value?.focus() }) })
function rewind(action: ClaudeRewindAction) {
  const input = state.value?.agentInput
  if (!uiMount.value || input?.status !== 'panel' || input.panel?.commandName !== 'rewind') return
  const history = input.rewind?.snapshot
  if (props.backgroundWorker && commandDraft?.revision === input.revision && action.kind === 'row'
    && history?.stage === 'history' && history.revision === action.revision
    && history.rows.some(row => row.id === action.id && row.kind === 'previous_session'))
    emit('confirm-background-rewind', input.panel.id, commandDraft.text)
  sendToThreads({type:'CLAUDE_UI_COMMAND_PANEL',...identity(),revision:input.revision,panelId:input.panel.id,rewind:action})
}
function openRewindTerminal() {
  const input = state.value?.agentInput, worker = props.backgroundWorker, attachmentId = snapshot.value?.attachmentId
  const history = input?.rewind?.snapshot
  if (!props.active || props.approvalPending || props.panelDecisionPending || !worker || !attachmentId
    || rewindHandoff.value || input?.status !== 'panel' || input.panel?.commandName !== 'rewind'
    || input.rewind?.status === 'pending' || history && (history.stage !== 'history' || history.disabled)) return
  rewindHandoff.value = {panelId:input.panel.id, revision:input.revision, attachmentId, ownerId:worker.ownerId, problem:state.value?.agentProblem}
  if (history) rewind({kind:'cancel',revision:history.revision})
  else panelInput()
}
watch(() => [state.value?.agentInput, state.value?.agentProblem, snapshot.value?.attachmentId, props.backgroundWorker?.ownerId, props.active, props.approvalPending] as const,
  ([input, problem, attachmentId, ownerId, active, approvalPending]) => {
    const handoff = rewindHandoff.value
    if (!handoff) return
    if (!active || approvalPending || attachmentId !== handoff.attachmentId || ownerId !== handoff.ownerId || input?.revision !== handoff.revision) {
      rewindHandoff.value = undefined
      return
    }
    if (input.status === 'command_done' && input.decision === 'cancel') {
      rewindHandoff.value = undefined
      emit('open-background-terminal', handoff.ownerId)
    } else if (input.panel?.id !== handoff.panelId || problem !== handoff.problem) rewindHandoff.value = undefined
  })
watch(rewindHandoff, (handoff, _previous, cleanup) => {
  if (!handoff) return
  const timer = setTimeout(() => {
    if (rewindHandoff.value !== handoff) return
    rewindHandoff.value = undefined
    problem.value = 'Claude did not close Rewind. Your draft was kept.'
  }, 8000)
  cleanup(() => clearTimeout(timer))
})
function panelInput(text?: string) {
  const input = state.value?.agentInput
  if (uiMount.value && input?.status === 'panel' && input.panel) sendToThreads({ type: 'CLAUDE_UI_COMMAND_PANEL', ...identity(), revision: input.revision, panelId: input.panel.id, ...(text !== undefined ? { text } : {}) })
}
function settingsOperation(action: import('#features/code/common/native-settings.ts').ClaudeSettingsOperation) {
  settings({ requestId: crypto.randomUUID(), action })
}
function settings(request: import('#features/code/common/native-settings.ts').ClaudeSettingsRequest) {
  const input = state.value?.agentInput
  if (uiMount.value && input?.status === 'panel' && input.panel) sendToThreads({type:'CLAUDE_UI_SETTINGS',...identity(),revision:input.revision,panelId:input.panel.id,...request})
}
function panelResize(size: import('#features/code/common/native-terminal.ts').ClaudeNativeTerminalSize) {
  const ownerId = selectedOwner.value?.ownerId
  if (panelActive.value && ownerId) sendToThreads({ type: 'CLAUDE_TERMINAL_RESIZE', ...terminalIdentity(), ownerId, ...size })
}
watch(commandActive, value => emit('pending', value || pending.value || returning.value || stopping.value))
function escape(event: KeyboardEvent) {
  if (props.panelDecisionPending || event.isComposing || event.keyCode === 229 || event.defaultPrevented || pending.value) return
  event.preventDefault()
  event.stopPropagation()
  if (commandActive.value) decideCommand('cancel')
  else returnToParent()
}
function press(actionId: string, href?: string) { if (uiMount.value) sendToThreads({ type: 'CLAUDE_UI_PRESS', ...identity(), actionId, ...(href ? { href } : {}) }) }
provide(claudeTranscriptLayout, event => { if (uiMount.value) sendToThreads({ type: 'CLAUDE_UI_TRANSCRIPT_LAYOUT', ...identity(), ...event }) })
function field(value: ClaudeUiFieldEvent) { if (uiMount.value) sendToThreads({ type: 'CLAUDE_UI_FIELD', ...identity(), ...value }) }
function scroll(value: ClaudeUiScrollEvent) { if (uiMount.value) sendToThreads({ type: 'CLAUDE_UI_SCROLL', ...identity(), ...value }) }
function notice(value: ClaudeUiNoticeEvent) { if (uiMount.value) sendToThreads({ type: 'CLAUDE_UI_NOTICE', ...identity(), ...value }) }
function focus(value: ClaudeUiFocusEvent) {
  const attachmentId = snapshot.value?.attachmentId
  if (uiMount.value && attachmentId) sendToThreads({ type: 'CLAUDE_UI_FOCUS', ...identity(), attachmentId, ...value })
}
function edit(value: ClaudePromptEdit, attachmentId: string) { if (uiMount.value) sendToThreads({ type: 'CLAUDE_PROMPT_EDIT', ...identity(), attachmentId, ...value }) }
function complete(value: ClaudePromptCompletionRequest, attachmentId: string) { if (uiMount.value) sendToThreads({ type: 'CLAUDE_PROMPT_AUTOCOMPLETE', ...identity(), attachmentId, ...value }) }
function host(value: ClaudePromptHostResponse) { if (uiMount.value) sendToThreads({ type: 'CLAUDE_PROMPT_HOST_RESPONSE', ...identity(), ...value }) }
provide(claudeClientInput, (id, event) => {
  if (props.active && selectedOwner.value && uiMount.value) sendToThreads({ type: 'CLAUDE_UI_CLIENT', ...identity(), id, sequence: ++clientSequence, event })
})
provide(claudeClientReturnFocus, returnPaneFocus)
const pane = computed(() => props.active && selectedOwner.value && !props.approvalPending && !props.panelDecisionPending
  && !panelActive.value && !outputActive.value && !commandActive.value ? state.value?.panes : undefined)
function operatePane(event: ClaudeUiPaneEvent) {
  if (pane.value && uiMount.value) sendToThreads({ type: 'CLAUDE_UI_PANE', ...identity(), ...event })
}
function reportPaneFocus(event: ClaudeUiFocusEvent) {
  paneFocusRevision = event.revision
  focus(event)
}
function returnPaneFocus() {
  if (!props.active || !selectedOwner.value || props.approvalPending || props.panelDecisionPending || !document.hasFocus()) return
  if (canFocusInput.value && !panelActive.value && !commandActive.value) agentComposer.value?.focus()
  else transcriptViewport.value?.focus({ preventScroll: true })
}
function canGrantPaneFocus() {
  return !!agentComposer.value?.canGrantPaneFocus() && !document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')
}
watch(() => pane.value?.focusRequest?.revision, () => {
  const offer = pane.value?.focusRequest
  if (!offer || !document.hasFocus()) return
  paneFocusGrant.value = canGrantPaneFocus() ? offer.id : null
  operatePane({ kind: 'focus', id: paneFocusGrant.value, requestRevision: offer.revision })
})
watch(() => state.value?.panes?.roster.shown_id, (id, previous) => {
  if (id || !previous || !props.active || !selectedOwner.value || !selectionRoot.value?.contains(document.activeElement)) return
  if (document.activeElement?.closest('[data-native-pane-panel]')) void nextTick(returnPaneFocus)
})
watch(() => pane.value?.roster.focused_id, id => {
  if (!id && !pane.value?.focusRequest) paneFocusGrant.value = null
})
onMounted(() => {
  window.addEventListener('blur', nativeActionKey.cancel)
  window.addEventListener('focus', renew)
  window.addEventListener('blur', renew)
  if (props.backgroundWorker) selectionRoot.value?.focus({preventScroll: true})
})
onBeforeUnmount(() => { window.removeEventListener('blur', nativeActionKey.cancel); window.removeEventListener('focus', renew); window.removeEventListener('blur', renew); detach(); if (!props.backgroundWorker) unmountView('CLAUDE_TERMINAL_UNMOUNT', terminalIdentity()); emit('pending', false); emit('returning', false) })
</script>

<style scoped>
.native-agent-view { container-type: size; container-name: claude-agent-pane; }
/* Expanded details and the draft scroll independently when they share the pane with the transcript. */
.native-agent-details[open] { flex-shrink: 1; min-height: 1.5rem; }
/* Compact the assigned pane, including a short split inside a tall window. */
@container claude-agent-pane (max-height: 24rem) {
  .native-agent-view > header { padding-top: .25rem; padding-bottom: .5rem; margin-bottom: .25rem; }
  .native-agent-eyebrow { display: none; }
  .native-agent-view > header > div:first-child { display: flex; align-items: center; gap: .5rem; flex-wrap: wrap; }
  .native-agent-view > header > div:first-child > p { margin-top: 0; }
  .native-agent-view > details { margin-bottom: 0; }
  .native-agent-view--background > .native-agent-command-panel { margin-bottom: .25rem; }
  .native-agent-view--background > :deep(.native-agent-command-panel > :is(header, footer)) { padding-block: .375rem; }
  .native-agent-view--background > :deep(.native-agent-command-panel > nav) { padding-block: .25rem; }
  .native-agent-view--background > :deep(.native-agent-command-panel > [tabindex="0"]) { padding-block: .5rem; }
  .native-agent-view--background > :deep(.native-agent-command-panel .native-settings-description) { display: none; }
  /* Leave room for the speaker label and one complete message line in a short split. */
  .native-agent-messages { min-height: clamp(0px, calc(100cqh - 10rem), 4rem); }
  .native-agent-details[open] ~ .native-agent-messages {
    min-height: clamp(0px, calc(100cqh - 13rem), 6.5rem);
  }
  .native-agent-view:has(> .native-agent-confirmation) > .native-agent-messages { min-height: 0; }
}
@container claude-agent-pane (max-height: 18rem) {
  .native-agent-messages > [role="region"] { padding-block: .25rem; }
}
/* Use a compact heading so open warning details leave room for the status and Send. */
.native-agent-view:has(> [data-native-managed-settings][open]) > header {
  padding-block: 0 .25rem;
  margin-bottom: 0;
}
.native-agent-view:has(> [data-native-managed-settings][open]) .native-agent-eyebrow { display: none; }
.native-agent-view:has(> [data-native-managed-settings][open]) > header > div:first-child {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: .5rem;
}
.native-agent-view:has(> [data-native-managed-settings][open]) > header > div:first-child > p { margin-top: 0; }
/* Keep the transcript and composer inside the pane when warning details are open. */
.native-agent-view > :deep([data-native-managed-settings][open]) { margin-block: .25rem 0; }
.native-agent-view:has(> [data-native-managed-settings][open]) {
  overflow-y: auto;
  overscroll-behavior: contain;
}
.native-agent-view:has(> [data-native-managed-settings][open]) > .native-agent-messages {
  min-height: 3rem;
}
.native-agent-view:has(> [data-native-managed-settings][open]) > .native-agent-messages > [role="region"] {
  padding-block: .25rem;
}
.native-agent-view:has(> [data-native-managed-settings][open]) > :deep(.native-agent-composer) {
  margin-bottom: 0;
}
/* A compact split has to fit the inline pane, a readable history row, and the Send row above navigation. */
.native-agent-view--inline-pane {
  overflow-y: auto;
  overscroll-behavior: contain;
}
.native-agent-view--inline-pane > .native-agent-messages { min-height: 2rem; }
.native-agent-view--inline-pane > :deep(.native-agent-composer) { margin-bottom: .25rem; }
/* Expanded tools reserve their draft and Send rows. Let the transcript use the space left in the pane. */
.native-agent-view:has(.native-agent-composer--tools) {
  overflow-y: auto;
  overscroll-behavior: contain;
}
.native-agent-view:has(.native-agent-composer--tools) > .native-agent-messages {
  flex-basis: 6.5rem;
  min-height: 0;
}
</style>
