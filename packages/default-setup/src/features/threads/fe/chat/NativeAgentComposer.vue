<template>
  <form ref="composerRef" :style="[promptThemeStyle, { minHeight: confirmationPending ? undefined : minimumHeight + 'px' }]" :class="{ 'native-agent-composer--tools': toolsExpanded, 'native-agent-composer--background': audience === 'background', 'native-agent-composer--confirming': confirmationPending }" class="native-agent-composer mx-4 mb-4 flex min-h-28 min-w-0 shrink flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#202022]" :aria-label="audience === 'background' ? 'Background session message' : 'Agent message'" @submit.prevent="submit" @keydown.capture="leaveEditor" @paste.capture="handleAttachmentTransfer" @paste="reportMixedImagePaste" @drop.capture="handleAttachmentTransfer">
    <div class="flex min-h-0 flex-1 flex-col overflow-clip" :class="{ 'native-agent-body--background-tools': audience === 'background' && toolsExpanded }">
    <StatusLine v-show="!confirmationPending" ref="statusLineRef" :compact-open-header="audience !== 'background'" :class="{ 'shrink-0': audience === 'background' }" @tools-expanded="toolsExpanded = $event" :native-status="statusText" :native-ui="ui" :attachment-scope="mountId && attachmentId ? mountId + ':' + attachmentId : undefined" :native-focus="focus" @press="(id, href) => emit('press', id, href)" @field="emit('field', $event)" @scroll="emit('scroll', $event)" @focus-report="emit('focus-report', $event)" @return-focus="editorRef?.editor?.commands.focus()" />
    <div class="native-agent-draft-scroll min-h-10 flex-1 overflow-y-auto overscroll-contain" data-native-agent-draft-viewport>
    <div v-if="ui?.notices" ref="noticeRegion" class="native-agent-notices">
      <NativeUiNotices :key="attachmentId" :notices="ui.notices" @operate="emit('notice', $event)" />
    </div>
    <TiptapEditor class="shrink-0" ref="editorRef" mode="input" variant="chat" :disable-images="true" :model-value="draft" :disabled="disabled" :placeholder="audience === 'background' ? 'Message background session' : 'Message this Agent'" editor-class="native-agent-editor composer-list-markers min-h-20 px-4 py-3 text-sm leading-6 outline-none" @update:model-value="updateDraft" @submit="submit" />
    <p v-if="(problem || nativeProblem) && !agentDraftTooLong" role="alert" class="px-4 pb-2 text-xs text-red-300">{{ problem || nativeProblem }}</p>
    </div>
    <NativePromptCompletions ref="nativeCompletionMenu" :anchor-el="composerRef" :editor="editorRef?.editor" :rows="offers" :disabled="submissionBlocked" :can-focus="id => bridge?.canFocusCompletion(id) ?? false" @select="(index, id) => bridge?.selectCompletion(index, id)" @dismiss="bridge?.dismissCompletions()" />
    </div>
    <div v-show="!confirmationPending" ref="actionsRef" class="native-agent-actions shrink-0 px-4 pb-3 pt-2">
      <p v-if="audience === 'background' && attachmentRefused" role="status" class="mb-2 text-xs text-amber-200">{{ CLAUDE_BACKGROUND_TEXT_ONLY_MESSAGE }}</p>
      <slot name="attachments" />
      <div class="flex items-center justify-between gap-3">
        <div class="flex min-w-0 items-center gap-2">
          <button v-if="openSettings" type="button" aria-label="Claude settings" title="Claude settings" :disabled="submissionBlocked" class="shrink-0 rounded-lg p-1.5 text-neutral-400 hover:bg-white/5 hover:text-neutral-200 disabled:opacity-40" @click="openNativeSettings"><Settings2 :size="16" /></button>
          <button v-if="audience === 'background'" type="button" :disabled="submitting" class="rounded py-1 text-xs text-neutral-400 hover:text-neutral-200 focus-visible:outline focus-visible:outline-blue-400" @click="emit('leave')">Back to parent notes</button>
          <span v-if="agentDraftTooLong" role="status" class="min-w-0 text-xs text-amber-200">{{ draftLimitMessage }}</span>
          <span v-else-if="attachmentRefused" role="status" class="min-w-0 text-xs text-amber-200">{{ attachmentRefused === 'image' ? 'Send images from the main conversation.' : 'Send files from the main conversation.' }}</span>
          <span v-else-if="composerVimMode" class="text-[11px] text-neutral-400" role="status">Vim · {{ composerVimMode }}</span>
          <span v-else-if="audience !== 'background'" class="truncate text-[11px] text-neutral-500">{{ disabled ? (audience === 'background' ? 'Background input unavailable' : 'Agent input unavailable') : 'Enter to send · Shift+Enter for a new line' }}</span>
        </div>
        <button type="submit" class="shrink-0 rounded-lg bg-blue-600 px-3 py-1.5 text-xs text-white hover:bg-blue-500 disabled:opacity-40" :disabled="submissionBlocked || agentDraftTooLong || (!draft.trim() && !hasAttachments)">{{ submitting ? (hasAttachments ? 'Opening terminal…' : 'Sending…') : submitLabel ?? (audience === 'background' ? 'Send message' : 'Send to Agent') }}</button>
      </div>
    </div>
  </form>
