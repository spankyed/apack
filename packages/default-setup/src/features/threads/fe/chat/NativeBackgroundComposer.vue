<template>
  <div ref="root" class="background-native-composer" @keydown.capture="event => actionKey(event, root ?? null)" @focusout="event => actionKey.leave(event, root ?? null)">
    <NativeBackgroundApproval v-if="state?.approval" :key="state.approval.id" :frame="state.approval" :disabled="disabled" @answer="answerApproval" @leave="leaveApproval" @open-native="openApproval" />
    <NativeQuestionDrawing v-else-if="state?.question" :key="state.question.messageId" :frame="state.question" :disabled="disabled || !!state.question.pending" :error="state.question.problem" cancel-label="Back to parent notes" can-reject can-clarify @reject="rejectQuestion"
      @press="press" @field="field" @started="started" @respond="answer" @pause="leaveQuestion"
      :can-open-native-editor="active !== false" @open-native-editor="openQuestion" />
    <NativeAgentComposer v-show="!state?.question && !state?.approval" :thread-id="threadId" audience="background" :draft="draft" :draft-snapshot="draftSnapshot" :operation-pending="disabled" :disabled="!attachment?.attachmentId || !['live', 'rendering'].includes(state?.status ?? '')"
      :mount-id="mountId" :attachment-id="attachment?.attachmentId" :prompt-revision="attachment?.promptRevision" :prompt="attachment?.prompt"
      :host-request="attachment?.promptHostRequest" :completions="attachment?.completions" :completion-revision="attachment?.completionRevision" :focus="attachment?.focus" :ui="state" :submit-label="submitLabel" :send="send"
      @leave="emit('leave')" @draft="emit('draft', $event)" @draft-snapshot="emit('draft-snapshot', $event)" @edit="edit" @complete="complete" @host="host" @press="press" @field="field" @scroll="scroll" @notice="notice" @focus-report="focus" />
    <p v-if="state?.status === 'error'" role="alert" class="text-xs text-red-300">{{ state.message }}</p>
  </div>
</template>
<script setup lang="ts">
import {computed, onBeforeUnmount, onMounted, provide, ref, watch} from 'vue'
import {useState, useSurface} from '@apackdev/sdk/fe'
import NativeBackgroundApproval from './NativeBackgroundApproval.vue'
import type {ClaudeUiApprovalAnswer} from '#features/code/common/native-approval.ts'
import NativeQuestionDrawing from './NativeQuestionDrawing.vue'
import type {ClaudeQuestionAnswer} from '#features/code/common/native-question.ts'
import NativeAgentComposer from './NativeAgentComposer.vue'
import {provideClaudeUiSelection} from './native-ui-selection.ts'
import {provideClaudeHoverGroups} from './native-ui-hover.ts'
import {claudeTranscriptLayout} from './native-transcript-layout.ts'
import {queueClaudeUiRetirement, useClaudeViewUnmount} from './native-ui-retirement.ts'
import {createClaudeActionKeyHandler} from './native-action-keys.ts'
import type {ClaudeAgentComposerSubmitResult} from './native-submit.ts'
import type {ClaudeAgentDraftSnapshot} from './native-agent-draft.ts'
import type {ClaudeBackgroundUiTarget, ClaudeBackgroundQuestionTarget} from '#features/code/common/native-background.ts'
import type {ClaudePromptEdit, ClaudePromptCompletionRequest, ClaudePromptHostResponse, ClaudeUiFieldEvent, ClaudeUiScrollEvent, ClaudeUiFocusEvent, ClaudeUiNoticeEvent} from '#generated/types.ts'
import type {ThreadsState} from '../state.ts'
const props = defineProps<{threadId: string; target: ClaudeBackgroundUiTarget; active?: boolean; draft: string; draftSnapshot?: ClaudeAgentDraftSnapshot; disabled: boolean; submitLabel?: string; send(text: string): Promise<ClaudeAgentComposerSubmitResult>}>()
const emit = defineEmits<{leave: []; 'open-native': [question?: ClaudeBackgroundQuestionTarget]; draft: [text: string]; 'draft-snapshot': [snapshot: ClaudeAgentDraftSnapshot]}>()
const actor: ThreadsState = useSurface(), root = ref<HTMLElement>(), mountId = ref<string>()
const { state: threads, send: sendToThreads } = useState(actor)
const unmountView = useClaudeViewUnmount(actor, sendToThreads)
const context = computed(() => threads.value.data)
const attachment = computed(() => mountId.value ? context.value.nativeUiViews[mountId.value] : undefined)
const state = computed(() => attachment.value?.state)
const selection = provideClaudeUiSelection(() => root.value ?? null)
watch(() => attachment.value?.attachmentId, selection.clear)
provideClaudeHoverGroups(() => mountId.value && attachment.value?.attachmentId && ['live', 'rendering'].includes(state.value?.status ?? '')
  ? JSON.stringify([props.threadId, mountId.value, attachment.value.attachmentId, props.target.ownerId]) : undefined)
const identity = () => ({threadId: props.threadId, mountId: mountId.value!})
let heartbeat: ReturnType<typeof setInterval> | undefined
function renew() { if (mountId.value) sendToThreads({type: 'CLAUDE_UI_MOUNT', ...identity(), promptFocused: props.active !== false && !state.value?.question && !state.value?.approval && document.hasFocus(), backgroundView: {...props.target}}) }
watch([() => props.active, () => !!state.value?.question, () => !!state.value?.approval], renew)
function detach() {
  if (heartbeat) clearInterval(heartbeat); heartbeat = undefined
  if (mountId.value) {
    const snapshot = actor.getSnapshot(), resumeKey = snapshot.context.nativeUiViews[mountId.value]?.resumeKey
    if (resumeKey) queueClaudeUiRetirement({...identity(), resumeKey})
    unmountView('CLAUDE_UI_UNMOUNT', identity())
  }
  mountId.value = undefined
}
watch(() => JSON.stringify([props.threadId, props.target]), () => {
  detach(); mountId.value = crypto.randomUUID(); renew(); heartbeat = setInterval(renew, 10000)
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
.background-native-composer > :deep(.question-drawing) {flex:1;min-width:0;width:100%}
.background-native-composer :deep(.native-agent-composer) {flex:1;min-height:7rem;margin:0;max-height:min(24rem,100%)}
@media (max-width:720px), (max-height:700px) {
  .background-native-composer :deep(.native-question-panel .option) {padding-block:6px}
}
</style>
