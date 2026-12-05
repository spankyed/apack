import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { QueryHandle } from '#features/code/be/services/claude-code/query.ts'
import type { QueryOptions } from '#features/code/be/services/claude-code/types.ts'
import type { ClaudeDraftVimRequest } from './types.ts'

type DraftEditor = {
  draftId: string
  cwd?: string
  lifetime: AbortController
  ready: Promise<QueryHandle>
  clientId: string
}

export function createClaudeDraftVim(query: (options: QueryOptions) => Promise<QueryHandle>) {
  const editors = new Map<string, DraftEditor>()
  const disabled = { state: { enabled: false as const } }

  function retire(window: string, entry: DraftEditor) {
    if (editors.get(window) !== entry) return
    editors.delete(window)
    entry.lifetime.abort()
  }

  function release(window?: string) {
    if (window !== undefined) {
      const entry = editors.get(window)
      if (entry) retire(window, entry)
      return
    }
    for (const [key, entry] of editors) retire(key, entry)
  }

  async function openEditor(cwd: string | undefined, clientId: string, signal: AbortSignal, env?: NodeJS.ProcessEnv) {
    const handle = await query({
      cwd,
      signal, keepStdinOpen: true, noSessionPersistence: true, tools: [],
      strictMcpConfig: true, mcpConfig: ['{"mcpServers":{}}'],
      settings: '{"disableAllHooks":true}', replayUserMessages: false,
      env: { ...env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
    })
    try {
      signal.throwIfAborted()
      await handle.ui.attach({ client_id: clientId, surface: 'desktop' })
      signal.throwIfAborted()
      return handle
    } catch (error) {
      handle.kill()
      throw error
    }
  }

  async function operate(request: ClaudeDraftVimRequest, window: string | undefined, signal: AbortSignal,
    owner?: { env?: NodeJS.ProcessEnv; current(): boolean }) {
    if (!window || typeof request.draftId !== 'string' || !/^[a-f0-9-]{36}$/i.test(request.draftId)
      || (request.operation !== 'edit' && request.operation !== 'release')) {
      throw new Error('Claude draft editor requires a current window and project')
    }
    signal.throwIfAborted()
    let entry = editors.get(window)
    if (request.operation === 'release') {
      if (entry?.draftId === request.draftId) retire(window, entry)
      return disabled
    }
    if (request.cwd !== undefined && (typeof request.cwd !== 'string' || request.cwd.length > 4096 || !isAbsolute(request.cwd))) {
      throw new Error('Claude draft editor requires a current project')
    }
    if (owner && !owner.current()) {
      if (entry?.draftId === request.draftId) retire(window, entry)
      throw new Error('Claude background Reply changed')
    }
    const matches = entry?.draftId === request.draftId && entry.cwd === request.cwd
    if (!entry || !matches) {
      if (request.input) return disabled
      if (entry) retire(window, entry)
      const lifetime = new AbortController(), clientId = randomUUID()
      const ready = openEditor(request.cwd, clientId, lifetime.signal, owner?.env)
      entry = { draftId: request.draftId, cwd: request.cwd, lifetime, ready, clientId }
      editors.set(window, entry)
    }
    const current = entry
    const abort = () => retire(window, current)
    signal.addEventListener('abort', abort, { once: true })
    const ensureCurrent = () => {
      signal.throwIfAborted()
      current.lifetime.signal.throwIfAborted()
      if (editors.get(window) !== current || owner && !owner.current()) throw new Error('Claude draft editor changed')
    }
    try {
      const handle = await current.ready
      ensureCurrent()
      if (!request.input) {
        const state = await handle.ui.vimState(current.clientId)
        ensureCurrent()
        if (!state.enabled) retire(window, current)
        return { state }
      }
      const edit = await handle.ui.vimInput(current.clientId, request.input)
      ensureCurrent()
      if (!edit.enabled) { retire(window, current); return disabled }
      return { state: { enabled: true as const, mode: edit.mode, pending: edit.pending }, edit }
    } catch (error) {
      retire(window, current)
      throw error
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  return { operate, release }
}