</template>
<script setup lang="ts">
import { CLAUDE_BACKGROUND_TEXT_ONLY_MESSAGE, transferredAttachment } from './native-text-composer-attachments.ts'
import { CLAUDE_BACKGROUND_AGENT_TEXT_MAX_LENGTH, CLAUDE_UI_TEXT_LIMIT_MESSAGE, CLAUDE_UI_TEXT_MAX_LENGTH } from '#features/code/common/native-prompt-limits.ts'
import type { ClaudeAgentComposerSubmitResult } from './native-submit.ts'
import { trackNativeSubmittedDraft, waitForSubmittedDraftComposition } from './native-submitted-draft.ts'
import { computed, ref, watch, onBeforeUnmount } from 'vue'
import { Settings2 } from 'lucide-vue-next'
import './composer-list-markers.css'
import TiptapEditor from '@apackdev/ui/components/tiptap/TiptapEditor'
import StatusLine from './StatusLine.vue'
import NativePromptCompletions from './NativePromptCompletions.vue'
import NativeUiNotices from './NativeUiNotices.vue'
import { claudePromptThemeStyle } from './native-ui-paint.ts'
import { useClaudeUiSelection, replyClaudeUiSelection } from './native-ui-selection.ts'
import { copyClaudeUiText } from './native-ui-clipboard.ts'
import { bindClaudePromptEditor } from './native-prompt-editor.ts'
import type { ClaudePromptVimOptions } from './native-prompt-vim.ts'
import type { Editor } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { captureClaudeAgentDraft, restoreClaudeAgentDraft, normalizeClaudeAgentDraftText, type ClaudeAgentDraftSnapshot } from './native-agent-draft.ts'
import { setEditorCompletionOffer } from '@apackdev/sdk/fe'
import { holdEditorCommandSuggestions } from '@apackdev/sdk/fe'
import { nativePromptEditors } from '#extensions/tiptap/native-prompt-scope.ts'
import type { ClaudePromptHostRequest, ClaudePromptHostResponse, ClaudePromptEdit, ClaudePromptReply, ClaudePromptCompletionRequest, ClaudePromptCompletionReply, ClaudePromptCompletionRow, ClaudeUiFieldEvent, ClaudeUiMountState, ClaudeUiFocusReply, ClaudeUiFocusEvent, ClaudeUiScrollEvent, ClaudeUiNoticeEvent } from '#generated/types.ts'
const props = defineProps<{ threadId?: string; audience?: 'background'; localDraft?: boolean; liveDraftSnapshot?: boolean; draft: string; draftSnapshot?: ClaudeAgentDraftSnapshot; disabled: boolean; operationPending?: boolean; confirmationPending?: boolean; mountId?: string; attachmentId?: string; promptRevision?: number; prompt?: ClaudePromptReply; hostRequest?: ClaudePromptHostRequest; completions?: ClaudePromptCompletionReply; completionRevision?: number; ui?: ClaudeUiMountState; focus?: ClaudeUiFocusReply; statusText?: string; submitLabel?: string; hasAttachments?: boolean; takeImages?(transfer: DataTransfer): boolean; send(text: string): Promise<ClaudeAgentComposerSubmitResult>; openSettings?: () => Promise<void> }>()
const emit = defineEmits<{ leave: []; draft: [text: string]; 'draft-snapshot': [snapshot: ClaudeAgentDraftSnapshot]; pending: [value: boolean]; edit: [value: ClaudePromptEdit, attachmentId: string]; complete: [value: ClaudePromptCompletionRequest, attachmentId: string]; host: [value: ClaudePromptHostResponse]; press: [id: string, href?: string]; field: [value: ClaudeUiFieldEvent]; scroll: [value: ClaudeUiScrollEvent]; notice: [value: ClaudeUiNoticeEvent]; 'focus-report': [value: ClaudeUiFocusEvent] }>()
const toolsExpanded = ref(false)
const composerRef = ref<HTMLElement | null>(null)
const statusLineRef = ref<InstanceType<typeof StatusLine>>(), actionsRef = ref<HTMLElement>(), minimumHeight = ref(112)
const noticeRegion = ref<HTMLElement>()
// Budget a complete draft line and enough room for a short native tool stack. Taller trees keep their own scroll region.
watch([() => statusLineRef.value?.$el, actionsRef, toolsExpanded, () => statusLineRef.value?.naturalMinimumHeight, () => props.ui?.status, () => props.statusText, noticeRegion], ([strip, actions, expanded, naturalToolsHeight], _previous, cleanup) => {
  if (!(actions instanceof HTMLElement)) return
  const notices = noticeRegion.value
  const measure = () => {
    // Allow a short notice to sit above a draft line. Longer stacks use the existing draft scroll region.
    const noticeHeight = Math.min(notices?.offsetHeight ?? 0, 64)
    if (expanded) {
      const baseHeight = Math.max(216, actions.offsetHeight + 168)
      const fittedHeight = (naturalToolsHeight ?? 0) + actions.offsetHeight + 44
      minimumHeight.value = (props.audience === 'background' ? 112 : Math.max(baseHeight, Math.min(fittedHeight, baseHeight + 32))) + noticeHeight
      return
    }
    minimumHeight.value = Math.max(112, (strip instanceof HTMLElement ? strip.offsetHeight : 0) + actions.offsetHeight + 42) + noticeHeight
  }
  const observer = new ResizeObserver(measure)
  if (strip instanceof HTMLElement) observer.observe(strip)
  if (notices) observer.observe(notices)
  observer.observe(actions); measure()
  cleanup(() => observer.disconnect())
}, { flush: 'post' })

