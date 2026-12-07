<template>
  <div ref="root" class="background-native-composer" :class="{ 'flex-col': terminalRewindDraftRetained }" @keydown.capture="event => actionKey(event, root ?? null)" @focusout="event => actionKey.leave(event, root ?? null)">
    <NativeBackgroundApproval v-if="state?.approval" :key="state.approval.id" :frame="state.approval" :disabled="disabled" @answer="answerApproval" @leave="leaveApproval" @open-native="openApproval" />
    <NativeQuestionDrawing v-else-if="state?.question" :key="state.question.messageId" :frame="state.question" :disabled="disabled || !!state.question.pending" :error="state.question.problem" cancel-label="Back to parent notes" can-reject can-clarify @reject="rejectQuestion"
      @press="press" @field="field" @started="started" @respond="answer" @pause="leaveQuestion"
      :can-open-native-editor="active !== false" @open-native-editor="openQuestion" />
    <NativeRewindPanel v-else-if="rewindPanel" :key="rewindPanel.panel?.id" :state="rewindPanel.rewind"
      can-resume-previous :can-open-terminal="active !== false && !disabled" :opening-terminal="!!terminalHandoff"
      @action="runRewindAction" @dismiss="dismissRewind" @open-terminal="handoffRewind" />
    <div v-if="terminalRewindDraftRetained" class="flex shrink-0 flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
      <p role="status" class="min-w-0 text-neutral-300">Claude restored a draft in the terminal.</p>
      <button type="button" :disabled="active === false || disabled"
        class="rounded border border-white/15 px-2 py-1 text-white hover:bg-white/10 disabled:opacity-50" @click="openRecalledDraft">Open terminal</button>
    </div>
    <NativeAgentComposer v-show="!state?.question && !state?.approval && !rewindPanel" :thread-id="threadId" audience="background" :draft="draft" :draft-snapshot="draftSnapshot" :operation-pending="disabled || !!openingRewind || !!(stageMedia && (attachmentsLoading || imageTransferPending))" :disabled="!attachment?.attachmentId || !['live', 'rendering'].includes(state?.status ?? '')"
      :mount-id="mountId" :attachment-id="attachment?.attachmentId" :prompt-revision="attachment?.promptRevision" :prompt="attachment?.prompt"
      :host-request="attachment?.promptHostRequest" :completions="attachment?.completions" :completion-revision="attachment?.completionRevision" :focus="attachment?.focus" :ui="state" :has-attachments="pendingImages.length > 0" :take-images="stageMedia && !attachmentsLoading ? captureTransferredImages : undefined"
      :submit-label="pendingImages.length ? 'Open terminal with draft' : rewindDraft ? 'Review Rewind' : undefined"  :send="submit"
      @leave="emit('leave')" @draft="emit('draft', $event)" @draft-snapshot="emit('draft-snapshot', $event)" @edit="edit" @complete="complete" @host="host" @press="press" @field="field" @scroll="scroll" @notice="notice" @focus-report="focus">
      <template v-if="pendingImages.length || imageTransferPending || imageTransferProblem" #attachments>
        <p v-if="imageTransferPending" role="status" class="mb-2 text-xs text-neutral-300">Preparing images…</p>
        <p v-if="imageTransferProblem" role="alert" class="mb-2 text-xs text-red-300">{{ imageTransferProblem }}</p>
        <ul v-if="pendingImages.length" aria-label="Draft images" class="mb-2 flex gap-2 overflow-x-auto">
          <li v-for="(image, index) in pendingImages" :key="index" class="relative shrink-0" :title="image.name">
            <img :src="image.dataUrl" :alt="image.name" class="size-12 rounded border border-white/15 object-contain" />
            <button type="button" :disabled="mediaPending" :aria-label="`Remove ${image.name}`" class="absolute right-0 top-0 rounded bg-neutral-950/90 px-1 leading-none text-white" @click="removeImage(index)">×</button>
          </li>
        </ul>
      </template>
    </NativeAgentComposer>
    <div v-if="rewindProblem && !state?.approval && !state?.question" class="flex items-center gap-2 px-3 py-2 text-xs">
      <p role="alert" class="min-w-0 text-red-300">{{ rewindProblem }}</p>
      <button v-if="!rewindPanel && rewindDraft && active !== false && !disabled" type="button"
        class="shrink-0 rounded border border-white/15 px-2 py-1 text-white hover:bg-white/10" @click="emit('open-native')">Open terminal</button>
    </div>
    <p v-if="state?.status === 'error'" role="alert" class="text-xs text-red-300">{{ state.message }}</p>
  </div>
