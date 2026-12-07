<template>
  <div class="rounded-md p-2" data-native-theme-surface :style="surfacePaint">
    <div v-if="rows" class="space-y-1 font-mono text-xs leading-5">
      <div v-for="(row,index) in rows" :key="index" data-native-theme-row class="flex min-w-0 gap-2">
        <span aria-hidden="true" class="shrink-0 opacity-70">{{ row.kind === ' ' ? ' ' : row.kind }}</span>
        <code class="min-w-0 whitespace-pre-wrap break-words"><span v-for="(span,part) in row.spans" :key="part" :style="span.style">{{ span.text }}</span></code>
      </div>
    </div>
    <p v-else role="alert">Claude Code's painted sample could not be matched to its source lines.</p>
    <p v-if="preview.caption" class="mt-2 break-words opacity-80">{{ preview.caption }}</p>
  </div>
</template>
<script setup lang="ts">
import { computed } from 'vue'
import { claudeUiColor } from './native-ui-paint.ts'
import { applyClaudePreviewContrast, projectClaudeThemePreview } from './native-theme-preview.ts'
const props=defineProps<{preview:{theme:{text:string;inverseText:string};text:string;ansi?:string;lines:string[];caption:string}; matchTerminalContrast?: boolean}>()
const surfacePaint = computed(() => ({
  color: claudeUiColor(props.preview.theme.text),
  backgroundColor: claudeUiColor(props.preview.theme.inverseText),
}))
const rows = computed(() => {
  const sample = projectClaudeThemePreview(props.preview.lines, props.preview.ansi ?? props.preview.text)
  if (!sample || !props.matchTerminalContrast) return sample
  return applyClaudePreviewContrast(sample, surfacePaint.value)
})
</script>