const editorRef = ref<InstanceType<typeof TiptapEditor>>(), problem = ref<string>(), nativeProblem = ref<string>(), submitting = ref(false)
const attachmentRefused = ref<ReturnType<typeof transferredAttachment>>()
const agentPasteKey = new PluginKey('claudeAgentPaste')
let mixedImagePaste: ClipboardEvent | undefined, retainedMixedImagePaste = false
const nativeCompletionMenu = ref<InstanceType<typeof NativePromptCompletions> | null>(null)
const offers = ref<(ClaudePromptCompletionRow & { offerId: string })[]>([])
const submissionBlocked = computed(() => props.disabled || props.operationPending || submitting.value)
const draftLimitMessage = computed(() => props.localDraft
  ? 'Shorten the Agent message to 16,384 UTF-16 units and try again.'
  : CLAUDE_UI_TEXT_LIMIT_MESSAGE)
const draftLimit = computed(() => props.localDraft ? CLAUDE_BACKGROUND_AGENT_TEXT_MAX_LENGTH : CLAUDE_UI_TEXT_MAX_LENGTH)
const agentDraftTooLong = computed(() => !props.audience && (props.draft.length > draftLimit.value || nativeProblem.value === draftLimitMessage.value))
const promptThemeStyle = computed(() => claudePromptThemeStyle(props.ui?.promptPalette))
let bridge: ReturnType<typeof bindClaudePromptEditor> | undefined, alive = true, adoptedEditor: Editor | undefined
const composerVimMode = ref<string>()
let committedState: Editor['state'] | undefined
watch(submissionBlocked, blocked => { if (blocked) bridge?.dismissCompletions() }, { flush: 'sync' })
watch([() => editorRef.value?.editor, () => props.mountId, () => props.attachmentId], ([editor, mountId, attachmentId], _old, cleanup) => {
  bridge?.dispose(); bridge = undefined; offers.value = []; nativeProblem.value = undefined
  attachmentRefused.value = undefined
  if (!editor) return
  if (!props.audience) {
    editor.registerPlugin(new Plugin({ key: agentPasteKey, props: {
      transformPastedHTML(html) {
        if (!mixedImagePaste) return html
        const template = editor.view.dom.ownerDocument.createElement('template')
        template.innerHTML = html
        for (const image of template.content.querySelectorAll('img')) {
          const paragraph = image.parentElement
          image.remove()
          if (paragraph?.tagName === 'P' && !paragraph.childElementCount && !paragraph.textContent?.trim()) paragraph.remove()
        }
        return template.innerHTML
      },
      handlePaste(_view, event, slice) {
        // Once images are removed, an empty paste must not replace selected draft text.
        return mixedImagePaste === event && !slice.content.textBetween(0, slice.content.size).trim()
      },
    } }))
    cleanup(() => { if (!editor.isDestroyed) editor.unregisterPlugin(agentPasteKey) })
  }
  nativePromptEditors.add(editor)
  const releaseCommands = holdEditorCommandSuggestions(editor)
  cleanup(() => { nativePromptEditors.delete(editor); releaseCommands() })
  if (adoptedEditor !== editor) {
    const saved = props.draftSnapshot, initialDocument = editor.state.doc
    const adopt = () => { adoptedEditor = editor; if (saved) restoreClaudeAgentDraft(editor, saved, props.draft, initialDocument); committedState = editor.state }
    if (editor.isInitialized) adopt()
    else { editor.on('create', adopt); cleanup(() => editor.off('create', adopt)) }
  }

  let snapshotQueued = false
  const remember = () => {
    if (adoptedEditor !== editor || editor.view.composing) return
    const previous = committedState
    committedState = editor.state
    if (!props.liveDraftSnapshot || snapshotQueued || previous?.doc === committedState.doc
      && previous.selection.eq(committedState.selection) && previous.storedMarks === committedState.storedMarks) return
    snapshotQueued = true
    queueMicrotask(() => {
      snapshotQueued = false
      if (!alive || editor.isDestroyed || editorRef.value?.editor !== editor) return
      const snapshot = captureClaudeAgentDraft(editor)
      if (snapshot) emit('draft-snapshot', snapshot)
    })
  }
  const composed = () => queueMicrotask(() => {
    if (!alive || editor.isDestroyed || adoptedEditor !== editor || editorRef.value?.editor !== editor) return
    const snapshot = captureClaudeAgentDraft(editor)
    if (!snapshot) return
    committedState = editor.state
    emit('draft', snapshot.text)
    if (props.liveDraftSnapshot) emit('draft-snapshot', snapshot)
  })
  const compositionDom = editor.view.dom
  let pointerFocus = false, focusActive = true
  const pointer = () => { pointerFocus = compositionDom.ownerDocument.activeElement !== compositionDom }
  const blur = () => { pointerFocus = false }
  const focus = () => {
    const fromPointer = pointerFocus; pointerFocus = false
    if (fromPointer || adoptedEditor !== editor || editor.isDestroyed || editor.view.composing) return
    const retained = editor.state
    // Browser focus may install a default DOM caret after its focus event. Align it before the next input task.
    queueMicrotask(() => {
      if (!focusActive || !alive || editor.isDestroyed || editorRef.value?.editor !== editor || editor.view.composing
        || compositionDom.ownerDocument.activeElement !== compositionDom || editor.state.doc !== retained.doc) return
      if (!editor.state.selection.eq(retained.selection) || editor.state.storedMarks !== retained.storedMarks) {
        editor.view.dispatch(editor.state.tr.setSelection(retained.selection).setStoredMarks(retained.storedMarks)
          .setMeta('claude-prompt-by', 'app').setMeta('addToHistory', false))
      }
      editor.view.focus()
    })
  }
  editor.on('transaction', remember)
  // Keep IME Escape in the editor without preventing its default action.
  const compositionEscape = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && (event.isComposing || event.keyCode === 229 || editor.view.composing)) event.stopPropagation()
  }
  compositionDom.addEventListener('keydown', compositionEscape)
  compositionDom.addEventListener('compositionend', composed)
  compositionDom.addEventListener('pointerdown', pointer, true)
  compositionDom.addEventListener('pointercancel', blur)
  compositionDom.addEventListener('blur', blur)
  compositionDom.addEventListener('focus', focus, true)
  cleanup(() => {
    focusActive = false
    editor.off('transaction', remember)
    compositionDom.removeEventListener('keydown', compositionEscape)
    compositionDom.removeEventListener('compositionend', composed)
    compositionDom.removeEventListener('pointerdown', pointer, true)
    compositionDom.removeEventListener('pointercancel', blur)
    compositionDom.removeEventListener('blur', blur)
    compositionDom.removeEventListener('focus', focus, true)
  })

  if (!mountId || !attachmentId) return
  const vim: ClaudePromptVimOptions | undefined = props.threadId ? {
    target: { threadId: props.threadId, mountId, attachmentId },
    available: () => !submissionBlocked.value,
    change: state => { composerVimMode.value = state?.mode },
  } : undefined
  if (props.localDraft) {
    bridge = bindClaudePromptEditor(editor, undefined, value => { nativeProblem.value = value }, undefined, undefined, undefined, vim)
    return
  }
  bridge = bindClaudePromptEditor(editor, value => emit('edit', value, attachmentId), value => { nativeProblem.value = value }, props.promptRevision, {
    initialRevision: props.completionRevision, available: () => !submissionBlocked.value, ownsMenuFocus: element => nativeCompletionMenu.value?.ownsFocus(element) === true, request: value => emit('complete', value, attachmentId), update: (rows, id) => {
      offers.value = id ? rows.map(row => ({ ...row, offerId: id })) : []
      const owner = bridge
      setEditorCompletionOffer(editor, id && rows.length ? { id, rows: rows.map((row, index) => ({ ...row, select: () => owner?.selectCompletion(index, id) ?? false })), dismiss: () => owner?.dismissCompletions() } : undefined)
    },
  }, { canSuggest: () => !submissionBlocked.value && document.hasFocus() }, vim)
}, { flush: 'post' })
watch(() => props.prompt, value => { if (value) bridge?.receive(value) })
watch(() => props.completions, value => { if (value) bridge?.receiveCompletions(value) })
const pageSelection = useClaudeUiSelection()
watch(() => props.hostRequest, request => {
  if (!request) return
  if (request.kind === 'selection') {
    const owner = bridge, attachment = props.attachmentId
    void replyClaudeUiSelection(request.replyUrl, pageSelection, request.expiresAt, () => alive && !!owner && bridge === owner && props.attachmentId === attachment && props.hostRequest === request)
      .then(submitted => emit('host', { requestId: request.requestId, kind: 'selection', submitted }))
    return
  }
  if (request.kind === 'copy') {
    const owner = bridge, attachment = props.attachmentId
    void copyClaudeUiText(request.text, request.expiresAt, () => alive && !!owner && bridge === owner && props.attachmentId === attachment && props.hostRequest === request)
      .then(copied => emit('host', { requestId: request.requestId, kind: 'copy', copied }))
    return
  }
  const available = !submissionBlocked.value && Date.now() < request.expiresAt && document.hasFocus() && !!bridge
  if (request.kind === 'read') { const box = available ? bridge?.readDraft() : undefined; emit('host', { requestId: request.requestId, kind: 'read', ...(box ? { box } : {}) }) }
  else if (request.kind === 'fill') {
    const result = (available ? bridge?.fillHostDraft(request.input, request.revision) : undefined) ?? { filled: false }
    emit('host', { requestId: request.requestId, kind: 'fill', ...result })
  }
  else emit('host', { requestId: request.requestId, kind: 'suggest', shown: available && (bridge?.showSuggestion(request.text, request.revision) ?? false) })
})
function handleAttachmentTransfer(event: ClipboardEvent | DragEvent) {
  const editor = editorRef.value?.editor
  if (!editor?.view.dom.contains(event.target as Node)) return
  const clipboard = 'clipboardData' in event
  const transfer = clipboard ? event.clipboardData : event.dataTransfer
  const attachment = transfer && transferredAttachment(transfer)
  if (!attachment) return
  if (attachment === 'image' && props.takeImages && !submissionBlocked.value && props.takeImages(transfer)) {
    if (clipboard && (transfer.getData('text/plain') || transfer.getData('text/html'))) {
      mixedImagePaste = event
      retainedMixedImagePaste = true
      setTimeout(() => { if (mixedImagePaste === event) { mixedImagePaste = undefined; retainedMixedImagePaste = false } }, 0)
    } else event.preventDefault()
    attachmentRefused.value = undefined
    return
  }
  if (clipboard && attachment === 'image' && (transfer.getData('text/plain') || transfer.getData('text/html'))) {
    mixedImagePaste = event
    setTimeout(() => { if (mixedImagePaste === event) mixedImagePaste = undefined }, 0)
    return
  }
  event.preventDefault()
  attachmentRefused.value = attachment
}
function reportMixedImagePaste(event: ClipboardEvent) {
  if (mixedImagePaste !== event) return
  mixedImagePaste = undefined
  if (alive && !retainedMixedImagePaste) attachmentRefused.value = 'image'
  retainedMixedImagePaste = false
}
function updateDraft(text: string) {
  const editor = editorRef.value?.editor
  if (editor?.view.composing) return
  attachmentRefused.value = undefined
  emit('draft', editor ? normalizeClaudeAgentDraftText(editor.state.doc, text) : text)
}
function leaveEditor(event: KeyboardEvent) {
  const editor = editorRef.value?.editor
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229 || editor?.view.composing || !editor?.view.dom.contains(event.target as Node)) return
  if (!offers.value.length && bridge?.handleVimKey(event)) return
  event.preventDefault(); event.stopPropagation()
  if (offers.value.length) bridge?.dismissCompletions()
  else if (!submitting.value) emit('leave')
}
async function openNativeSettings() {
  const active = bridge, open = props.openSettings
  if (submissionBlocked.value || !active || !open) return
  const revision = active.revision
  submitting.value = true; emit('pending', true); problem.value = undefined
  try {
    if (!await active.settle() || active.revision !== revision || bridge !== active || props.disabled || !alive) throw Error('Agent input changed. Open settings again.')
    await open()
  } catch (error) { if (alive && bridge === active) problem.value = error instanceof Error ? error.message : 'Claude settings could not be opened' }
  finally { submitting.value = false; emit('pending', false) }
}
async function submit() {
  if (submissionBlocked.value || agentDraftTooLong.value || !bridge) return
  const editor = editorRef.value?.editor, active = bridge
  if (!editor) return
  const { mountId, attachmentId } = props
  const sameEditor = () => alive && !editor.isDestroyed && editorRef.value?.editor === editor
  const current = () => sameEditor() && bridge === active && props.mountId === mountId && props.attachmentId === attachmentId
  const staging = !!props.hasAttachments
  let submittedDraft: ReturnType<typeof trackNativeSubmittedDraft> | undefined
  submitting.value = true; emit('pending', true); problem.value = undefined
  try {
    const settled = staging ? await active.settleLocalDraft() : await active.settle()
    if (!settled || !current() || props.disabled || staging !== !!props.hasAttachments) throw Error(props.audience === 'background' ? 'Background input changed. Send again.' : 'Agent input changed. Send again.')
    const text = active.readDraft()?.text ?? ''
    if (!text.trim() && !staging) return
    const doc = editor.state.doc
    submittedDraft = trackNativeSubmittedDraft(editor, doc)
    const result = await props.send(text)
    if (!current() || result && ('commandPending' in result || 'draftRetained' in result)) return
    if (result && 'text' in result) {
      const applied = editor.state.doc === doc && active.fillDraft({ mode: 'replace', text: result.text }, active.revision)
      problem.value = applied ? `Removed ${result.removed} invisible character${result.removed === 1 ? '' : 's'}. Review the message before sending.` : 'The earlier message contained invisible characters. Your newer draft was kept; review it before sending.'
      return
    }
    const accepted = !!result && 'accepted' in result
    if (accepted && editor.view.composing) {
      await waitForSubmittedDraftComposition(editor, current)
      if (!current()) return
    }
    if (editor.state.doc === doc) {
      editor.chain().setMeta('claude-prompt-by', 'app').clearContent(true).run()
      emit('draft', '')
    } else if (accepted) {
      submittedDraft?.removeAcceptedPrefix()
    }
  } catch (error) {
    if (current() || staging && sameEditor()) {
      problem.value = error instanceof Error ? error.message : (props.audience === 'background' ? 'Background message could not be sent' : 'Agent message could not be sent')
    }
  } finally {
    submittedDraft?.dispose()
    submitting.value = false
    emit('pending', false)
  }
}
function canGrantPaneFocus() {
  const editor = editorRef.value?.editor
  return !!editor && editor.isFocused && editor.view.dom === document.activeElement && editor.isEmpty && !editor.view.composing && !submissionBlocked.value
    && !props.hasAttachments && !props.confirmationPending && !offers.value.length
}
defineExpose({ focus: () => editorRef.value?.editor?.commands.focus(), canGrantPaneFocus })
onBeforeUnmount(() => {
  const editor = editorRef.value?.editor
  if (editor && adoptedEditor === editor) { const snapshot = captureClaudeAgentDraft(editor, editor.view.composing ? committedState : undefined); if (snapshot) { if (snapshot.text !== props.draft) emit('draft', snapshot.text); emit('draft-snapshot', snapshot) } }
  alive = false; bridge?.dispose()
})
</script>

