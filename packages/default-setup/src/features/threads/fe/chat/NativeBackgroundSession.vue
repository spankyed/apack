<template>
  <section v-for="panel in panels" :key="panel.key" ref="panelElements" tabindex="-1" aria-label="Background Claude session" data-background-status-focus :aria-busy="panel.pending" class="background-session" :class="{ 'background-session--composing': replyComposing, 'background-session--agent': viewingAgent && !attached }">
    <header class="background-session__heading">
      <div class="background-session__body">
        <h3 :title="panel.session?.name || 'Background session'">{{ panel.session?.name || 'Background session' }}</h3>
        <p role="status">{{ panel.label }}</p>
      </div>
      <div class="background-session__controls">
        <button v-if="canReply && !attached && !viewingAgent && panel.session?.pid && ['working','blocked'].includes(panel.session.state)" type="button" :aria-label="requestLabel" :title="requestLabel" :aria-expanded="replyOpen" :disabled="panel.pending" @click="replyOpen = !replyOpen"><MessageSquare aria-hidden="true" /><span class="background-session__control-label">{{ requestLabel }}</span></button>
        <button v-if="panel.desktop && panel.turn && !panel.turn.cancelled" type="button" aria-label="Interrupt response" title="Interrupt response" :disabled="panel.pending" @click="operate(panel.target, {operation: 'interrupt', target: panel.desktop, turnId: panel.turn.id})"><Pause aria-hidden="true" /><span class="background-session__control-label">Interrupt response</span></button>
        <button v-if="panel.session" type="button" aria-label="Open session" title="Open session" :disabled="panel.pending || attached || agentState?.status === 'pending'" @click="openSession(panel.target, panel.session.id)"><Terminal aria-hidden="true" /><span class="background-session__control-label">Open session</span></button>
        <button type="button" aria-label="Refresh status" data-background-status-focus title="Refresh status" :disabled="panel.pending" @click="operate(panel.target, { operation: 'refresh' })"><RefreshCw aria-hidden="true" /><span class="background-session__control-label">{{ panel.pending && panel.operation === 'refresh' ? 'Checking…' : 'Refresh status' }}</span></button>
        <button v-if="panel.session?.pid && ['working', 'blocked'].includes(panel.session.state)" type="button" class="background-session__stop" aria-label="Stop background session" title="Stop background session" :disabled="panel.pending" @click="operate(panel.target, { operation: 'stop', id: panel.session.id, pid: panel.session.pid })"><Square aria-hidden="true" /><span class="background-session__control-label">Stop background session</span></button>
        <button v-if="panel.desktop && !attached && !viewingAgent && !replyOpen" type="button"
          :disabled="panel.pending || agentState?.status === 'pending' || agentTerminalInUse" aria-label="Agents"
          :title="agentTerminalInUse ? 'Close the native terminal to open an inline Agent' : 'Agents'" :aria-expanded="agentState?.roster !== undefined"
          @click="emit('list-agents')"><Users aria-hidden="true" /><span class="background-session__control-label">Agents</span></button>
        <slot name="parent-interface" />
      </div>
    </header>
    <p v-if="panel.info && !viewingAgent && !(replyOpen && hasRequest)" aria-label="Background session usage" class="background-session__detail">{{ panel.info.model }} · {{ panel.info.turns }} {{ panel.info.turns === 1 ? 'turn' : 'turns' }}<template v-if="panel.info.context"> · {{ panel.info.context.percent }}% context</template><template v-if="panel.info.totalCostUsd !== undefined"> · Session total ${{ panel.info.totalCostUsd.toFixed(6) }}</template></p>
    <div v-for="caption in panel.captions" v-show="!viewingAgent" :key="caption.id" :data-background-caption="caption.id" data-background-status-focus :aria-label="caption.label" class="background-session__detail background-session__formatter" tabindex="0"><NativeStatusText terminal-links :text="caption.text" /></div>
    <p v-if="state?.question && !replyOpen && !attached" role="status" class="background-session__detail">Claude has a question. {{ viewingAgent ? 'Open the session to answer it.' : 'Open Answer question to continue.' }}</p>
    <p v-if="state?.approval && !replyOpen && !attached" role="status" class="background-session__detail">Claude needs permission. {{ viewingAgent ? 'Open the session to review it.' : 'Open Review request to continue.' }}</p>
    <div v-if="panel.terminalRewindDraft && !attached && !viewingAgent" class="flex flex-wrap items-center justify-between gap-2">
      <p role="status">Claude restored a draft in the terminal.</p>
      <button type="button" class="rounded border border-white/15 px-2 py-1 text-xs text-white hover:bg-white/10 disabled:opacity-50"
        :disabled="panel.pending || agentState?.status === 'pending'" @click="openSession(panel.target, panel.session!.id)">Open recalled draft</button>
    </div>
    <p v-if="panel.session?.waitingFor && !hasRequest" class="background-session__detail">{{ panel.session.waitingFor }}</p>
    <p v-if="panel.session?.failureDetail" class="background-session__detail">{{ panel.session.failureDetail }}</p>
    <p v-if="agentState?.problem" role="alert" class="background-session__problem">{{ agentState.problem }}</p>
    <p v-if="agentState?.roster?.length === 0 && !attached && !replyOpen" role="status" class="background-session__detail">No Agents in this background session.</p>
    <ul v-if="panel.desktop && agentState?.roster?.length && !attached && !viewingAgent && !replyOpen" aria-label="Background Agents" class="background-session__agents">
      <li v-for="agent in agentState.roster" :key="agent.taskId">
        <button type="button" :data-background-agent="agent.taskId" :disabled="panel.pending || agentState?.status === 'pending' || hasRequest || agentTerminalInUse" @click="openAgent(agent.taskId)">{{ agent.name }}</button>
      </li>
    </ul>
    <div v-if="viewingAgent && !attached" class="background-session__agent">
      <slot name="agent" />
    </div>
    <p v-if="panel.problem" role="alert" class="background-session__problem">{{ panel.problem }}</p>
    <div v-if="canReply && !viewingAgent && agentState?.status !== 'pending' && (replyOpen || hasRequest && requestOpened) && panel.session?.pid && ['working','blocked'].includes(panel.session.state) && state?.desktop && $slots.composer" class="background-session__composer" v-show="replyOpen && !attached">
      <slot name="composer" :active="replyOpen && !attached" :open-native="(question?: ClaudeBackgroundQuestionTarget) => openSession(panel.target, panel.session!.id, question)"
      :target="state!.desktop!" :draft="draft" :draft-snapshot="draftSnapshot" :update-draft="(text: string) => updateDraft(panel.target, text)" :save-snapshot="(snapshot: ClaudeAgentDraftSnapshot) => saveSnapshot(panel.target, snapshot)" :close="() => replyOpen = false" :pending="panel.pending || draftLoading"
      :capture-media-caption="(text: string) => captureMediaCaption(panel.target, text)" :send="(text: string) => sendReply(panel.target, panel.session!, text, true)" />
    </div>
    <form v-else-if="plainReplyAvailable && panel.session && !viewingAgent" v-show="replyOpen && !attached" class="background-session__reply" data-native-background-reply @submit.prevent="reply(panel.target, panel.session)">
      <div class="background-session__reply-heading">
        <label :for="replyInputId">Message background session</label>
        <span v-if="replyVimMode" role="status">Vim · {{ replyVimMode }}</span>
        <span v-if="!draft && state?.operation === 'reply' && state.status === 'done'" role="status">Message queued</span>
      </div>
      <textarea :id="replyInputId" ref="plainReplyInputs" v-model="draft" rows="2" maxlength="32768" :disabled="panel.pending" placeholder="Send a follow-up for the next turn" @paste="handleReplyPaste" @drop="handleReplyDrop" @focus="plainReplyVim?.refresh()" @keydown.capture="plainReplyVim?.key($event)" @input="plainReplyInput" />
      <div class="background-session__reply-actions"><button type="submit" :disabled="panel.pending || draftLoading || !draft.trim()">{{ panel.pending && panel.operation === 'reply' ? 'Sending…' : rewindDraft ? 'Open terminal' : 'Send message' }}</button></div>
      <p v-if="replyVimProblem" role="status" class="background-session__reply-hint">{{ replyVimProblem }}</p>
      <p v-if="replyAttachmentRefused" role="status" class="background-session__reply-hint">{{ CLAUDE_BACKGROUND_TEXT_ONLY_MESSAGE }}</p>
    </form>
    <p v-if="rewindDraft && replyComposing && !hasRequest && plainReplyAvailable" role="status" class="background-session__detail">
      Run the Rewind command in the terminal. Your draft stays here.
    </p>
  </section>