</template>
<script setup lang="ts">
import {computed, nextTick, onBeforeUnmount, onMounted, provide, ref, watch} from 'vue'
import {useState, useSurface} from '@apackdev/sdk/fe'
import NativeBackgroundApproval from './NativeBackgroundApproval.vue'
import type {ClaudeUiApprovalAnswer} from '#features/code/common/native-approval.ts'
import NativeQuestionDrawing from './NativeQuestionDrawing.vue'
import type {ClaudeQuestionAnswer} from '#features/code/common/native-question.ts'
import NativeAgentComposer from './NativeAgentComposer.vue'
import NativeRewindPanel from './NativeRewindPanel.vue'
import { isClaudeRewindCommand, type ClaudeRewindAction } from '#features/code/common/native-rewind.ts'
import {provideClaudeUiSelection} from './native-ui-selection.ts'
import {provideClaudeHoverGroups} from './native-ui-hover.ts'
import {claudeTranscriptLayout} from './native-transcript-layout.ts'
import {queueClaudeUiRetirement, useClaudeViewUnmount} from './native-ui-retirement.ts'
import {createClaudeActionKeyHandler} from './native-action-keys.ts'
import type {ClaudeAgentComposerSubmitResult} from './native-submit.ts'
import type {ClaudeAgentDraftSnapshot} from './native-agent-draft.ts'
import type {ClaudeBackgroundUiTarget, ClaudeBackgroundQuestionTarget} from '#features/code/common/native-background.ts'
import type {ClaudePromptEdit, ClaudePromptCompletionRequest, ClaudePromptHostResponse, ClaudeUiFieldEvent, ClaudeUiScrollEvent, ClaudeUiFocusEvent, ClaudeUiNoticeEvent} from '#generated/types.ts'
import {useAttachments} from './composables/useAttachments.ts'
import type {ImageReference} from '#generated/types.ts'
import type {ThreadsState} from '../state.ts'
const props = defineProps<{threadId: string; target: ClaudeBackgroundUiTarget; active?: boolean; terminalAttached?: boolean; draft: string; draftSnapshot?: ClaudeAgentDraftSnapshot; disabled: boolean; captureMediaCaption?(text: string): () => void; stageMedia?(worker: ClaudeBackgroundUiTarget, text: string, images: ImageReference[]): Promise<void>; send(text: string): Promise<ClaudeAgentComposerSubmitResult>}>()
const emit = defineEmits<{leave: []; 'open-native': [question?: ClaudeBackgroundQuestionTarget]; draft: [text: string]; 'draft-snapshot': [snapshot: ClaudeAgentDraftSnapshot]}>()
const actor: ThreadsState = useSurface(), root = ref<HTMLElement>(), mountId = ref<string>()
const { state: threads, send: sendToThreads } = useState(actor)
const unmountView = useClaudeViewUnmount(actor, sendToThreads)
const context = computed(() => threads.value.data)
const attachment = computed(() => mountId.value ? context.value.nativeUiViews[mountId.value] : undefined)
const state = computed(() => attachment.value?.state)
const rewindDraft = computed(() => isClaudeRewindCommand(props.draft))
const rewindInput = computed(() => state.value?.agentInput)
const rewindPanel = computed(() => {
  const input = rewindInput.value
  return input?.status === 'panel' && input.panel?.commandName === 'rewind' ? input : undefined
})
const mediaPending = ref(false)
const { pendingImages, attachmentsLoading, captureTransferredImages, imageTransferPending, imageTransferProblem, captureAttachments, removeImage } = useAttachments(
  () => JSON.stringify([props.threadId, props.target.parentSessionId, props.target.jobSessionId]), 'background-reply-attachments',
)
const openingRewind = ref<number>()
const terminalHandoff = ref<{revision: number; panelId: string}>()
const rewindProblem = ref<string>()
let commandRevision = 0, commandDraft: string | undefined
const handledTerminalDraft = ref<number>()
const terminalRewindDraftRetained = computed(() => {
  const input = rewindInput.value
  return attachment.value?.attachmentId && ['live', 'rendering'].includes(state.value?.status ?? '')
    && !state.value?.approval && !state.value?.question && input?.revision === commandRevision
    && input.revision !== handledTerminalDraft.value && input.status === 'command_done'
    && input.decision === 'confirm' && input.terminalRewindDraftRetained
})
function openRecalledDraft() {
  if (!terminalRewindDraftRetained.value || props.active === false || props.disabled) return
  handledTerminalDraft.value = commandRevision
  emit('open-native')
}
const selection = provideClaudeUiSelection(() => root.value ?? null)
watch(() => attachment.value?.attachmentId, selection.clear)
provideClaudeHoverGroups(() => mountId.value && attachment.value?.attachmentId && ['live', 'rendering'].includes(state.value?.status ?? '')
  ? JSON.stringify([props.threadId, mountId.value, attachment.value.attachmentId, props.target.ownerId]) : undefined)
