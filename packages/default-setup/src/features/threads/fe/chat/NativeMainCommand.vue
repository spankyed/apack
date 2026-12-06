<template>
  <NativeBackgroundReview v-if="state?.status === 'panel' && state.panel?.commandName === 'background'" :key="state.panel.id" :panel-id="state.panel.id" :state="state.backgroundReview" @answer="emit('background', $event)" />
  <NativeIdePanel v-else-if="state?.status === 'panel' && state.panel?.commandName === 'ide'" :key="state.panel.id" :state="state.settings" @operate="settingsOperation" @close="emit('panel')" />
  <NativeHelpPanel v-else-if="state?.status === 'panel' && state.panel?.commandName === 'help'" :key="state.panel.id" :state="state.settings" @operate="settingsOperation" @close="emit('panel')" />
  <NativeSettingsPanel v-else-if="state?.status === 'panel' && state.panel && ['config','model','status','usage','theme'].includes(state.panel.commandName)" :key="state.panel.id" :subject="state.panel.commandName === 'model' ? 'model' : state.panel.commandName === 'theme' ? 'theme' : 'settings'" :state="state.settings" @operate="settingsOperation" @close="emit('panel')" />
  <NativePermissionsPanel v-else-if="state?.status === 'panel' && state.panel && ['permissions','add-dir'].includes(state.panel.commandName) && terminalPanel !== state.panel.id" :key="state.panel.id" :state="state.settings" :directory-dialog="state.panel.commandName === 'add-dir'" @operate="emit('settings', $event)" @terminal="terminalPanel = state?.panel?.id" />
  <NativeCommandPanel v-else-if="state?.status === 'panel' && state.panel" :name="state.panel.commandName" :close-label="state.panel.commandName === 'tasks' && mcpInputRequired ? 'Answer MCP request' : undefined" :owner-id="ownerId" :terminal-session="terminalSession" :input-blocked="inputBlocked" @input="emit('panel', $event)" @close="emit('panel')" @resize="emit('resize', $event)" />
  <section v-else-if="state?.status === 'command_output' && state.output && !dismissed" aria-label="Native command output" class="mx-4 mb-3 flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-white/10 bg-white/[0.025]">
    <header class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-white/10 px-3 py-2">
      <span class="text-xs text-neutral-400">/{{ state.output.commandName }}</span>
      <div class="flex flex-wrap gap-2">
        <button v-if="hasNativeVoice" type="button" class="rounded-lg bg-blue-600 px-2 py-1 text-xs text-white hover:bg-blue-500 focus-visible:outline focus-visible:outline-blue-300 disabled:opacity-40" :disabled="inputBlocked" @click="emit('open-native-voice')">Open Claude voice</button>
        <button type="button" class="rounded-lg px-2 py-1 text-xs text-neutral-400 hover:bg-white/5 hover:text-neutral-200" @click="emit('expand', !expanded)">{{ expanded ? 'Show composer' : 'Expand output' }}</button>
        <button type="button" class="rounded-lg px-2 py-1 text-xs text-neutral-400 hover:bg-white/5 hover:text-neutral-200" @click="emit('dismiss')">Back to messages</button>
      </div>
    </header>
    <div role="region" aria-label="Command result" tabindex="0" class="min-h-0 flex-1 overflow-auto overscroll-contain p-3">
      <NativeTranscriptMessage v-if="frame" :frame="frame" @press="(id, href) => emit('press', id, href)" @field="emit('field', $event)">
        <template v-if="feedbackIssue" #engine><pre class="m-0 whitespace-pre-wrap break-words font-mono text-xs leading-relaxed" :class="frame.component === 'CommandOutput' && frame.isErrored ? 'text-red-300' : 'text-neutral-300'"><FeedbackIssueText /></pre></template>
      </NativeTranscriptMessage>
      <pre v-else :class="state.output.text.includes('\n') ? 'whitespace-pre' : 'whitespace-pre-wrap break-words'" class="text-xs leading-relaxed text-neutral-300"><FeedbackIssueText v-if="feedbackIssue" /><template v-else>{{ state.output.text }}</template></pre>
    </div>
  </section>
  <section v-else-if="state?.status === 'confirmation' || state?.status === 'deciding'" aria-label="Native command confirmation" class="mx-4 mb-3 shrink-0 rounded-xl border border-amber-300/20 bg-amber-300/5 p-3">
    <p class="text-sm text-neutral-200 [overflow-wrap:anywhere]">{{ state.command?.title }}</p>
    <div class="mt-3 flex flex-wrap gap-2"><button ref="cancel" type="button" :disabled="state.status === 'deciding'" class="rounded-lg border border-white/10 px-3 py-1.5 text-xs text-neutral-300 hover:bg-white/5 disabled:opacity-40" @click="emit('decide', 'cancel')">Cancel</button><button type="button" :disabled="state.status === 'deciding'" class="rounded-lg bg-blue-600 px-3 py-1.5 text-xs text-white hover:bg-blue-500 disabled:opacity-40" @click="emit('decide', 'confirm')">{{ state.command?.confirmLabel }}</button></div>
  </section>
  <p v-else-if="state?.status === 'pending'" role="status" class="mx-4 mb-2 shrink-0 text-xs text-neutral-400">Running native command…</p>