</template>
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useId, useSlots, watch } from 'vue'
import { MessageSquare, Terminal, RefreshCw, Square, Pause, Users } from 'lucide-vue-next'
import NativeStatusText from '#extensions/blocks/display/NativeStatusText.vue'
import { surfaceStorage } from '@apackdev/sdk/fe'
import { ask } from '#generated/events.ts'
import { bindClaudePromptVim } from './native-prompt-vim.ts'
import { applyPlainReplyVim, readPlainReplySelection } from './native-plain-reply-vim.ts'
import { ref as featureRef } from '#generated/ref.ts'
import { CLAUDE_BACKGROUND_TEXT_ONLY_MESSAGE, transferredAttachment } from './native-text-composer-attachments.ts'
import { claudeWindowStorageKey } from './native-window-storage.ts'
import { readDurableClaudeReplyText, saveDurableClaudeReplyText } from './native-window-draft-storage.ts'
import { isClaudeRewindCommand } from '#features/code/common/native-rewind.ts'
import type { ClaudeNativeContinuation } from '#features/code/be/services/claude-code/terminal-session.ts'
import type { ClaudeBackgroundStatus, ClaudeBackgroundSessionRequest, ClaudeBackgroundReplyRequest, ClaudeBackgroundTurnInterruptRequest, ClaudeBackgroundSession, ClaudeBackgroundQuestionTarget, ClaudeBackgroundUiTarget } from '#features/code/common/native-background.ts'
import type { ClaudeAgentComposerSubmitResult } from './native-submit.ts'
import type { ClaudeAgentDraftSnapshot } from './native-agent-draft.ts'
import type { ClaudeBackgroundSessionState, ClaudeBackgroundAgentState } from '#features/threads/be/claude-terminal-views.ts'
const props = defineProps<{ vimScope?: { threadId: string; mountId: string }; continuation: ClaudeNativeContinuation; state?: ClaudeBackgroundSessionState; info?: ClaudeBackgroundStatus; agentState?: ClaudeBackgroundAgentState; agentTerminalInUse?: boolean; attached?: boolean; canReply?: boolean }>()
const emit = defineEmits<{ open: [target: ClaudeNativeContinuation, jobId: string, question?: ClaudeBackgroundQuestionTarget]; operate: [target: ClaudeNativeContinuation, request: ClaudeBackgroundSessionRequest | ClaudeBackgroundReplyRequest | ClaudeBackgroundTurnInterruptRequest]; composing: [value: boolean]; 'open-agent': [taskId: string]; 'list-agents': [] }>()
const draftSnapshot = ref<ClaudeAgentDraftSnapshot>()
const draft = ref(''), replyOpen = ref(false), replyInputId = useId()
const rewindDraft = computed(() => isClaudeRewindCommand(draft.value))
const replyAttachmentRefused = ref(false)
const slots = useSlots()
const viewingAgent = computed(() => !!props.agentState?.selection)
let openedAgent: string | undefined
function openAgent(taskId: string) {
  openedAgent = taskId
  emit('open-agent', taskId)
}
watch(viewingAgent, async (active, wasActive) => {
  if (!wasActive || active || !openedAgent) return
  await nextTick()
  if (document.activeElement === document.body) {
    const button = panelElements.value?.flatMap(panel => [...panel.querySelectorAll<HTMLButtonElement>('[data-background-agent]')])
      .find(button => button.dataset.backgroundAgent === openedAgent)
    button?.focus()
  }
  openedAgent = undefined
})
const hasRequest = computed(() => !!(props.state?.question || props.state?.approval))
const requestLabel = computed(() => props.state?.question ? 'Answer question' : props.state?.approval ? 'Review request' : 'Reply')
watch(replyOpen, open => { if (!open) replyAttachmentRefused.value = false })
function handleReplyPaste(event: ClipboardEvent) {
  const transfer = event.clipboardData
  if (!transfer) return
  const attachment = transferredAttachment(transfer)
  replyAttachmentRefused.value = !!attachment
  if (attachment && (attachment === 'file' || !transfer.getData('text/plain'))) event.preventDefault()
}
function handleReplyDrop(event: DragEvent) {
  const transfer = event.dataTransfer
  replyAttachmentRefused.value = !!transfer && !!transferredAttachment(transfer)
  if (replyAttachmentRefused.value) event.preventDefault()
}
function plainReplyInput(event: Event) {
  if (!(event instanceof InputEvent)) return
  // The textarea inserts the plain-text part of a mixed paste itself.
  if (event.inputType !== 'insertFromPaste') replyAttachmentRefused.value = false
  if (!applyingVimEdit && !event.isComposing && event.inputType === 'insertText' && event.data) plainReplyVim?.insert(event.data)
}
const requestOpened = ref(false)
watch(() => [replyOpen.value, props.state?.desktop?.ownerId], ([open, owner], previous) => { if (owner !== previous?.[1]) requestOpened.value = false; if (open) requestOpened.value = true })
const richReplyActive = computed(() => !!(props.canReply && replyOpen.value && props.state?.desktop && slots.composer
  && props.state.sessionId === props.continuation.sessionId && props.state.continuedInSessionId === props.continuation.continuedInSessionId
  && props.state.desktop.parentSessionId === props.continuation.sessionId && props.state.desktop.jobSessionId === props.continuation.continuedInSessionId
  && props.state.session?.pid && ['working','blocked'].includes(props.state.session.state)))