const identity = () => ({threadId: props.threadId, mountId: mountId.value!})
let heartbeat: ReturnType<typeof setInterval> | undefined
function renew() { if (mountId.value) sendToThreads({type: 'CLAUDE_UI_MOUNT', ...identity(), promptFocused: props.active !== false && !state.value?.question && !state.value?.approval && !rewindPanel.value && document.hasFocus(), backgroundView: {...props.target}}) }
watch([() => props.active, () => !!state.value?.question, () => !!state.value?.approval, () => !!rewindPanel.value], renew)
async function submit(text: string): Promise<ClaudeAgentComposerSubmitResult> {
  if (pendingImages.value.length) {
    const stage = props.stageMedia, worker = {...props.target}, threadId = props.threadId
    const available = () => props.active !== false && !props.disabled && !state.value?.approval && !state.value?.question
      && props.threadId === threadId && props.target.ownerId === worker.ownerId
      && props.target.sessionId === worker.sessionId && props.target.jobSessionId === worker.jobSessionId
      && props.target.pid === worker.pid && props.target.processStart === worker.processStart
    if (!stage || mediaPending.value || !available()) {
      throw Error('Background images need the original session terminal. Your draft was kept.')
    }
    const capture = captureAttachments(), clearCaption = props.captureMediaCaption?.(text)
    mediaPending.value = true
    try {
      const references = await capture.collect(threadId)
      if (!references?.images?.length || !available())
        throw Error('The background session changed. Your draft was kept.')
      await stage(worker, text, references.images)
      capture.clear()
      clearCaption?.()
      return {draftRetained:true}
    } finally { mediaPending.value = false }
  }
  if (!isClaudeRewindCommand(text)) return props.send(text)
  const attachmentId = attachment.value?.attachmentId
  if (!mountId.value || !attachmentId || props.active === false || props.disabled
    || state.value?.approval || state.value?.question || rewindPanel.value || openingRewind.value)
    throw Error('Background input changed. Refresh and try again.')
  const revision = Math.max(commandRevision, rewindInput.value?.revision ?? 0) + 1
  commandRevision = revision
  commandDraft = props.draft
  openingRewind.value = revision
  rewindProblem.value = undefined
  sendToThreads({type:'CLAUDE_UI_BACKGROUND_REWIND',...identity(),attachmentId,revision})
  return {draftRetained:true}
}
function sendRewindPanel(action?: ClaudeRewindAction) {
  const panel = rewindPanel.value
  if (!mountId.value || !panel?.panel || props.active === false || props.disabled
    || state.value?.question || state.value?.approval) return
  sendToThreads({type:'CLAUDE_UI_COMMAND_PANEL',...identity(),revision:panel.revision,panelId:panel.panel.id,
    ...(action && {rewind:action})})
}
function runRewindAction(action: ClaudeRewindAction) {
  if (!terminalHandoff.value) sendRewindPanel(action)
}
function dismissRewind() { if (!terminalHandoff.value) sendRewindPanel() }
function handoffRewind() {
  const panel = rewindPanel.value, history = panel?.rewind?.snapshot
  if (!panel?.panel || terminalHandoff.value || props.active === false || props.disabled
    || panel.rewind?.status === 'pending' || history && (history.stage !== 'history' || history.disabled)) return
  terminalHandoff.value = {revision:panel.revision,panelId:panel.panel.id}
  sendRewindPanel(history ? {kind:'cancel',revision:history.revision} : undefined)
}
async function adoptRecalledDraft(input: NonNullable<typeof rewindInput.value>) {
  const recalled = input.recalledRewindDraft, mounted = mountId.value
  const previous = commandDraft
  commandDraft = undefined
  if (!recalled || !mounted || props.active === false || props.draft !== previous) return
  emit('draft', recalled.text)
  await nextTick()
  if (mountId.value === mounted && props.draft === recalled.text) sendToThreads({
    type:'CLAUDE_UI_COMMAND_PANEL',...identity(),revision:input.revision,panelId:recalled.panelId,rewindDraftAdopted:true,
  })
}
watch(rewindInput, input => {
  if (input && input.revision === commandRevision) {
    if (input.status === 'command_done' && input.decision === 'confirm') void adoptRecalledDraft(input)
    if (input.status !== 'pending') openingRewind.value = undefined
    if (input.status === 'error') rewindProblem.value = input.problem
  }
  const handoff = terminalHandoff.value
  if (!handoff) return
  if (input?.revision === handoff.revision && input.status === 'command_done' && input.decision === 'cancel') {
    terminalHandoff.value = undefined
    if (props.active !== false && !props.disabled && !state.value?.approval && !state.value?.question) emit('open-native')
  } else if (input?.revision !== handoff.revision || input.panel?.id !== handoff.panelId) terminalHandoff.value = undefined
})
watch([openingRewind, terminalHandoff], ([opening, handoff], _previous, cleanup) => {
  if (!opening && !handoff) return
  const timer = setTimeout(() => {
    openingRewind.value = undefined
    terminalHandoff.value = undefined
    rewindProblem.value = opening ? 'Claude did not open Rewind in time. Your draft was kept.' : 'Claude did not close Rewind. Your draft was kept.'
  }, opening ? 12000 : 8000)
  cleanup(() => clearTimeout(timer))
})
watch(rewindDraft, value => { if (!value) rewindProblem.value = undefined })
function detach() {
  if (heartbeat) clearInterval(heartbeat); heartbeat = undefined
  if (mountId.value) {
    const snapshot = actor.getSnapshot(), resumeKey = snapshot.context.nativeUiViews[mountId.value]?.resumeKey
    if (resumeKey) queueClaudeUiRetirement({...identity(), resumeKey})
    unmountView('CLAUDE_UI_UNMOUNT', identity())
  }
  mountId.value = undefined
  commandDraft = undefined
  openingRewind.value = undefined
  terminalHandoff.value = undefined
  rewindProblem.value = undefined
}
watch([() => JSON.stringify([props.threadId, props.target]), () => props.terminalAttached], ([, attached]) => {
  detach()
  // The backend drops edits while raw input owns the worker. Return with a fresh binding.
  if (attached) return
  mountId.value = crypto.randomUUID()
  renew()
  heartbeat = setInterval(renew, 10000)
}, {immediate: true})
const actionKey = createClaudeActionKeyHandler(() => ({
  scope: props.active !== false && !props.disabled && attachment.value?.attachmentId ? `${mountId.value}:${attachment.value.attachmentId}` : undefined,
  keys: state.value?.actionKeys, result: attachment.value?.actionKeyResult,
}), request => {
  const attachmentId = attachment.value?.attachmentId
  if (mountId.value && attachmentId) sendToThreads({type: 'CLAUDE_UI_KEY', ...identity(), attachmentId, ...request})
})
let draftRevision = 0
function started(token: string, rendered: import('#features/code/be/services/claude-code/ui-presentation.ts').ClaudeUiQuestionAnswerIdentity) {
  const question = state.value?.question
  if (question?.messageId === rendered.messageId && token) field({actionId: question.draftActionId, kind: 'change', revision: ++draftRevision, value: token})
}
function answerApproval(frameId: string, answer: ClaudeUiApprovalAnswer) {
  const frame = state.value?.approval
  if (mountId.value && frame?.id === frameId) sendToThreads({type: 'CLAUDE_UI_APPROVAL_ANSWER', ...identity(), frameId: frame.id, answer})
}
function answer(value: ClaudeQuestionAnswer, identity: import('#features/code/be/services/claude-code/ui-presentation.ts').ClaudeUiQuestionAnswerIdentity, decision?: 'clarify', images?: import('#features/code/common/native-question.ts').ClaudeQuestionImage[]) {
  const question = state.value?.question
  if (mountId.value && question?.messageId === identity.messageId) sendToThreads({type: 'CLAUDE_UI_QUESTION_ANSWER', threadId: props.threadId, mountId: mountId.value, messageId: identity.messageId, token: identity.token, answer: value, ...(decision ? { decision } : {}), ...(images ? { images } : {})})
}
function openQuestion(rendered: import('#features/code/be/services/claude-code/ui-presentation.ts').ClaudeUiQuestionAnswerIdentity) {
  const question = state.value?.question
  if (props.active === false || props.disabled || !question || question.pending || !question.presentation?.vimMode
    || question.messageId !== rendered.messageId || question.token !== rendered.token) return
  emit('open-native', { worker: props.target, id: question.id, revision: question.revision })
}
function leaveApproval(frameId: string) { if (state.value?.approval?.id === frameId) emit('leave') }
function openApproval(frameId: string) { if (state.value?.approval?.id === frameId) emit('open-native') }
function rejectQuestion(identity: import('#features/code/be/services/claude-code/ui-presentation.ts').ClaudeUiQuestionAnswerIdentity) {
  if(mountId.value&&state.value?.question?.messageId===identity.messageId)sendToThreads({type:'CLAUDE_UI_QUESTION_REJECT',threadId:props.threadId,mountId:mountId.value,messageId:identity.messageId,token:identity.token})
}
function leaveQuestion(rendered: import('#features/code/be/services/claude-code/ui-presentation.ts').ClaudeUiQuestionAnswerIdentity) { if (state.value?.question?.messageId === rendered.messageId) emit('leave') }
function press(actionId: string, href?: string) { if (mountId.value) sendToThreads({type: 'CLAUDE_UI_PRESS', ...identity(), actionId, ...(href ? {href} : {})}) }
function field(value: ClaudeUiFieldEvent) { if (mountId.value) sendToThreads({type: 'CLAUDE_UI_FIELD', ...identity(), ...value}) }
function scroll(value: ClaudeUiScrollEvent) { if (mountId.value) sendToThreads({type: 'CLAUDE_UI_SCROLL', ...identity(), ...value}) }
function notice(value: ClaudeUiNoticeEvent) { if (mountId.value) sendToThreads({type: 'CLAUDE_UI_NOTICE', ...identity(), ...value}) }
function focus(value: ClaudeUiFocusEvent) {
  const attachmentId = attachment.value?.attachmentId
  if (mountId.value && attachmentId) sendToThreads({ type: 'CLAUDE_UI_FOCUS', ...identity(), attachmentId, ...value })
}
function edit(value: ClaudePromptEdit, attachmentId: string) { if (mountId.value) sendToThreads({type: 'CLAUDE_PROMPT_EDIT', ...identity(), attachmentId, ...value}) }
function complete(value: ClaudePromptCompletionRequest, attachmentId: string) { if (mountId.value) sendToThreads({type: 'CLAUDE_PROMPT_AUTOCOMPLETE', ...identity(), attachmentId, ...value}) }
function host(value: ClaudePromptHostResponse) { if (mountId.value) sendToThreads({type: 'CLAUDE_PROMPT_HOST_RESPONSE', ...identity(), ...value}) }
provide(claudeTranscriptLayout, event => { if (mountId.value) sendToThreads({type: 'CLAUDE_UI_TRANSCRIPT_LAYOUT', ...identity(), ...event}) })
onMounted(() => { window.addEventListener('focus', renew); window.addEventListener('blur', renew) })
onBeforeUnmount(() => { window.removeEventListener('focus', renew); window.removeEventListener('blur', renew); detach() })
</script>
<style scoped>
.background-native-composer {display:flex;flex:1;min-height:0;min-width:0;--agent-available-height:100%;--agent-composer-history-reserve:0px}
.background-native-composer > :deep(.question-drawing),
.background-native-composer > :deep([aria-label="Claude Code Rewind"]) {flex:1;min-width:0;width:100%}
.background-native-composer :deep(.native-agent-composer) {flex:1;min-height:7rem;margin:0;max-height:min(24rem,100%)}
@media (max-width:720px), (max-height:700px) {
  .background-native-composer :deep(.native-question-panel .option) {padding-block:6px}
}
</style>