<style scoped>
.native-agent-composer { max-height: max(7rem, calc(var(--agent-available-height, 32rem) - var(--agent-composer-history-reserve, 10rem))); }
.native-agent-composer--tools { max-height: max(7rem, calc(var(--agent-available-height, 32rem) - var(--agent-composer-history-reserve, 11rem))); }
.native-agent-composer :deep([data-testid="composer-session-strip"]) { padding: .5rem 1rem; }
/* Give a fitted field's label and editor room inside the separate Session tools viewport. */
.native-agent-composer--tools:not(.native-agent-composer--background) :deep([data-testid="composer-session-strip"]) { padding-block: .25rem; }
.native-agent-composer--tools:not(.native-agent-composer--background) :deep(.native-extension-surface) {
  padding-block: .25rem;
  scroll-padding-block: 2px;
}
.native-agent-composer--tools:not(.native-agent-composer--background) :deep(.native-extension-surface .native-field) { gap: .25rem; }
.native-agent-composer--tools:not(.native-agent-composer--background) :deep(.native-extension-surface .native-field-hint) { line-height: 1rem; }
.native-agent-body--background-tools { display: block; overflow-y: auto; overscroll-behavior: contain; }
.native-agent-body--background-tools .native-agent-draft-scroll { overflow: visible; }
.native-agent-notices :deep(section) { padding: .25rem 1rem; }
.native-agent-notices :deep([data-native-toast]) { padding-block: .25rem; }
/* The draft viewport owns scrolling; inherited input-theme overflow must not add another. */
.native-agent-composer :deep(.native-agent-editor .ProseMirror) { min-height: 24px; max-height: none; overflow: visible; padding: 0; }
.native-agent-composer :deep(.native-strip--open) { min-height: 0; }
/* Keep the editor mounted so Cancel restores the same draft and selection. */
.native-agent-composer--confirming { min-height: 0; max-height: 4rem; flex-shrink: 0; }
.native-agent-composer--confirming :deep(.native-agent-editor) { min-height: 0; }