</template>
<script setup lang="ts">
import NativeBackgroundReview from './NativeBackgroundReview.vue'
import { computed, h, nextTick, ref, watch } from 'vue'
import { openLink } from '@apackdev/sdk/fe'
import type { ClaudeUiMountState } from '#features/code/be/services/claude-code/ui-presentation.ts'
import NativeTranscriptMessage from './NativeTranscriptMessage.vue'
import type { ClaudeUiTranscriptFrame, ClaudeUiFieldEvent } from '#features/code/be/services/claude-code/ui-presentation.ts'
import NativeCommandPanel from './NativeCommandPanel.vue'
import NativeSettingsPanel from './NativeSettingsPanel.vue'
import NativeHelpPanel from './NativeHelpPanel.vue'
import NativeIdePanel from './NativeIdePanel.vue'
import NativePermissionsPanel from './NativePermissionsPanel.vue'
const props = defineProps<{ state?: ClaudeUiMountState['agentInput']; frame?: ClaudeUiTranscriptFrame; ownerId: string; mcpInputRequired?: boolean; inputBlocked?: boolean; terminalSession?: import('#features/code/common/native-terminal.ts').ClaudeNativeTerminalSession; dismissed: boolean; expanded: boolean }>()
const emit = defineEmits<{ background: [request: { panelId: string; revision: string; decision: 'confirm' | 'cancel' }]; settings: [request: import('#features/code/common/native-settings.ts').ClaudeSettingsRequest]; press: [id: string, href?: string]; field: [event: ClaudeUiFieldEvent]; panel: [text?: string]; resize: [size: import('#features/code/common/native-terminal.ts').ClaudeNativeTerminalSize]; decide: [decision: 'confirm' | 'cancel']; dismiss: []; expand: [value: boolean]; 'open-native-voice': [] }>()
function settingsOperation(action: import('#features/code/common/native-settings.ts').ClaudeSettingsOperation) { emit('settings', { requestId: crypto.randomUUID(), action }) }
const FeedbackIssueText = () => {
  const issue = feedbackIssue.value
  if (!issue) return
  const openIssue = (event: MouseEvent) => {
    event.preventDefault()
    openLink(feedbackIssueUrl)
  }
  return [
    issue.before,
    h('a', {
      href: feedbackIssueUrl,
      class: 'text-blue-400 underline focus-visible:outline focus-visible:outline-current',
      onClick: openIssue,
      onAuxclick: (event: MouseEvent) => { if (event.button === 1) openIssue(event) },
    }, feedbackIssueUrl),
    issue.after,
  ]
}
const hasNativeVoice = computed(() => {
  const output = props.state?.output
  // The pinned native command reports refusal as ordinary text too. Only its
  // successful enable result offers the terminal shortcut, with no recording on click.
  return output?.commandName === 'voice' && !output.isErrored
    && /^Voice mode enabled \((?:hold|tap)\)\./u.test(output.text)
})
const terminalPanel = ref<string>()
const cancel = ref<HTMLButtonElement>()
const feedbackIssueUrl = 'https://github.com/anthropics/claude-code/issues'
const feedbackIssue = computed(() => {
  const output = props.state?.output
  if (output?.commandName !== 'feedback') return
  const text = props.frame?.displayText ?? output.text
  const offset = text.indexOf(' ' + feedbackIssueUrl)
  if (offset < 0) return
  const start = offset + 1
  const after = text.slice(start + feedbackIssueUrl.length)
  if (!/^(?:[.!?,;:]?(?:\s|$))/.test(after)) return
  return { before: text.slice(0, start), after }
})
watch(() => props.state?.status, async status => { if (status === 'confirmation') { await nextTick(); cancel.value?.focus({ preventScroll: true }) } })
</script>
