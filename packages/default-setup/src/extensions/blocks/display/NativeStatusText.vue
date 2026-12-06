<template>
  <component :is="as ?? 'span'" class="native-status-text whitespace-pre-wrap font-mono" :class="as === 'pre' ? 'break-words' : '[overflow-wrap:anywhere]'">
    <template v-for="(span, index) in spans" :key="(span.href ?? '') + ':' + index">
      <a v-if="span.href" :href="span.href" :style="span.style" @click.prevent="open($event, span.href)"
        @auxclick.prevent="open($event, span.href)">{{ span.text }}</a>
      <span v-else :style="span.style">{{ span.text }}</span>
    </template>
  </component>
</template>
<script setup lang="ts">
import { computed } from 'vue'
import { parseClaudeStatus } from './native-status-text.ts'
import { openProgramLink } from '#extensions/terminal/pool.ts'
const props = defineProps<{ text: string; as?: 'pre'; terminalLinks?: boolean }>()
const spans = computed(() => parseClaudeStatus(props.text, props.terminalLinks))
function open(event: MouseEvent, href: string) {
  if (event.button === 0 || event.button === 1) openProgramLink(href)
}
</script>


<style scoped>
/* U+23BF subset of Noto Sans CJK JP, f8d157532fbfaeda587e826d4cd5b21a49186f7c.
   Copyright and SIL OFL 1.1 text are embedded in the font. */
@font-face {
  font-family: 'Apack Terminal Branch';
  src: url('./native-terminal-branch.woff') format('woff');
  font-display: swap;
  unicode-range: U+23BF;
}
.native-status-text {
  font-family: 'Apack Terminal Branch', var(--font-mono, monospace);
}
a { color: inherit; text-decoration: underline; }
a:focus-visible { outline: 1px solid currentColor; }
</style>
