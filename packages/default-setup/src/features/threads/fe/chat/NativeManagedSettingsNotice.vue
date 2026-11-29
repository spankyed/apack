<template>
  <details ref="notice" data-native-managed-settings class="managed-settings-notice relative mx-4 my-2 min-h-0 shrink-0 rounded-lg border border-amber-500/25 bg-amber-500/5 text-xs text-amber-100">
    <summary ref="summary" class="cursor-pointer px-3 py-2" :class="{ 'managed-settings-summary--recheck': canRecheck }">Claude Code reported settings warnings</summary>
    <div role="region" aria-label="Settings warning details" tabindex="0"
      :class="{ 'managed-settings-details--single': diagnostics.length === 1 && recheck?.status !== 'error' }"
      class="managed-settings-details max-h-40 space-y-2 overflow-y-auto overscroll-contain px-3 pb-2 focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-2">
      <p v-if="recheck?.status === 'error'" role="alert" class="break-words text-amber-200">{{ recheck.problem }}</p>
      <div v-for="(diagnostic, index) in diagnostics" :key="index" class="whitespace-pre-wrap break-words">
        <p class="font-mono text-amber-200">{{ diagnostic.file }}</p>
        <p>{{ diagnostic.message }}</p>
        <p v-if="diagnostic.path" class="mt-1 font-mono text-amber-200/70">{{ diagnostic.path }}</p>
      </div>
    </div>
    <button v-if="canRecheck" ref="recheckButton" type="button"
      class="absolute end-3 top-1.5 rounded px-1 py-0.5 underline hover:text-white focus-visible:outline focus-visible:outline-2 aria-disabled:opacity-50"
      :aria-disabled="recheck?.status === 'pending'" @click="requestRecheck">{{ recheck?.status === 'pending' ? 'Rechecking…' : 'Recheck settings' }}</button>
  </details>
</template>
<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import type { ClaudeManagedSettingsDiagnostic } from '#features/code/be/services/claude-code/ui-controls.ts'
const props = defineProps<{
  diagnostics: ClaudeManagedSettingsDiagnostic[]
  canRecheck?: boolean
  recheck?: import('../../be/claude-terminal-views.ts').ClaudeTerminalViewSnapshot['policyRecheck']
}>()
const emit = defineEmits<{ recheck: []; 'return-focus': [] }>()
const notice = ref<HTMLDetailsElement | null>(null)
const summary = ref<HTMLElement | null>(null)
const recheckButton = ref<HTMLButtonElement | null>(null)

function requestRecheck() {
  if (props.canRecheck && props.recheck?.status !== 'pending') emit('recheck')
}

watch(() => props.canRecheck, eligible => {
  if (!eligible && recheckButton.value === document.activeElement) summary.value?.focus({ preventScroll: true })
})

onBeforeUnmount(() => {
  if (notice.value?.contains(document.activeElement)) emit('return-focus')
})
</script>


<style scoped>
.managed-settings-notice[open] > .managed-settings-summary--recheck {
  padding-inline-end: 9rem;
}

@media (max-height: 700px) {
  /* Keep the warning and native error in one scroll area, above the draft. */
  .managed-settings-details {
    max-height: clamp(2.5rem, calc(50dvh - 16rem), 4.5rem);
    overflow-wrap: anywhere;
  }

  .managed-settings-details--single {
    max-height: clamp(2.5rem, calc(50dvh - 14rem), 5rem);
  }
}
</style>
