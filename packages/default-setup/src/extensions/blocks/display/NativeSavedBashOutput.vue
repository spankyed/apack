<template>
  <button ref="trigger" type="button" aria-haspopup="dialog"
    class="mb-1 inline-flex items-center gap-1.5 rounded-md border border-neutral-700 px-2 py-1 text-xs text-blue-300 hover:bg-neutral-700/40 focus-visible:outline focus-visible:outline-blue-400"
    @click.stop="showOutput">
    <ArrowRight class="h-3 w-3 shrink-0" />Open full output
  </button>
  <dialog ref="dialog" :aria-labelledby="titleId"
    class="m-auto w-[calc(100vw-2rem)] max-w-5xl bg-transparent p-0 text-neutral-200 backdrop:bg-black/60"
    @click.stop @keydown.stop @cancel.prevent="closeOutput()">
    <section class="flex h-[min(76dvh,48rem)] flex-col overflow-hidden rounded-xl border border-white/15 bg-neutral-900 shadow-xl">
      <header class="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-white/10 px-4 py-2">
        <h2 :id="titleId" class="text-sm font-semibold">Bash output</h2>
        <div class="flex gap-2 text-sm">
          <button type="button" class="rounded-md px-3 py-2 text-blue-300 hover:bg-white/10 focus-visible:outline focus-visible:outline-blue-400"
            @click="openInCode">Open in Code</button>
          <button type="button" autofocus class="rounded-md px-3 py-2 hover:bg-white/10 focus-visible:outline focus-visible:outline-blue-400"
            @click="closeOutput()">Close</button>
        </div>
      </header>
      <div class="relative isolate min-h-0 grow overflow-hidden" :aria-busy="loading">
        <SimpleMonacoEditor v-if="output !== undefined" :model-value="output" language="plaintext" read-only
          :options="editorOptions" />
        <p v-else-if="problem" role="alert" class="m-4 text-sm text-amber-200">{{ problem }}</p>
        <p v-else-if="loading" role="status" class="m-4 text-sm text-neutral-400">Loading saved output…</p>
      </div>
    </section>
  </dialog>
</template>

<script setup lang="ts">
import { ArrowRight } from 'lucide-vue-next'
import { onBeforeUnmount, ref, useId, watch } from 'vue'
import SimpleMonacoEditor from '@apackdev/ui/components/SimpleMonacoEditor'
import { ask } from '#generated/events.ts'
import { openSurface } from '#generated/fe.ts'

const props = defineProps<{ path: string }>()
const titleId = useId()
const trigger = ref<HTMLButtonElement>()
const dialog = ref<HTMLDialogElement>()
const output = ref<string>()
const problem = ref<string>()
const loading = ref(false)
const editorOptions = {
  ariaLabel: 'Saved Bash output',
  lineNumbers: 'on',
  wordWrap: 'on',
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
} as const
let request: AbortController | undefined

async function showOutput() {
  if (!dialog.value || dialog.value.open) return
  dialog.value.showModal()
  loading.value = true
  const current = new AbortController()
  request = current
  const readError = 'Apack couldn’t read the saved Bash output.'
  try {
    const result = await ask('code', { type: 'explorer.READ_FILE', path: props.path, watch: false }, { signal: current.signal })
    if (current.signal.aborted) return
    if (result.ok && !result.value.isBinary) {
      output.value = result.value.content
    } else {
      problem.value = result.ok ? 'The saved output isn’t a text file.' : readError
    }
  } catch {
    if (!current.signal.aborted) problem.value = readError
  } finally {
    if (!current.signal.aborted) loading.value = false
  }
}

function clearOutput() {
  request?.abort()
  request = undefined
  output.value = undefined
  problem.value = undefined
  loading.value = false
}

function closeOutput(restoreFocus = true) {
  if (!dialog.value?.open) return
  clearOutput()
  dialog.value.close()
  if (restoreFocus && trigger.value?.isConnected) trigger.value.focus()
}

function openInCode() {
  closeOutput(false)
  openSurface('code', { type: 'explorer.OPEN_FILE', path: props.path })
}

watch(() => props.path, () => closeOutput())
onBeforeUnmount(clearOutput)
</script>
