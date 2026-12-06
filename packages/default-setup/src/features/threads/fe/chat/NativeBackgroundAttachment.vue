<template>
  <section :aria-label="attachment.teammate ? 'Claude teammate terminals' : 'Background Claude terminal'" class="child-terminal">
    <header>
      <div><h3>{{ attachment.teammate ? 'Teammate terminals' : 'Background session' }}</h3><p :title="attachment.state?.cwd">{{ attachment.status === 'opening' ? 'Opening connection…' : attachment.status === 'closing' ? 'Closing connection…' : attachment.state?.status === 'exited' ? 'Connection ended' : attachment.status === 'error' ? 'Connection unavailable' : attachment.teammate?.recoveryId ? 'Teammate from the earlier Claude process' : attachment.teammate && parentDisconnected ? 'Parent disconnected. Teammate still connected.' : 'Connected to Claude' }}</p></div>
      <div class="child-terminal__controls">
        <button v-if="canReopen && !attachment.teammate && (attachment.status === 'error' || attachment.state?.status === 'exited')"
          type="button" @click="emit('reopen', attachment.requestId)">Reopen session</button>
        <button type="button" :aria-expanded="expanded" @click="emit('toggle-expanded')">{{ expanded ? 'Minimize' : 'Expand' }}</button>
        <button type="button" :disabled="attachment.status === 'closing'" @click="emit('close', attachment.requestId)">{{ attachment.status === 'opening' ? 'Cancel' : 'Close connection' }}</button>
      </div>
    </header>
    <p v-if="attachment.problem" role="alert">{{ attachment.problem }}</p>
    <p v-if="launcherRefusal" role="status" class="child-terminal__refusal">{{ launcherRefusal }}</p>
    <div v-else-if="displayedTerminal" ref="viewport" class="child-terminal__viewport" :aria-label="attachment.teammate ? 'Claude teammate terminal output' : 'Background Claude output'" />
    <p v-if="attachment.status === 'ready' && attachment.state?.status === 'live'" class="child-terminal__hint">{{ attachment.teammate ? 'Close connection to detach. The teammate keeps running.' : 'Closing the terminal does not stop a running background session. Use Stop to end it.' }}</p>
  </section>
</template>
<script setup lang="ts">
import {computed, ref, watch, nextTick, onBeforeUnmount} from 'vue'
import type {ClaudeBackgroundSession} from '#features/code/common/native-background.ts'
import type {ClaudeBackgroundAttachmentView} from '#features/threads/be/claude-terminal-views.ts'
import {mountNativeTerminal} from '#extensions/terminal/pool.ts'
const props = defineProps<{attachment: ClaudeBackgroundAttachmentView; job?: ClaudeBackgroundSession; expanded: boolean; parentDisconnected?: boolean; canReopen?: boolean}>()
const emit = defineEmits<{'toggle-expanded': []; close:[requestId:string]; reopen:[requestId:string]; input:[attachmentId:string,text:string]; resize:[attachmentId:string,size:import('#features/code/common/native-terminal.ts').ClaudeNativeTerminalSize]}>()
const viewport = ref<HTMLElement>()
let terminal: ReturnType<typeof mountNativeTerminal> | undefined, attached: string | undefined
function detach() {terminal?.detach();terminal=undefined;attached=undefined}
const launcherRefusal = computed(() => {
  const {attachment, job} = props
  const state = attachment.state
  if (attachment.teammate || state?.status !== 'exited' || state.exitCode !== 1 || job?.state !== 'failed'
    || !job.failureDetail || state.jobId !== job.id || state.sessionId !== job.sessionId || state.cwd !== job.cwd) return
  // The client exited before its terminal could fit. Present its verified one-line refusal as wrapping text.
  const output = state.output.map(chunk => chunk.text).join('').trimEnd()
  if (output === `Session ${job.id} can't start — ${job.failureDetail}`) return output
})
const displayedTerminal = computed(() => {
  const state = props.attachment.state
  if (launcherRefusal.value || props.attachment.status === 'closing' || props.attachment.teammate && state?.status === 'exited') return
  return state
})
watch(displayedTerminal, async state => {
  if (!state) {detach();return}
  await nextTick()
  if (!viewport.value || displayedTerminal.value?.id !== state.id) return
  if (attached !== state.id) {
    detach();attached=state.id
    terminal = mountNativeTerminal(state.id, state.terminalSession, viewport.value, size => {
      if (props.attachment.state?.id === state.id) emit('resize', state.id, size)
    }, state.inputBlocked === true, {nativeClipboardImages: !!props.attachment.teammate})
    if (props.expanded) terminal.focus()
  }
  terminal?.setInputBlocked(state.inputBlocked===true)
},{immediate:true,flush:'post'})
onBeforeUnmount(detach)
</script>
<style scoped>
.child-terminal {display:flex;flex:1;flex-direction:column;min-width:0;min-height:0;color:#dedbd7}
header {display:flex;flex-shrink:0;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;padding:10px 0}
h3 {font-size:13px;font-weight:600;margin:0} p {font-size:11px;color:#aaa59e;line-height:1.5;overflow-wrap:anywhere}
button {min-height:30px;padding:5px 9px;border:1px solid #ffffff26;border-radius:7px;font-size:11px}button:focus-visible {outline:2px solid #8cabe8;outline-offset:2px}
.child-terminal__viewport {flex:1;min-height:0;min-width:0;overflow:hidden;padding:10px;background:#191919;border:1px solid #ffffff1a;border-radius:10px}
.child-terminal__refusal {margin:0;padding:12px;color:inherit;background:#191919;border:1px solid #ffffff1a;border-radius:10px;font:12px/1.5 monospace}
.child-terminal__controls {display:flex;flex-wrap:wrap;gap:8px;margin-inline-start:auto}
.child-terminal__hint {flex-shrink:0;padding:8px 0;margin:0}
</style>
