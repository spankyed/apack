<template>
  <button type="button"
    class="mb-1 inline-flex items-center gap-1.5 rounded-md border border-neutral-700 px-2 py-1 text-xs text-blue-300 hover:bg-neutral-700/40 focus-visible:outline focus-visible:outline-blue-400"
    @click.stop="openSurface('code', { type: 'explorer.OPEN_FILE', path })">
    <ArrowRight class="h-3 w-3 shrink-0" />Open full output
  </button>
</template>

<script setup lang="ts">
import { ArrowRight } from 'lucide-vue-next'
import { openSurface } from '#generated/fe.ts'

defineProps<{ path: string }>()
</script>
