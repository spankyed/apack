<template>
  <component :is="as ?? 'span'" class="native-status-text whitespace-pre-wrap font-mono" :class="as === 'pre' ? 'break-words' : '[overflow-wrap:anywhere]'">
    <template v-for="run in runs" :key="run.key">
      <span v-if="'span' in run" :style="run.span.style">{{ run.span.text }}</span>
      <a v-else :href="run.href" :style="run.spans.length === 1 ? run.spans[0]?.style : undefined"
        @click.prevent="open($event, run.href)" @auxclick.prevent="open($event, run.href)">
        <template v-if="run.spans.length === 1">{{ run.spans[0]?.text }}</template>
        <template v-else>
          <span v-for="(span, index) in run.spans" :key="index" :style="span.style">{{ span.text }}</span>
        </template>
      </a>
    </template>
  </component>
</template>
<script setup lang="ts">
import { computed } from 'vue'
import { parseClaudeStatus, type ClaudeStatusSpan } from './native-status-text.ts'
import { openProgramLink } from '#extensions/terminal/pool.ts'
const props = defineProps<{ text: string; as?: 'pre'; terminalLinks?: boolean }>()
type StatusRun = { key: string; href: string; spans: ClaudeStatusSpan[] } | { key: string; span: ClaudeStatusSpan }
const runs = computed(() => {
  const result: StatusRun[] = []
  for (const [index, span] of parseClaudeStatus(props.text, props.terminalLinks).entries()) {
    if (!span.href) {
      result.push({ key: `text:${index}`, span })
      continue
    }
    // An OSC link can contain several ANSI styles, with one focus and activation target.
    const key = `link:${span.linkId}:${span.href}`
    const previous = result.at(-1)
    if (previous && 'spans' in previous && previous.key === key) previous.spans.push(span)
    else result.push({ key, href: span.href, spans: [span] })
  }
  return result
})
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
