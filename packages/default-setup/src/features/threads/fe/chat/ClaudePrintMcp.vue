<template>
  <dialog ref="dialog" aria-labelledby="claude-mcp-title" class="m-auto max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-lg bg-transparent p-0 text-neutral-200 backdrop:bg-black/60" @cancel.prevent="closePanel">
    <section class="flex max-h-[calc(100dvh-2rem)] flex-col overflow-hidden rounded-xl border border-white/10 bg-neutral-900 shadow-xl">
      <header class="flex shrink-0 items-center justify-between gap-4 border-b border-white/10 px-4 py-3">
        <h2 id="claude-mcp-title" class="text-sm font-semibold">{{ terminal ? 'MCP Apps' : 'Claude MCP servers' }}</h2>
        <button type="button" class="rounded-md px-3 py-2 text-sm hover:bg-white/10 focus-visible:outline focus-visible:outline-blue-400 disabled:opacity-50" :disabled="pendingOperation === 'complete'" @click="closePanel">
          {{ authentication ? 'Cancel sign-in' : 'Close' }}
        </button>
      </header>
      <div class="min-h-0 space-y-4 overflow-auto p-4 text-sm" :aria-busy="pending">
        <template v-if="app">
          <button type="button" class="rounded-md px-3 py-2 hover:bg-white/10" @click="closeApp">Back to servers</button>
          <ClaudeMcpAppView :key="app.id" :app="app" :operate="operateApp" />
        </template>
        <form v-else-if="authentication" class="space-y-3" @submit.prevent="finish">
          <h3 class="break-words font-medium">Sign in to {{ authentication.serverName }}</h3>
          <button type="button" :disabled="pending || browserOpening === authentication.attemptId" class="rounded-md bg-blue-600 px-3 py-2 text-white hover:bg-blue-500 focus-visible:outline focus-visible:outline-blue-400 disabled:opacity-50" @click="openSignIn">Open sign-in page</button>
          <template v-if="authentication.callbackExpected">
            <label for="claude-mcp-callback" class="block">Redirect URL</label>
            <p id="claude-mcp-callback-help" class="text-xs text-neutral-400">If the browser doesn’t finish sign-in automatically, paste its full redirect URL here.</p>
            <input id="claude-mcp-callback" v-model="callbackUrl" type="url" autocomplete="off" spellcheck="false" aria-describedby="claude-mcp-callback-help" class="w-full rounded-md border border-white/15 bg-neutral-950 px-3 py-2" />
            <button type="submit" :disabled="pending || !callbackUrl.trim()" class="rounded-md bg-white/10 px-3 py-2 hover:bg-white/15 disabled:opacity-50">Finish sign-in</button>
          </template>
        </form>
        <ul v-else-if="servers.length" class="divide-y divide-white/10">
          <li v-for="server in servers" :key="server.name" class="flex items-center justify-between gap-4 py-3">
            <div class="min-w-0">
              <p class="break-words font-medium">{{ server.name }}</p>
              <p class="mt-1 text-xs text-neutral-400">{{ server.status === 'blocked-policy' ? 'Blocked by managed settings' : server.status === 'needs-auth' ? 'Sign-in required' : server.status }}</p>
              <ul v-if="server.apps?.length" class="mt-2 space-y-1">
                <li v-for="tool in server.apps" :key="tool.name">
                  <button type="button" :disabled="pending" :title="tool.description"
                    class="rounded-md px-2 py-1 text-left text-blue-300 hover:bg-white/10 disabled:opacity-50"
                    @click="request({ kind: 'openApp', serverName: server.name, toolName: tool.name })">Open {{ tool.name }}</button>
                </li>
              </ul>
            </div>
            <button v-if="server.status === 'connected' || server.status === 'failed'" type="button" :disabled="pending"
              class="shrink-0 rounded-md bg-white/10 px-3 py-2 hover:bg-white/15 disabled:opacity-50"
              :aria-label="'Reconnect ' + server.name" @click="request({ kind: 'reconnect', serverName: server.name })">Reconnect</button>
            <button v-if="server.status === 'needs-auth'" type="button" :disabled="pending" class="shrink-0 rounded-md bg-white/10 px-3 py-2 hover:bg-white/15 disabled:opacity-50" @click="request({ kind: 'begin', serverName: server.name })">Sign in</button>
          </li>
        </ul>
        <p v-else-if="!pending && !problem" class="text-neutral-400">{{ terminal ? 'No MCP Apps are available in this conversation.' : 'No MCP servers in this conversation.' }}</p>
        <p v-if="problem" role="alert" class="break-words text-amber-200">{{ problem }}</p>
        <p v-if="pending" role="status" class="text-neutral-400">Waiting for Claude Code…</p>
      </div>
      <footer v-if="!app" class="flex shrink-0 justify-end border-t border-white/10 p-3">
        <button type="button" :disabled="pending" class="rounded-md px-3 py-2 text-sm hover:bg-white/10 disabled:opacity-50" @click="request({ kind: 'status' })">Check connection</button>
      </footer>
    </section>
  </dialog>
