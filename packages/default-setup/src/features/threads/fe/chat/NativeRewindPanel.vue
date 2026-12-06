<template>
  <section ref="region" class="mx-4 mb-3 flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-white/10 bg-[#202022]"
    role="dialog" aria-label="Claude Code Rewind" :aria-busy="state?.status === 'pending' || openingTerminal || (!snapshot && !state?.problem && !slow)" @keydown.esc.stop.prevent="cancel">
    <header class="flex shrink-0 items-center justify-between gap-2 border-b border-white/10 px-3 py-2">
      <h3 class="text-sm font-medium text-neutral-100">Rewind</h3>
      <div class="flex flex-wrap items-center justify-end gap-1">
        <button v-if="canOpenTerminal && (snapshot?.stage === 'history' || openingTerminal && !slow)" type="button"
          class="rounded-md px-2 py-1 text-xs text-neutral-200 enabled:hover:bg-white/10"
          :disabled="disabled" @click="emit('open-terminal')">{{ openingTerminal ? 'Opening terminal…' : 'Open terminal' }}</button>
        <button ref="cancelButton" type="button" class="rounded-md px-2 py-1 text-xs text-neutral-200 enabled:hover:bg-white/10"
          :disabled="disabled" @click="cancel">{{ snapshot?.stage === 'options' ? 'Back' : 'Cancel' }}</button>
      </div>
    </header>
    <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-2" @keydown="moveFocus">
      <p v-if="state?.problem" role="alert" class="mb-2 text-xs text-red-300">{{ state.problem }}</p>
      <div v-if="slow && !snapshot" class="flex flex-wrap items-center gap-2">
        <p role="status" class="text-xs text-neutral-400">Claude hasn’t shown the history yet. You can run /rewind in the terminal. Your draft stays here.</p>
        <button type="button" class="rounded-md border border-white/15 px-3 py-1.5 text-xs text-white enabled:hover:bg-white/10 disabled:opacity-50"
          :disabled="disabled" @click="emit('open-terminal')">{{ openingTerminal ? 'Opening terminal…' : 'Open terminal' }}</button>
      </div>
      <p v-else-if="!snapshot && !state?.problem" role="status" class="text-xs text-neutral-400">{{ state?.status === 'pending' ? 'Restoring the previous session…' : 'Opening Claude’s history…' }}</p>
      <template v-if="snapshot?.stage === 'history'">
        <p class="mb-2 text-xs text-neutral-400">Choose a point in the main conversation.</p>
        <ul class="space-y-1">
          <li v-for="row in snapshot.rows" :key="row.id">
            <button type="button" class="block w-full rounded-md border border-transparent px-2 py-1.5 text-left text-xs text-neutral-200 enabled:hover:bg-white/10 focus-visible:border-blue-400"
              :data-rewind-target="row.index" :disabled="disabled || row.kind === 'previous_session' && !canResumePrevious" @click="chooseRow(row.id)">
              <span class="block whitespace-pre-line [overflow-wrap:anywhere]">{{ row.text }}</span>
              <span v-if="row.filesChanged !== undefined" class="mt-0.5 block text-neutral-400">{{ row.filesChanged === null ? 'No code restore' : row.filesChanged === 0 ? 'No code changes' : row.filesChanged === 1 ? '1 file changed' : row.filesChanged + ' files changed' }}</span>
            </button>
          </li>
        </ul>
      </template>
      <template v-else-if="snapshot?.stage === 'options'">
        <p class="text-xs text-neutral-400">Restore to the point before this message.</p>
        <p class="my-2 rounded-md border border-white/10 px-2 py-1.5 text-xs text-neutral-200 [overflow-wrap:anywhere]">{{ snapshot.text }}</p>
        <div class="flex flex-wrap gap-2">
          <button v-for="option in restoreChoices" :key="option.choice" type="button"
            class="rounded-md border border-white/15 px-3 py-1.5 text-xs text-white enabled:hover:bg-white/10 disabled:opacity-50"
            :disabled="disabled" @click="restore(option.choice)">{{ option.label }}</button>
        </div>
        <template v-if="snapshot.files">
          <p class="mt-2 text-xs text-neutral-300 break-words">
            Code restore affects {{ snapshot.files.names.join(', ') }}<template v-if="snapshot.files.count > snapshot.files.names.length"> and {{ snapshot.files.count - snapshot.files.names.length }} more</template>.
            <span class="whitespace-nowrap">+{{ snapshot.files.insertions }} −{{ snapshot.files.deletions }}</span>
          </p>
          <p class="mt-1 text-xs text-neutral-400">Rewind leaves files edited manually or through Bash untouched.</p>
        </template>
        <template v-if="summaryChoices.length">
          <div class="mt-3 flex flex-wrap gap-2 border-t border-white/10 pt-3">
            <button v-for="option in summaryChoices" :key="option.direction" type="button"
              class="rounded-md border border-white/15 px-3 py-1.5 text-xs text-white aria-pressed:bg-white/15 enabled:hover:bg-white/10 disabled:opacity-50"
              :aria-pressed="summaryDirection === option.direction" :disabled="disabled"
              @click="selectSummary(option.direction)">{{ option.label }}</button>
          </div>
          <form v-if="summaryDirection" class="mt-2 flex flex-wrap items-end gap-2" @submit.prevent="summarize">
            <label class="min-w-44 flex-1 text-xs text-neutral-300">
              Summary context (optional)
              <input ref="summaryInput" v-model="summaryContexts[summaryDirection]" :disabled="disabled" maxlength="2048"
                type="text" class="mt-1 w-full rounded-md border border-white/15 bg-black/20 px-2 py-1.5 text-neutral-100" />
            </label>
            <button type="submit" :disabled="disabled" class="rounded-md border border-white/15 px-3 py-1.5 text-xs text-white enabled:hover:bg-white/10 disabled:opacity-50">
              Summarize
            </button>
          </form>
        </template>
        <p v-if="hasTerminalOnlyChoices" class="mt-2 text-xs text-neutral-400">Open the expanded terminal for the other Rewind options.</p>
      </template>
      <p v-else-if="snapshot?.stage === 'notice'" role="status" class="whitespace-pre-line text-xs text-neutral-300">{{ snapshot.paragraphs.join('\n') }}</p>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type { ClaudeRewindAction, ClaudeRewindSnapshot } from '#features/code/common/native-rewind.ts'

