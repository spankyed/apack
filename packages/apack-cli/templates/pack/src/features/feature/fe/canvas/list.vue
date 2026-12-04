<script setup lang="ts">
import { useState } from '#generated/state-fe.ts';

// Bind directly to this surface's state. When the surface starts child states (`starts`), bind each panel
// directly via `const { state: detail, send } = useState(() => child('detail'))` and call `send(...)` on the
// child directly rather than forwarding child events through the parent surface.
const { state: __CAMEL__ } = useState('__NAME__');
</script>

<template>
  <div class="p-4">
    <h2 class="text-lg font-semibold">__LABEL__</h2>
    <p v-if="__CAMEL__.data.ready" class="text-sm text-neutral-400">Ready</p>
  </div>
</template>
