<template>
  <iframe ref="frame" :src="app.url" :title="app.name" referrerpolicy="no-referrer"
    class="h-[min(27rem,52dvh)] min-h-56 w-full rounded-md border border-white/10 bg-white"
    :style="height ? { height: height + 'px' } : undefined" />
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, toRaw } from 'vue'
import type { ClaudePrintMcpReply, ClaudePrintMcpRequest } from '#features/code/common/print-mcp-authentication.ts'

type AppOperation = Extract<ClaudePrintMcpRequest, { kind: 'callAppTool' | 'readAppResource' }>
type GuestOperation = Omit<Extract<AppOperation, { kind: 'callAppTool' }>, 'threadId' | 'panelId'> |
  Omit<Extract<AppOperation, { kind: 'readAppResource' }>, 'threadId' | 'panelId'>

const props = defineProps<{
  app: NonNullable<ClaudePrintMcpReply['app']>
  operate: (request: GuestOperation, signal: AbortSignal) => Promise<unknown>
}>()
const frame = ref<HTMLIFrameElement>()
const height = ref<number>()
const lifetime = new AbortController()
// Reply data crosses the iframe structured-clone boundary.
const app = toRaw(props.app)
const origin = new URL(app.url).origin
let busy = false
let phase: 'initial' | 'negotiated' | 'ready' = 'initial'

function send(message: Record<string, unknown>) {
  frame.value?.contentWindow?.postMessage({ kind: 'mcp-app', message: { jsonrpc: '2.0', ...message } }, origin)
}

async function receive(event: MessageEvent<unknown>) {
  if (lifetime.signal.aborted || event.origin !== origin || event.source !== frame.value?.contentWindow) return
  const packet = record(event.data)
  const request = record(packet?.message)
  if (packet?.kind !== 'mcp-app' || request?.jsonrpc !== '2.0' || typeof request.method !== 'string') return
  const params = record(request.params)
  const id = request.id
  if (request.method === 'ui/notifications/initialized' && phase === 'negotiated' && id === undefined) {
    phase = 'ready'
    send({ method: 'ui/notifications/tool-input', params: { arguments: app.initial?.arguments ?? {} } })
    if (app.initial) send({ method: 'ui/notifications/tool-result', params: app.initial.result })
    return
  }
  if (request.method === 'ui/notifications/size-changed' && phase === 'ready' && id === undefined) {
    if (typeof params?.height === 'number' && Number.isFinite(params.height))
      height.value = Math.max(160, Math.min(params.height, window.innerHeight * 0.64))
    return
  }
  if (typeof id !== 'string' && typeof id !== 'number') return
  if (request.method === 'ui/initialize' && phase === 'initial') {
    phase = 'negotiated'
    send({
      id,
      result: {
        protocolVersion: '2026-01-26',
        hostInfo: { name: 'apack', version: '1' },
        hostCapabilities: { serverTools: {}, serverResources: {} },
        hostContext: { displayMode: 'inline', availableDisplayModes: ['inline'] },
      },
    })
    return
  }
  if (request.method === 'ping' && phase !== 'initial') {
    send({ id, result: {} })
    return
  }
  if (phase !== 'ready') {
    send({ id, error: { code: -32000, message: 'MCP App is not ready' } })
    return
  }
  let operation: GuestOperation
  if (request.method === 'tools/call' && typeof params?.name === 'string' &&
      (params.arguments === undefined || record(params.arguments))) {
    operation = { kind: 'callAppTool', appId: app.id, toolName: params.name, arguments: record(params.arguments) ?? {} }
  } else if (request.method === 'resources/read' && typeof params?.uri === 'string') {
    operation = { kind: 'readAppResource', appId: app.id, uri: params.uri }
  } else {
    send({ id, error: { code: -32601, message: 'Method unavailable for this MCP App' } })
    return
  }
  if (busy) {
    send({ id, error: { code: -32000, message: 'Another MCP App request is pending' } })
    return
  }
  busy = true
  try {
    const result = await props.operate(operation, lifetime.signal)
    if (!lifetime.signal.aborted) send({ id, result })
  } catch (error) {
    if (!lifetime.signal.aborted) send({ id, error: { code: -32000,
      message: error instanceof Error ? error.message : 'Claude refused this request' } })
  } finally { busy = false }
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
}

onMounted(() => window.addEventListener('message', receive))
onBeforeUnmount(() => {
  if (phase === 'ready') send({ id: 'close', method: 'ui/resource-teardown' })
  lifetime.abort()
  window.removeEventListener('message', receive)
})
</script>
