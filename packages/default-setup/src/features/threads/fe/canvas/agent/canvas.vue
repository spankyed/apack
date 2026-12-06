<template>
  <div class="flex flex-col h-full bg-neutral-900">
    <template v-if="!inline">
      <ThreadsHeader />
      <!-- Tab Bar -->
      <div v-if="tabBar" class="flex items-center border-b border-neutral-800 bg-neutral-900 overflow-hidden" data-onboarding-id="agent-thread-tabs">
        <TabBar :tabs="tabBar.data.tabs" :activeTabId="tabBar.data.activeTabId" :tabGroups="tabBar.data.tabGroups" />
      </div>
    </template>

    <!-- Content Viewer (includes artifact list) — min-h-0 constrains flex
         child so inner overflow-auto scrolls instead of the outer canvas. -->
    <ContentViewer
      class="flex-1 min-h-0"
      :artifacts="currentTab?.artifacts || []"
      :selectedArtifactId="currentTab?.selectedArtifactId"
      :compact="inline"
      @select-artifact="(artifactId: string) => sendTabBar({ type: 'SELECT_ARTIFACT', artifactId })"
    />
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useState } from '#generated/state-fe.ts';
import TabBar from '#features/threads/fe/canvas/agent/tabs/tab-bar.vue';
import ContentViewer from '#features/threads/fe/canvas/agent/content-viewer.vue';
import ThreadsHeader from '#features/threads/fe/canvas/components/ThreadsHeader.vue';

defineProps<{
  inline?: boolean;
}>();

const { child } = useState('threads');
const { state: tabBar, send: sendTabBar } = useState(() => child('tabBar'));

const currentTab = computed(() => tabBar.value?.data.tabs.find(tab => tab.id === tabBar.value?.data.activeTabId));
</script>