const plainReplyAvailable = computed(() => {
  const state = props.state
  return !!(props.canReply && state?.sessionId === props.continuation.sessionId
    && state.continuedInSessionId === props.continuation.continuedInSessionId
    && (!state.desktop || !slots.composer) && state.session?.pid && ['working','blocked'].includes(state.session.state))
})
const plainReplyInputs = ref<HTMLTextAreaElement[]>([])
const replyVimMode = ref<string>(), replyVimProblem = ref<string>()
let plainReplyVim: ReturnType<typeof bindClaudePromptVim> | undefined
let applyingVimEdit = false
watch([() => props.vimScope?.threadId, () => props.vimScope?.mountId, () => props.continuation.sessionId,
  () => props.continuation.continuedInSessionId, () => props.state?.session?.id, () => props.state?.session?.pid,
  () => plainReplyAvailable.value && replyOpen.value && !props.attached],
([threadId, mountId, sessionId, continuedInSessionId, jobId, pid, active], _previous, cleanup) => {
  replyVimProblem.value = undefined
  if (!active || !threadId || !mountId || !jobId || !pid) return
  const draftId = crypto.randomUUID()
  const background = { threadId, mountId, sessionId, continuedInSessionId, jobId, pid }
  const editor = bindClaudePromptVim({
    available: () => {
      const field = plainReplyInputs.value[0]
      return !!field && !field.disabled && field.ownerDocument.hasFocus() && field.ownerDocument.activeElement === field
    },
    change: state => { replyVimMode.value = state?.mode },
    async request(input, signal) {
      const result = await ask('threads', { type: 'CLAUDE_DRAFT_VIM', operation: 'edit', draftId, background, input }, { signal })
      if (!result.ok) throw new Error(result.failure.message)
      return result.value
    },
    release() { void ask('threads', { type: 'CLAUDE_DRAFT_VIM', operation: 'release', draftId }).catch(() => {}) },
  }, () => {
    const field = plainReplyInputs.value[0]
    if (!field || field.disabled) return
    const selection = readPlainReplySelection(field)
    return {
      prompt: { text: field.value, cursor: selection.cursor, columns: Math.min(500, Math.max(1, Math.floor(field.clientWidth / 8))) },
      apply(edit, fallback) {
        if (plainReplyVim !== editor || plainReplyInputs.value[0] !== field || field.disabled) return false
        applyingVimEdit = true
        try {
          const applied = applyPlainReplyVim(field, selection, edit, fallback)
          if (applied) draft.value = field.value
          if (applied && fallback) editor.insert(fallback)
          return applied
        } finally { applyingVimEdit = false }
      },
    }
  }, message => { replyVimProblem.value = message })
  plainReplyVim = editor
  cleanup(() => { plainReplyVim = undefined; editor.dispose() })
}, {flush:'sync'})
const replyComposing = computed(() => !props.attached && (richReplyActive.value || (plainReplyAvailable.value && replyOpen.value)))
watch(replyComposing, value => emit('composing', value), {immediate:true,flush:'sync'})
let submitted: {
  text: string; draftRevision: number; revision: number; rich: boolean; jobId: string; jobSessionId: string; pid: number
  desktop?: ClaudeBackgroundUiTarget; editorRetired?: boolean
  resolve(value: ClaudeAgentComposerSubmitResult): void; reject(error: Error): void
} | undefined
function retireSubmission() { submitted?.reject(Error('Background session changed before acknowledgment')); submitted = undefined }
function draftCurrent(target: ClaudeNativeContinuation) { return props.continuation.sessionId === target.sessionId && props.continuation.continuedInSessionId === target.continuedInSessionId }
function captureMediaCaption(target: ClaudeNativeContinuation, text: string) {
  const revision = draftRevision
  return () => {
    if (!draftCurrent(target) || draftRevision !== revision || draft.value !== text) return
    draft.value = ''
    draftSnapshot.value = undefined
  }
}
function updateDraft(target: ClaudeNativeContinuation, text: string) { if (draftCurrent(target)) draft.value = text }
function saveSnapshot(target: ClaudeNativeContinuation, snapshot: ClaudeAgentDraftSnapshot) { if (draftCurrent(target) && snapshot.text === draft.value) draftSnapshot.value = snapshot }
onBeforeUnmount(() => { retireSubmission(); emit('composing', false) })
const draftKey = () => claudeWindowStorageKey('background-reply', JSON.stringify([props.continuation.sessionId, props.continuation.continuedInSessionId]))
let draftRevision = 0
let readingDraft = false
const draftLoading = ref(false)
function restoreDraft(text: string) {
  readingDraft = true
  draft.value = text.length <= 32768 ? text : ''
  readingDraft = false
}
watch([() => props.continuation.sessionId, () => props.continuation.continuedInSessionId], (_identity, _prior, cleanup) => {
  retireSubmission()
  draftSnapshot.value = undefined
  replyAttachmentRefused.value = false
  const key = draftKey()
  let text = ''
  try { if (key) text = surfaceStorage(featureRef('threads')).get(key) ?? '' } catch { /* Storage cannot prevent composing. */ }
  restoreDraft(text)
  replyOpen.value = !!draft.value
  draftLoading.value = !!key && typeof indexedDB !== 'undefined'
  if (!key || !draftLoading.value) return
  const revision = draftRevision
  let current = true
  cleanup(() => { current = false })
  void readDurableClaudeReplyText(key).then(saved => {
    if (!current || revision !== draftRevision || saved === undefined) return
    restoreDraft(typeof saved === 'string' ? saved : '')
    if (draft.value) replyOpen.value = true
  }).catch(() => { /* Retain the legacy draft if durable storage is unavailable. */ })
    .finally(() => { if (current) draftLoading.value = false })
}, {immediate:true,flush:'sync'})
watch(draft, text => {
  draftRevision++
  const key = draftKey()
  if (readingDraft || !key) return
  if (typeof indexedDB !== 'undefined') saveDurableClaudeReplyText(key, text)
  try { const storage = surfaceStorage(featureRef('threads')); if (text) storage.set(key,text); else storage.remove(key) } catch { /* Keep the live draft when storage is unavailable. */ }
}, {flush:'sync'})
watch(() => {
  const state = props.state
  return [state?.revision, state?.status, state?.session?.id, state?.session?.sessionId, state?.session?.pid, state?.desktop?.ownerId, state?.desktop?.sessionId, state?.desktop?.processStart]
}, () => {
  const request = submitted, state = props.state
  if (!request) return
  if (!state) { retireSubmission(); return }
  if (state.sessionId !== props.continuation.sessionId || state.continuedInSessionId !== props.continuation.continuedInSessionId) return
  const worker = state.session, desktop = state.desktop, prior = request.desktop
  // A reopened editor can belong to the same native session after its UI lease changes.
  if ((worker && (worker.id !== request.jobId || worker.sessionId !== request.jobSessionId || worker.pid !== undefined && worker.pid !== request.pid))
    || (desktop && prior && (desktop.sessionId !== prior.sessionId || desktop.processStart !== prior.processStart
      || desktop.pid !== prior.pid || desktop.jobId !== prior.jobId || desktop.jobSessionId !== prior.jobSessionId || desktop.parentSessionId !== prior.parentSessionId))
    || state.revision > request.revision) { retireSubmission(); return }
  if (prior && desktop?.ownerId !== prior.ownerId) request.editorRetired = true
  if (state.operation !== 'reply' || state.revision !== request.revision || state.status === 'pending') return
  submitted = undefined
  if (state.status === 'done') {
    // A live rich editor removes the exact accepted prefix itself. A retired editor cannot do so.
    if ((!request.rich || request.editorRetired) && draft.value === request.text && draftRevision === request.draftRevision) {
      draft.value = ''; draftSnapshot.value = undefined
    }
    request.resolve(request.rich ? { accepted: true } : undefined)
  } else request.reject(Error(state.problem || 'Background message was not queued'))
})
async function reply(target: ClaudeNativeContinuation, session: ClaudeBackgroundSession) {
  const editor = plainReplyVim, wait = editor?.settle()
  if (wait) await wait
  if (!replyOpen.value || editor !== plainReplyVim) return
  await sendReply(target, session, draft.value, false).catch(() => {})
}
function sendReply(target: ClaudeNativeContinuation, session: ClaudeBackgroundSession, text: string, rich: boolean): Promise<ClaudeAgentComposerSubmitResult> {
  const current = props.state, pid = session.pid
  if (!props.canReply || props.attached || draftLoading.value || submitted || current?.status === 'pending' || !pid || !text.trim() || text.length > 32768
    || !draftCurrent(target) || current?.sessionId !== target.sessionId || current.continuedInSessionId !== target.continuedInSessionId
    || current.session?.id !== session.id || current.session.pid !== pid || !['working','blocked'].includes(session.state)) return Promise.reject(Error('Background input changed. Refresh and send again.'))
  // Claude’s background reply queue skips slash parsing. Use the addressed native terminal.
  if (isClaudeRewindCommand(text)) {
    if (!replyOpen.value || viewingAgent.value || props.agentState?.status === 'pending' || hasRequest.value)
      return Promise.reject(Error('Background input changed. Open the session again.'))
    openSession(target, session.id)
    return Promise.resolve({ draftRetained: true })
  }
  return new Promise((resolve, reject) => {
    submitted = {text, draftRevision, revision:current.revision + 1, rich, jobId:session.id, jobSessionId:session.sessionId, pid,
      desktop:rich && current.desktop ? {...current.desktop} : undefined, resolve, reject}
    operate(target, {operation:'reply', id:session.id, pid, text})
  })
}
function openSession(target: ClaudeNativeContinuation, jobId: string, question?: ClaudeBackgroundQuestionTarget) {
  const current = props.state
  if (props.attached || current?.status === 'pending' || current?.sessionId !== target.sessionId || current.continuedInSessionId !== target.continuedInSessionId || current.session?.id !== jobId
    || props.continuation.sessionId !== target.sessionId || props.continuation.continuedInSessionId !== target.continuedInSessionId) return
  if (question && (current.question?.id !== question.id || current.question?.revision !== question.revision
    || current.desktop?.ownerId !== question.worker.ownerId)) return
  emit('open', target, jobId, question)
}
function operate(target: ClaudeNativeContinuation, request: ClaudeBackgroundSessionRequest | ClaudeBackgroundReplyRequest | ClaudeBackgroundTurnInterruptRequest) {
  if (props.continuation.sessionId !== target.sessionId || props.continuation.continuedInSessionId !== target.continuedInSessionId) return
  const current = props.state?.sessionId === target.sessionId && props.state.continuedInSessionId === target.continuedInSessionId ? props.state : undefined
  if (current?.status === 'pending') return
  if ((request.operation === 'stop' || request.operation === 'reply') && (!current?.session || current.session.id !== request.id || current.session.pid !== request.pid || !['working', 'blocked'].includes(current.session.state))) return
  if (request.operation === 'interrupt' && (!current?.desktop || JSON.stringify(current.desktop) !== JSON.stringify(request.target) || current.turn?.id !== request.turnId || current.turn.cancelled)) return
  emit('operate', target, request)
}
const panelElements = ref<HTMLElement[]>([])
const panels = computed(() => {
  const target = { ...props.continuation }
  const state = props.state?.sessionId === target.sessionId && props.state.continuedInSessionId === target.continuedInSessionId ? props.state : undefined
  const session = state?.session, pending = state?.status === 'pending'
  const label = session ? session.state === 'stopped' ? 'Last reported: stopped' : session.state === 'done' ? 'Last reported: completed' : session.state === 'failed' ? 'Last reported: failed'
    : !session.pid ? 'Last reported: awaiting a background worker' : session.state === 'blocked' || session.status === 'waiting' ? 'Last reported: needs input' : session.status === 'busy' ? 'Last reported: working in background' : 'Last reported: running in background'
    : pending || !state ? 'Checking background session…' : 'Background session is not listed'
  const info = session?.pid && ['working','blocked'].includes(session.state) && props.info?.sessionId === target.continuedInSessionId && props.info.jobId === session.id && props.info.pid === session.pid ? props.info : undefined
  const desktop = state?.desktop
  const terminalRewindDraft = state?.terminalRewindDraft && desktop?.parentSessionId === target.sessionId
    && desktop.jobSessionId === target.continuedInSessionId && desktop.jobId === session?.id && desktop.pid === session?.pid
    && session && ['working', 'blocked'].includes(session.state)
  const captions = info?.statusLine ? [{ id: 'main', label: 'Background Claude configured status', text: info.statusLine }] : []
  for (const agent of info?.agents ?? []) {
    if (agent.statusText) captions.push({ id: `agent:${agent.id}`, label: 'Background Claude configured agent status', text: agent.statusText })
  }
  return [{ key: JSON.stringify([target.sessionId, target.continuedInSessionId, session?.id, session?.pid]), target, session, info, captions, desktop, terminalRewindDraft, turn: state?.turn, pending, operation: state?.operation, problem: state?.problem, label }]
})
watch(panels, async ([next], [previous]) => {
  const panel = panelElements.value[0], focused = document.activeElement
  if (!panel || !next || !previous || !document.hasFocus()
    || !(focused instanceof HTMLElement) || !panel.contains(focused)
    || next.target.sessionId !== previous.target.sessionId
    || next.target.continuedInSessionId !== previous.target.continuedInSessionId) return
  const caption = focused.closest<HTMLElement>('[data-background-caption]')
  const remount = next.key !== previous.key
  const statusFocus = focused.hasAttribute('data-background-status-focus')
  if (!caption && !(remount && statusFocus)) return
  const survives = !remount && next.captions.some(row => row.id === caption?.dataset.backgroundCaption)
  if (survives && !(focused instanceof HTMLAnchorElement)) return

  if (remount || survives) {
    // A replacement link or worker can remove the active element during the redraw.
    await nextTick()
    if (focused.isConnected || !document.hasFocus() || document.activeElement !== document.body) return
  }

  const currentPanel = panelElements.value[0], current = panels.value[0]
  if (!currentPanel || current?.key !== next.key) return
  if (survives && caption && currentPanel.contains(caption)) {
    caption.focus({ preventScroll: true })
    return
  }
  const refresh = currentPanel.querySelector<HTMLButtonElement>('button[aria-label="Refresh status"]')
  if (!current.pending && refresh && !refresh.disabled) refresh.focus()
  else currentPanel.focus()
})
</script>
<style scoped>
.background-session { container-type: inline-size; container-name: claude-background; display: grid; flex-shrink: 0; gap: 5px; min-width: 0; margin-bottom: 0; padding: 8px 12px; border: 1px solid #ffffff14; border-radius: 10px; background: #ffffff03; }
.background-session__agents { display: flex; flex-wrap: wrap; gap: .5rem; list-style: none; padding: 0; }
.background-session__agents button { border: 1px solid var(--border); border-radius: .4rem; padding: .25rem .5rem; font-size: .75rem; }
.background-session__agents button:disabled { opacity: .5; }
.background-session--agent { display: flex; flex: 1; flex-direction: column; min-height: 0; }
.background-session--agent > :not(.background-session__agent) { flex-shrink: 0; }
.background-session__agent { display: flex; flex: 1; min-height: 0; min-width: 0; }
.background-session--composing { display: flex; flex: 1; flex-direction: column; min-height: 0; overflow: hidden; }
.background-session--composing > :not(.background-session__composer) { flex-shrink: 0; }
.background-session__composer {display:flex;flex:1;min-height:0;min-width:0}
.background-session__heading { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; min-width: 0; }
.background-session__body { flex: 1 1 160px; min-width: 0; }
h3 { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin: 0; color: #dcd8d2; font-size: 12px; line-height: 16px; font-weight: 500; }
p { margin: 0; color: #aaa59e; font-size: 11px; line-height: 16px; }
.background-session__body p { color: #96918a; }
.background-session__detail { white-space: pre-wrap; overflow-wrap: anywhere; }
.background-session__formatter { max-height: 72px; overflow-y: auto; overscroll-behavior: contain; color: #aaa59e; font-size: 11px; line-height: 15px; }
.background-session__formatter:focus-visible { outline: 2px solid #8cabe8; outline-offset: 2px; }
.background-session__problem { color: #e4aaa1; overflow-wrap: anywhere; }
.background-session__controls { display: flex; flex-wrap: wrap; max-width: 100%; flex-shrink: 0; align-items: center; gap: 4px; }
.background-session__controls svg { width: 13px; height: 13px; flex-shrink: 0; stroke-width: 1.7; }
.background-session__reply { display: grid; grid-template-columns: minmax(0, 1fr) auto; column-gap: 8px; row-gap: 4px; min-width: 0; margin-top: 2px; }
.background-session__reply-heading { grid-column: 1 / -1; display: flex; align-items: center; justify-content: space-between; gap: 12px; color: #a29d96; font-size: 11px; line-height: 14px; }
.background-session__reply-heading label { color: #bdb7af; }
.background-session__reply textarea { grid-column: 1; width: 100%; height: 56px; min-height: 56px; max-height: 180px; resize: vertical; padding: 8px 10px; border: 1px solid #ffffff20; border-radius: 7px; background: #11131580; color: #e2ded8; font: inherit; font-size: 12px; line-height: 18px; }
.background-session__reply textarea:focus-visible { outline: 2px solid #8cabe8; outline-offset: 2px; }
.background-session__reply-hint { grid-column: 1 / -1; color: #fde68a; }
.background-session__reply-actions { grid-column: 2; display: flex; align-items: flex-end; }
button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 30px; padding: 5px 8px; border: 1px solid #ffffff14; border-radius: 7px; color: #bdb8b0; font-size: 11px; line-height: 18px; }
button:hover { background: #ffffff08; color: #e2ded8; }
button:focus-visible { outline: 2px solid #8cabe8; outline-offset: 2px; }
button:disabled { opacity: .5; }
.background-session__stop:hover { border-color: #c9797340; background: #c9797310; color: #edb6af; }
@container claude-background (max-width: 600px) {
  .background-session__control-label { display: none; }
  .background-session__controls button { width: 30px; padding-inline: 5px; }
}
@media (max-width: 720px), (max-height: 700px) {
  .background-session__control-label { display: none; }
  .background-session__controls button { width: 30px; padding-inline: 5px; }
}
</style>