/* Use the compact vertical spacing for structured drafts in taller Agent panes as well.
   The transcript keeps its minimum height and long drafts still use their own scrollbar. */
@container claude-agent-pane (height > 24rem) {
  .native-agent-composer:has(.native-agent-editor :is(h1, h2, h3, pre, ul, ol, blockquote)):not(.native-agent-composer--tools, .native-agent-composer--background, .native-agent-composer--confirming) {
    margin-bottom: .5rem;
  }
  .native-agent-composer:has(.native-agent-editor :is(h1, h2, h3, pre, ul, ol, blockquote)):not(.native-agent-composer--tools, .native-agent-composer--background, .native-agent-composer--confirming) :deep([data-testid="composer-session-strip"]),
  .native-agent-composer:has(.native-agent-editor :is(h1, h2, h3, pre, ul, ol, blockquote)):not(.native-agent-composer--tools, .native-agent-composer--background, .native-agent-composer--confirming) .native-agent-actions {
    padding-block: .25rem;
  }
  .native-agent-composer:has(.native-agent-editor :is(h1, h2, h3, pre, ul, ol, blockquote)):not(.native-agent-composer--tools, .native-agent-composer--background, .native-agent-composer--confirming) :deep(.native-agent-editor) {
    padding-block: .5rem;
  }
}

