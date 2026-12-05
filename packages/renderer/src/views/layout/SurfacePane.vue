<template>
  <ContributionBoundary :key="surface.id" :pack-id="packId" :owner="surface.id" :area="area" :current="isCurrent" :reset-key="target">
    <Router v-if="area === 'canvas'" :key="generation" :views="surface.canvas" :target="target" />
    <component v-else :key="generation" :is="surface[area]" />
  </ContributionBoundary>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import type { Surface } from '@apackdev/sdk/fe';
import { splitRef } from '@apackdev/sdk/ids';
import { useHostState } from '@apackdev/host/fe';
import { fePacks } from '@/runtime/packs';
import ContributionBoundary from './ContributionBoundary.vue';
import Router from './SurfaceRouter.vue';

const props = defineProps<{ surface: Surface; area: 'canvas' | 'panel' | 'chat'; target?: string }>();
const { state: shell } = useHostState('application');
const packId = computed(() => splitRef(props.surface.id)!.packId);
const generation = computed(() => shell.value.data.surfaceGenerations[props.surface.id] ?? 0);
const isCurrent = () => fePacks.surfaceBindings().get(props.surface.id)?.binding === props.surface;
</script>