</template>

<script setup lang="ts">
import ClaudeMcpAppView from './ClaudeMcpAppView.vue'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ask } from '#generated/events.ts'
import type {
  ClaudePrintMcpAuthentication,
  ClaudePrintMcpReply,
  ClaudePrintMcpRequest,
  ClaudeTranscriptMcpApp,
} from '#features/code/common/print-mcp-authentication.ts'

const props = defineProps<{ threadId: string; terminal?: boolean; source?: ClaudeTranscriptMcpApp }>()
const emit = defineEmits<{ close: [] }>()
const { threadId, terminal } = props
const panelId = globalThis.crypto.randomUUID()
const dialog = ref<HTMLDialogElement>()
const servers = ref<ClaudePrintMcpReply['servers']>([])
const app = ref<ClaudePrintMcpReply['app']>()
const authentication = ref<ClaudePrintMcpAuthentication>()
const callbackUrl = ref('')
const problem = ref('')
const pendingOperation = ref<ClaudePrintMcpRequest['kind']>()
const pending = computed(() => pendingOperation.value !== undefined)
const lifetime = new AbortController()
const browserAttempt = ref<string>()
const browserOpening = ref<string>()
let operationRevision = 0
let checkingBrowser = false

type PanelOperation<T = ClaudePrintMcpRequest> = T extends ClaudePrintMcpRequest ? Omit<T, 'threadId' | 'panelId'> : never
async function request(operation: PanelOperation) {
  if (lifetime.signal.aborted || pending.value) return
  operationRevision++
  pendingOperation.value = operation.kind
  problem.value = ''
  try {
    const outcome = await ask('threads', { type: 'CLAUDE_PRINT_MCP', threadId, panelId, terminal, ...operation }, { signal: lifetime.signal })
    if (lifetime.signal.aborted) return
    if (!outcome.ok) { problem.value = outcome.failure.message; return }
    if (operation.kind === 'openApp') {
      app.value = outcome.value.app
      return
    }
    servers.value = outcome.value.servers
    authentication.value = outcome.value.authentication
    if (operation.kind === 'complete' || !outcome.value.authentication) callbackUrl.value = ''
    if (outcome.value.ownerUnavailable) problem.value = 'Start a Claude Code conversation to see its MCP connections'
  } catch (error) {
    if (!lifetime.signal.aborted) problem.value = error instanceof Error ? error.message : 'Claude MCP sign-in is unavailable'
  } finally {
    if (!lifetime.signal.aborted) pendingOperation.value = undefined
  }
}

async function operateApp(operation: Extract<PanelOperation, { kind: 'callAppTool' | 'readAppResource' }>, signal: AbortSignal) {
  const current = app.value
  if (!current || current.id !== operation.appId) throw new Error('The MCP App closed')
  const outcome = await ask('threads', { type: 'CLAUDE_PRINT_MCP', threadId, panelId, terminal, ...operation },
    { signal: AbortSignal.any([signal, lifetime.signal]) })
  if (!outcome.ok) throw new Error(outcome.failure.message)
  if (current !== app.value) throw new Error('The MCP App closed')
  return outcome.value.appResult
}