const props = defineProps<{canResumePrevious?: boolean; canOpenTerminal?: boolean; openingTerminal?: boolean; state?: {status: 'pending' | 'ready' | 'error'; snapshot?: ClaudeRewindSnapshot; problem?: string}}>()
const emit = defineEmits<{action: [value: ClaudeRewindAction]; dismiss: []; 'open-terminal': []}>()
const snapshot = computed(() => props.state?.snapshot)
const disabled = computed(() => props.openingTerminal || props.state?.status === 'pending' || (snapshot.value?.stage !== 'notice' && snapshot.value?.disabled === true))
const revealWaitElapsed = ref(false)
let revealTimer: ReturnType<typeof setTimeout> | undefined
// Each panel gets one reveal window. Native redraws can briefly replace or withdraw its history.
onMounted(() => { revealTimer = setTimeout(() => { revealWaitElapsed.value = true }, 8000) })
onUnmounted(() => clearTimeout(revealTimer))
const slow = computed(() => revealWaitElapsed.value && props.canOpenTerminal && !snapshot.value
  && props.state?.status !== 'pending' && !props.state?.problem)
type RestoreChoice = NonNullable<Extract<ClaudeRewindAction, {kind:'restore'}>['choice']>
const restoreChoices = computed(() => {
  const current = snapshot.value
  if (current?.stage !== 'options') return []
  return current.options.flatMap<{choice:RestoreChoice;label:string}>(({value,label,input}) =>
    !input && (value === 'conversation' || current.files && (value === 'code' || value === 'both')) ? [{choice:value,label}] : [])
})
const hasTerminalOnlyChoices = computed(() => {
  const current = snapshot.value
  return current?.stage === 'options' && current.options.some(option =>
    (!current.files && (option.value === 'code' || option.value === 'both')) || (option.input && !summaryDirectionFor(option.value)))
})
type SummaryDirection = Extract<ClaudeRewindAction, {kind:'summarize'}>['direction']
function summaryDirectionFor(value: string): SummaryDirection | undefined {
  if (value === 'summarize') return 'from'
  if (value === 'summarize_up_to') return 'up_to'
}
const summaryChoices = computed(() => {
  const current = snapshot.value
  if (current?.stage !== 'options') return []
  return current.options.flatMap(({value,label,input}) => {
    const direction = summaryDirectionFor(value)
    return input && direction ? [{direction,label}] : []
  })
})
const summaryDirection = ref<SummaryDirection>()
const summaryContexts = ref<Record<SummaryDirection,string>>({from:'',up_to:''})
const summaryInput = ref<HTMLInputElement>()
async function selectSummary(direction: SummaryDirection) {
  summaryDirection.value = direction
  await nextTick()
  summaryInput.value?.focus()
}
function summarize() {
  const direction = summaryDirection.value
  if (!disabled.value && direction && snapshot.value?.stage === 'options' && summaryChoices.value.some(option => option.direction === direction)) {
    emit('action',{kind:'summarize',revision:snapshot.value.revision,direction,context:summaryContexts.value[direction]})
  }
}
watch(() => snapshot.value?.stage === 'options' ? snapshot.value.selectedId : undefined, (id, previous) => {
  if (id && id !== previous) {
    summaryDirection.value = undefined
    summaryContexts.value = {from:'',up_to:''}
  }
})
const region = ref<HTMLElement>()
const cancelButton = ref<HTMLButtonElement>()
function cancel() {
  if (disabled.value) return
  if (snapshot.value) emit('action', {kind:'cancel',revision:snapshot.value.revision})
  else emit('dismiss')
}
function chooseRow(id: string) {
  if (!disabled.value && snapshot.value?.stage === 'history') emit('action',{kind:'row',id,revision:snapshot.value.revision})
}
function restore(choice: RestoreChoice) {
  if (!disabled.value && snapshot.value?.stage === 'options') emit('action',{kind:'restore',revision:snapshot.value.revision,choice})
}
function moveFocus(event: KeyboardEvent) {
  if (!['ArrowDown','ArrowUp','Home','End'].includes(event.key) || snapshot.value?.stage !== 'history') return
  const buttons = [...region.value?.querySelectorAll<HTMLButtonElement>('[data-rewind-target]:enabled') ?? []]
  if (!buttons.length || !(event.target instanceof HTMLButtonElement) || !buttons.includes(event.target)) return
  event.preventDefault()
  const index = buttons.indexOf(event.target)
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : index + (event.key === 'ArrowDown' ? 1 : -1)
  buttons[Math.max(0, Math.min(buttons.length - 1, next))]?.focus()
}
watch(() => snapshot.value?.stage, async (stage) => {
  if (!stage) return
  await nextTick()
  const selected = snapshot.value?.stage === 'history' ? snapshot.value.selectedIndex : undefined
  const row = selected === undefined ? undefined : region.value?.querySelector<HTMLButtonElement>(`[data-rewind-target="${selected}"]:enabled`)
  const focusTarget = row ?? cancelButton.value
  focusTarget?.focus()
})
</script>
