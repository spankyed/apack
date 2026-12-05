<template>
  <div class="flex flex-col justify-center h-full">
    <div v-if="actions.data.writeError" class="flex items-center justify-between gap-2 px-3 py-2 text-sm text-red-400 bg-red-500/10 border-b border-red-500/20">
      <span>{{ actions.data.writeError }}</span>
      <button type="button" class="text-xs opacity-70 hover:opacity-100" @click="send({ type: 'CLEAR_WRITE_ERROR' })">Dismiss</button>
    </div>
    <!-- List View -->
    <ActionsList
      v-if="actions.at === 'list'"
      :actions="filteredActions"
      :categories="categories"
      :selected-categories="actions.data.selectedCategories"
      :has-actions="totalCount > 0"
      :has-more="hasMore"
      :loading-more="loadingMore"
      @select="handleSelectAction"
      @create="handleCreateAction"
      @delete="handleDeleteAction"
      @toggle-category="handleToggleCategory"
      @clear-filters="handleClearFilters"
      @load-more="handleLoadMore"
    />

    <!-- Create/Edit View -->
    <ActionDetail
      v-else-if="actions.at === 'create' || actions.at === 'detail'"
      :action="actions.at === 'detail' ? actions.data.selectedAction : undefined"
      :form-data="actions.data.formData"
      :categories="categories"
      @update-label="handleUpdateLabel"
      @update-description="handleUpdateDescription"
      @update-parameters="handleUpdateParameters"
      @update-action="handleUpdateAction"
      @update-output="handleUpdateOutput"
      @update-category="handleUpdateCategory"
      @save="handleSave"
      @back="handleGoBack"
    />
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import ActionsList from './components/ActionsList.vue';
import ActionDetail from './components/ActionDetail.vue';
import type { EARS } from '@apackdev/sdk';
import type { ActionParameter } from '@apackdev/sdk';
import { useSettings } from '#generated/settings-fe.ts';
import { useState } from '#generated/state-fe.ts';

const { state: actions, send } = useState('actions');

const settings = useSettings('actions');
const categories = computed(() => settings.value.value?.categories ?? []);

const filteredActions = computed(() => actions.value.data.listActions);
const totalCount = computed(() => actions.value.data.listTotalCount);
const hasMore = computed(() => filteredActions.value.length < totalCount.value);
const loadingMore = computed(() => actions.value.data.listLoading);

// List handlers
function handleSelectAction(actionId: EARS.EntityId) {
  send({ type: 'ACTION.SELECT', actionId });
}

function handleCreateAction() {
  send({ type: 'ACTION.CREATE' });
}

function handleDeleteAction(actionId: EARS.EntityId) {
  send({ type: 'ACTION.DELETE', actionId });
}

function handleLoadMore() {
  send({ type: 'ACTIONS.LOAD_MORE' });
}

// Form handlers
function handleUpdateLabel(label: string) {
  send({ type: 'FORM.UPDATE_LABEL', label });
}

function handleUpdateDescription(description: string) {
  send({ type: 'FORM.UPDATE_DESCRIPTION', description });
}

function handleUpdateParameters(input: Record<string, ActionParameter>) {
  send({ type: 'FORM.UPDATE_PARAMETERS', input });
}

function handleUpdateAction(actionFn: string) {
  send({ type: 'FORM.UPDATE_ACTION', actionFn });
}

function handleUpdateOutput(output: any) {
  send({ type: 'FORM.UPDATE_OUTPUT', output });
}

function handleUpdateCategory(category: string) {
  send({ type: 'FORM.UPDATE_CATEGORY', category });
}

function handleSave() {
  send({ type: 'ACTION.SAVE' });
}

function handleGoBack() {
  send({ type: 'VIEW_LIST' });
}

// Filter handlers
function handleToggleCategory(categoryName: string) {
  send({ type: 'FILTER.TOGGLE_CATEGORY', categoryName });
}

function handleClearFilters() {
  send({ type: 'FILTER.CLEAR' });
}
</script>