@container claude-agent-pane (max-height: 24rem) {
  .native-agent-composer { margin-bottom: 0; }
  .native-agent-composer--tools { margin-bottom: .25rem; }
  .native-agent-actions { padding-block: .25rem; }
  /* The draft already has top padding beneath the collapsed status strip. */
  .native-agent-composer:not(.native-agent-composer--tools) :deep([data-testid="composer-session-strip"]) { padding-block: .25rem 0; }
  /* Rich drafts need reading space without hiding native status or the transcript. */
  .native-agent-composer:has(.native-agent-editor :is(h1, h2, h3, pre, ul, ol, blockquote)):not(.native-agent-composer--tools) {
    max-height: max(7rem, calc(var(--agent-available-height, 32rem) - var(--agent-composer-history-reserve, 8.5rem)));
    margin-bottom: 0;
  }
  .native-agent-composer:has(.native-agent-editor :is(h1, h2, h3, pre, ul, ol, blockquote)):not(.native-agent-composer--tools) :deep([data-testid="composer-session-strip"]) { padding-block: .25rem; }
  .native-agent-composer:has(.native-agent-editor :is(h1, h2, h3, pre, ul, ol, blockquote)):not(.native-agent-composer--tools) .native-agent-actions { padding-block: .25rem; }
  .native-agent-composer :deep(.native-agent-editor) { min-height: 2.5rem; padding-block: .5rem; }
}
</style>