watch(app, (current, _old, onCleanup) => {
  if (!current) return
  const observer = new AbortController()
  onCleanup(() => observer.abort())
  void ask('threads', { type: 'CLAUDE_PRINT_MCP', threadId, panelId, terminal, kind: 'watchApp', appId: current.id },
    { signal: AbortSignal.any([observer.signal, lifetime.signal]) }).then(async outcome => {
    if (!outcome.ok || !outcome.value.appRetirement || app.value !== current) return
    app.value = undefined
    await request({ kind: 'status' })
    if (!lifetime.signal.aborted && !app.value && !problem.value) problem.value = outcome.value.appRetirement
  }).catch(error => {
    if (!observer.signal.aborted && !lifetime.signal.aborted && app.value === current)
      problem.value = error instanceof Error ? error.message : 'Could not follow the MCP App connection'
  })
})

async function closeApp() {
  const current = app.value
  if (!current) return
  app.value = undefined
  try { await ask('threads', { type: 'CLAUDE_PRINT_MCP', threadId, panelId, terminal, kind: 'closeApp', appId: current.id }) }
  finally { void request({ kind: 'status' }) }
}

function closePanel() {
  if (pendingOperation.value !== 'complete') emit('close')
}

async function openSignIn() {
  const shell = window.electronAPI?.shell
  const attempt = authentication.value
  if (lifetime.signal.aborted || pending.value || !attempt || browserOpening.value === attempt.attemptId) return
  if (!shell) { problem.value = 'Opening sign-in requires the desktop app'; return }
  const { attemptId, authUrl } = attempt
  const current = () => !lifetime.signal.aborted && authentication.value?.attemptId === attemptId
  browserOpening.value = attemptId
  problem.value = ''
  try {
    await shell.openExternal(authUrl)
    if (current()) browserAttempt.value = attemptId
  } catch {
    if (current()) problem.value = 'Could not open the sign-in page'
  } finally {
    if (browserOpening.value === attemptId) browserOpening.value = undefined
  }
}

// Claude reconnects after its loopback callback. The print protocol reports that through status.
watch(() => authentication.value?.attemptId === browserAttempt.value ? browserAttempt.value : undefined,
  (attemptId, _previous, onCleanup) => {
    if (!attemptId) return
    async function checkBrowserReturn() {
      const attempt = authentication.value
      if (!attempt || attempt.attemptId !== attemptId || pending.value || checkingBrowser) return
      checkingBrowser = true
      const revision = operationRevision
      try {
        const outcome = await ask('threads', { type: 'CLAUDE_PRINT_MCP', threadId, panelId, terminal, kind: 'status' }, { signal: lifetime.signal })
        if (lifetime.signal.aborted || revision !== operationRevision || authentication.value !== attempt || !outcome.ok) return
        const connected = outcome.value.servers.some(server => server.name === attempt.serverName && server.status === 'connected')
        if (!connected && outcome.value.authentication?.attemptId === attempt.attemptId) return
        servers.value = outcome.value.servers
        authentication.value = undefined
        callbackUrl.value = ''
        if (outcome.value.ownerUnavailable) {
          problem.value = 'The Claude Code conversation stopped. Return to the conversation before signing in again.'
        } else {
          problem.value = connected ? '' : 'This Claude MCP sign-in ended. Start a new attempt to sign in.'
        }
      } catch {
        // Keep the manual callback and Check connection available during a transient status failure.
      } finally {
        checkingBrowser = false
      }
    }
    const timer = window.setInterval(() => void checkBrowserReturn(), 1000)
    onCleanup(() => window.clearInterval(timer))
  })

function finish() {
  if (!authentication.value || !callbackUrl.value.trim()) return
  const url = callbackUrl.value.trim()
  callbackUrl.value = ''
  void request({ kind: 'complete', attemptId: authentication.value.attemptId, callbackUrl: url })
}

onMounted(() => {
  dialog.value?.showModal()
  const source = props.source
  void request(source ? { kind: 'openApp', serverName: source.serverName, toolName: source.toolName, source } : { kind: 'status' })
})
onBeforeUnmount(() => {
  lifetime.abort()
  callbackUrl.value = ''
  dialog.value?.close()
  void ask('threads', { type: 'CLAUDE_PRINT_MCP', threadId, panelId, terminal, kind: 'close' }).catch(() => {})
})
</script>
