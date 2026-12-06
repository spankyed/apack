import { claudeProfileOptions } from '../../../common/native-profile.ts'
import {resolveAppEnvironment} from '@apackdev/sdk/env'
import {resolveForService} from '../../utils/resolve-cli.ts'
import {buildChildEnv} from './runner.ts'
import {createClaudeBackgroundStatusAuthority} from './background-status-authority.ts'
import {claimClaudeBackgroundCheckpoint} from './background-observer-checkpoint.ts'
import {createClaudeBackgroundStatusObserver} from './background-status-observer.ts'
import type { ClaudeBackgroundDesktopOwner, ClaudeBackgroundStatusObserver } from './background-status-observer.ts'
import type { ClaudeNativeContinuation } from './terminal-session.ts'
import type { ClaudeNativeLaunch } from '../../../common/native-launch.ts'
import {ClaudeNativeLaunchSchema,snapshotClaudeNativeLaunch} from './native-launch.ts'
import type { ClaudePreparedNativeTerminal, ClaudeNativeTerminalOwner, ClaudeNativeTerminalOptions } from './terminal-owner.ts'
import type { QueryHandle } from './query.ts'
import { createClaudeConversation, type ClaudeConversation, type ClaudeSessionCostObserver, type ClaudeTurnConsumer } from './conversation.ts'
import { createClaudeLifecycleTrace } from './lifecycle-trace.ts'
import { createLogger } from '@apackdev/sdk/logger'
import { registerThreadTeardown } from '#features/threads/be/thread-teardown.ts'

const logger = createLogger('claude-code-handle-store')
const activeHandles = new Map<string, QueryHandle>()
const conversations = new Map<string, { owner: ClaudeConversation; launchKey: string }>()
const starting = new Map<string, object>()
const terminals = new Map<string, ClaudeNativeTerminalOwner>()
const draining = new Map<string, Promise<void>>()
const terminalTransitions = new Map<string, AbortController>()
const terminalResumes = new Map<string, Omit<ClaudeNativeTerminalOptions, 'settings' | 'signal'>>()
const backgroundObservers = new Map<string, { observer: ClaudeBackgroundStatusObserver; unsubscribe(): void }>()
const backgroundListeners = new Map<string, Set<() => void>>()
const backgroundRestores = new Map<string, { identity: string; promise: Promise<void> }>()
const backgroundChanged = (key: string) => { for (const listener of backgroundListeners.get(key) ?? []) { try { listener() } catch { /* Isolate window leases. */ } } }
function retireBackground(key: string) {
  backgroundRestores.delete(key)
  const entry = backgroundObservers.get(key); backgroundObservers.delete(key); entry?.unsubscribe(); void entry?.observer.close().catch(() => {}); backgroundChanged(key)
}
export function getNativeBackgroundStatus(key: string, continuation: ClaudeNativeContinuation | undefined) {
  const entry = backgroundObservers.get(key), info = entry?.observer.value
  return continuation && entry?.observer.parentSessionId === continuation.sessionId && info?.sessionId === continuation.continuedInSessionId ? info : undefined
}
/** A child drawing remains addressable after its parent terminal writer exits. */
export function getNativeBackgroundDesktopOwner(key: string, continuation: Pick<ClaudeNativeContinuation, 'sessionId' | 'continuedInSessionId'>): ClaudeBackgroundDesktopOwner | undefined {
  const observer = backgroundObservers.get(key)?.observer
  const owner = observer?.desktopOwner
  return observer?.parentSessionId === continuation.sessionId && owner?.parentSessionId === continuation.sessionId
    && owner.identity.sessionId === continuation.continuedInSessionId ? owner : undefined
}

/** Resolve the requested original worker; a late setup cannot bind after thread teardown. */
export async function prepareNativeBackgroundDesktop(key: string, continuation: ClaudeNativeContinuation, jobId: string, pid: number): Promise<ClaudeBackgroundDesktopOwner> {
  const entry = backgroundObservers.get(key)
  const status = entry?.observer.value
  if (!entry || entry.observer.parentSessionId !== continuation.sessionId || status?.sessionId !== continuation.continuedInSessionId
    || status.jobId !== jobId || status.pid !== pid) throw new Error('Background desktop worker changed; refresh its status')
  const transport = await entry.observer.desktopTransport()
  const owner = getNativeBackgroundDesktopOwner(key, continuation)
  if (backgroundObservers.get(key) !== entry || !transport || !owner || owner.transport !== transport
    || owner.identity.jobId !== jobId || owner.identity.pid !== pid) throw new Error('Background desktop controls are unavailable for this worker')
  return owner
}

/** Rebind only an abandoned endpoint of this app profile and persisted native continuation. */
export function restoreNativeBackgroundStatus(key: string, continuation: ClaudeNativeContinuation, cwd: string, profileEnv?: NodeJS.ProcessEnv): Promise<void> {
  const retained = backgroundObservers.get(key)?.observer
  if (retained?.available && retained.parentSessionId === continuation.sessionId) return Promise.resolve()
  const identity = JSON.stringify([continuation.sessionId, continuation.continuedInSessionId, cwd, profileEnv?.CLAUDE_CONFIG_DIR, profileEnv?.CLAUDE_SECURESTORAGE_CONFIG_DIR])
  const prior = backgroundRestores.get(key)
  if (prior?.identity === identity) return prior.promise
  const ticket = { identity, promise: Promise.resolve() }
  backgroundRestores.set(key, ticket)
  ticket.promise = (async () => {
    const profile = resolveAppEnvironment().userDataDir
    const executable = await resolveForService('claude-code'), env = buildChildEnv(profileEnv)
    if (backgroundRestores.get(key) !== ticket) return
    const checkpoint = await claimClaudeBackgroundCheckpoint({profile, parentSessionId:continuation.sessionId})
    if (!checkpoint) return
    const observer = await createClaudeBackgroundStatusObserver({
      parentSessionId:continuation.sessionId, profile, checkpoint, childUiLaunch:{configDir:env.CLAUDE_CONFIG_DIR,secureStorageConfigDir:env.CLAUDE_SECURESTORAGE_CONFIG_DIR,executable,cwd:cwd,searchPath:env.PATH},
      target:()=>({sessionId:continuation.continuedInSessionId,cwd}),
      authority:parent => createClaudeBackgroundStatusAuthority(parent,{cliPath:executable,cwd,env}), changed:()=>backgroundChanged(key),
    })
    if (backgroundRestores.get(key) !== ticket) { await observer.close(); return }
    const existing = backgroundObservers.get(key)
    existing?.unsubscribe(); void existing?.observer.close().catch(()=>{})
    backgroundObservers.set(key,{observer,unsubscribe:observer.subscribe(()=>{if(backgroundObservers.get(key)?.observer===observer)backgroundChanged(key)})})
    await observer.releaseParent(); backgroundChanged(key)
  })().finally(()=>{if(backgroundRestores.get(key)===ticket)backgroundRestores.delete(key)})
  return ticket.promise
}
export function subscribeNativeBackgroundStatus(key: string, listener: () => void) {
  let listeners = backgroundListeners.get(key)
  if (!listeners) { listeners = new Set(); backgroundListeners.set(key, listeners) }
  listeners.add(listener)
  return () => { listeners!.delete(listener); if (!listeners!.size && backgroundListeners.get(key) === listeners) backgroundListeners.delete(key) }
}


function stop(key: string): void {
  retireBackground(key)
  terminalResumes.delete(key)
  starting.delete(key)
  terminalTransitions.get(key)?.abort(); terminalTransitions.delete(key)
  const terminal = terminals.get(key); terminals.delete(key)
  // Guarded as the turn's kill below is: `killAllHandles` ends every key in one pass, and one that cannot be ended
  // must not leave the rest running
  try { terminal?.kill() } catch { /* already gone */ }
  const owner = conversations.get(key)?.owner
  conversations.delete(key)
  const done = terminal?.done ?? owner?.done
  if (done) {
    const pending = Promise.all([draining.get(key), done]).then(() => {}, () => {})
    draining.set(key, pending)
    void pending.finally(() => { if (draining.get(key) === pending) draining.delete(key) })
  }
  const handle = activeHandles.get(key)
  activeHandles.delete(key)
  try { if (owner) owner.kill(); else handle?.kill() } catch { /* already gone */ }
}
registerThreadTeardown(stop)

export async function openConversation(key: string, launchKey: string, spawn: () => Promise<QueryHandle>, consumeAutonomous: ClaudeTurnConsumer, accountedCostUsd = 0, reportCost?: ClaudeSessionCostObserver): Promise<ClaudeConversation> {
  if (!Number.isFinite(accountedCostUsd) || accountedCostUsd < 0) throw new Error('Invalid accounted native cost baseline')
  if (starting.has(key) || conversations.has(key) || terminals.has(key) || activeHandles.has(key)) throw new Error('Claude conversation already exists')
  const ticket = {}
  starting.set(key, ticket)
  try {
    await draining.get(key)
    if (starting.get(key) !== ticket) throw new Error('Claude conversation startup was cancelled')
    const handle = await spawn()
    if (starting.get(key) !== ticket) { handle.kill(); throw new Error('Claude conversation startup was cancelled') }
    const owner: ClaudeConversation = createClaudeConversation(handle, consumeAutonomous, accountedCostUsd, (sessionId, total) => {
      if (conversations.get(key)?.owner === owner) reportCost?.(sessionId, total)
    })
    terminalResumes.delete(key)
    conversations.set(key, { owner, launchKey })
    const cleanup = () => {
      if (conversations.get(key)?.owner === owner) conversations.delete(key)
    }
    owner.done.then(cleanup, cleanup)
    return owner
  } finally { if (starting.get(key) === ticket) starting.delete(key) }
}

export function getConversation(key: string): { owner: ClaudeConversation; launchKey: string } | undefined {
  if (terminalTransitions.has(key)) return undefined
  const conversation = conversations.get(key)
  return conversation?.owner.closing ? undefined : conversation
}
export function isConversationBusy(key: string): boolean {
  return starting.has(key) || !!conversations.get(key)?.owner.busy || !!terminals.get(key)?.busy || activeHandles.has(key)
}
export async function closeIdleConversation(key: string): Promise<boolean> {
  await draining.get(key)
  if (isConversationBusy(key)) return false
  const conversation = conversations.get(key)
  if (conversation) await conversation.owner.close()
  await terminals.get(key)?.close()
  return true
}
export function killAllHandles(): void {
  for (const key of new Set([...activeHandles.keys(), ...conversations.keys(), ...terminals.keys(), ...terminalResumes.keys(), ...starting.keys(), ...backgroundObservers.keys(), ...backgroundRestores.keys()])) stop(key)
}

export function storeHandle(key: string, handle: QueryHandle): void {
  if (terminals.has(key) || terminalTransitions.has(key)) { handle.kill(); throw new Error('Native terminal owns this Claude conversation') }
  const conversation = conversations.get(key)
  if (conversation && !conversation.owner.ownsTurn(handle)) stop(key)
  const existing = activeHandles.get(key)
  if (existing && existing !== handle) {
    try { existing.kill() } catch { /* already gone */ }
    logger.warn('overwriting active handle — killed previous', { key })
  }
  activeHandles.set(key, handle)
}
export function getHandle(key: string): QueryHandle | undefined {
  return getConversation(key)?.owner.handle ?? activeHandles.get(key)
}
/** Turn writers require exact scope ownership; controls use the stable process handle. */
export function isCurrentTurn(key: string, handle: QueryHandle): boolean {
  return activeHandles.get(key) === handle
}
export function clearHandle(key: string): void {
  if (terminals.has(key) || terminalTransitions.has(key)) return
  starting.delete(key)
  const handle = activeHandles.get(key)
  activeHandles.delete(key)
  const conversation = conversations.get(key)
  if (!conversation) return
  if (handle && conversation.owner.release(handle)) {
    if (conversation.owner.closing) conversations.delete(key)
  } else stop(key)
}

export type ClaudeNativeTerminalHandoffOptions = Pick<ClaudeNativeTerminalOptions, 'cliPath' | 'env' | 'columns' | 'rows' | 'signal' | 'prePlanMode' | 'autoCompactWindow'> & { resume?: ClaudeNativeLaunch }
export function getNativeTerminal(key: string): ClaudeNativeTerminalOwner | undefined { return terminals.get(key) }

/** Read launch intent from the current original owner; never persist settings or credentials. */
export async function getNativeLaunch(key: string): Promise<ClaudeNativeLaunch | undefined> {
  const native = terminals.get(key), retained = terminalResumes.get(key)
  if (retained) {
    const state = native?.state, metadata = state?.session
    return snapshotClaudeNativeLaunch({...retained, sessionId: state?.sessionId ?? retained.sessionId, cwd: metadata?.cwd ?? state?.cwd ?? retained.cwd, model: native?.modelSelection ?? metadata?.model ?? retained.model, permissionMode: metadata?.permissionMode ?? retained.permissionMode, prePlanMode: metadata?.permissionMode ? metadata.prePlanMode : retained.prePlanMode})
  }
  const prior = conversations.get(key)
  if (!prior?.owner.sessionId || prior.owner.closing) return
  const permissionMode = await prior.owner.handle.getPermissionMode()
  if (conversations.get(key) !== prior || prior.owner.closing) return
  const launch = JSON.parse(prior.launchKey)
  return snapshotClaudeNativeLaunch({...launch, sessionId: prior.owner.sessionId!, cwd: prior.owner.sessionCwd ?? launch.cwd, model: prior.owner.modelSelection ?? launch.model, permissionMode})
}

/** Cancel this opening's wait without interrupting the shared work or the idle print owner. */
async function waitForHandoff<T>(start: () => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new Error('Native terminal startup was cancelled')
  let cancel!: () => void
  const aborted = new Promise<never>((_, reject) => { cancel = () => reject(new Error('Native terminal startup was cancelled')) })
  signal.addEventListener('abort', cancel, { once: true })
  try { return await Promise.race([start(), aborted]) }
  finally { signal.removeEventListener('abort', cancel) }
}

/** Explicit handoff/reopen; reservation and a fresh settings probe keep one session writer. */
export async function openNativeTerminal(key: string, options: ClaudeNativeTerminalHandoffOptions, prepare: (options: ClaudeNativeTerminalOptions, backgroundObserver?: ClaudeBackgroundStatusObserver, teammateRecoveryThread?: string) => Promise<ClaudePreparedNativeTerminal>, readResume?: (options: ClaudeNativeLaunch & Pick<ClaudeNativeTerminalOptions, 'cliPath' | 'env' | 'signal' | 'columns' | 'rows'>) => Promise<Pick<ClaudeNativeTerminalOptions, 'settings' | 'permissionMode'>>): Promise<ClaudeNativeTerminalOwner> {
  const {resume: saved, signal, autoCompactWindow, ...overrides} = options
  if (signal?.aborted) throw new Error('Native terminal startup was cancelled')
  const previous = conversations.get(key), retained = terminalResumes.get(key), resume = saved ? ClaudeNativeLaunchSchema.parse(saved) : retained
  if ((!previous && (!resume || !readResume)) || previous?.owner.closing || previous && !previous.owner.sessionId || isConversationBusy(key) || terminals.has(key) || terminalTransitions.has(key)) throw new Error('Native terminal handoff needs an idle live Claude conversation or a stopped native session')
  const trace = createClaudeLifecycleTrace('handoff'); trace('handoff_start')
  const ticket = {}, abort = new AbortController()
  const cancel = () => abort.abort()
  signal?.addEventListener('abort', cancel, {once: true})
  starting.set(key, ticket); terminalTransitions.set(key, abort)
  let prepared: ClaudePreparedNativeTerminal | undefined
  let published = false
  const current = () => !abort.signal.aborted && starting.get(key) === ticket && (previous ? conversations.get(key) === previous && !previous.owner.busy : terminalResumes.get(key) === retained)
  try {
    const drain = draining.get(key)
    if (drain) await waitForHandoff(() => drain, abort.signal)
    const restore = backgroundRestores.get(key)
    if (restore) await waitForHandoff(() => restore.promise, abort.signal)
    if (!current()) throw new Error('Claude conversation changed during native terminal handoff')
    let launch: Omit<ClaudeNativeTerminalOptions, 'settings' | 'signal'>, settings: ClaudeNativeTerminalOptions['settings']
    if (previous) {
      settings = await waitForHandoff(() => previous.owner.handle.getSettings(), abort.signal)
      const permissionMode = await waitForHandoff(() => previous.owner.handle.getPermissionMode(), abort.signal)
      if (!permissionMode) throw new Error('Native permission mode has not been acknowledged')
      const prior = JSON.parse(previous.launchKey) as Omit<ClaudeNativeTerminalOptions, 'settings' | 'sessionId'>
      if (resume && (resume.sessionId !== previous.owner.sessionId || resume.cwd !== (previous.owner.sessionCwd ?? prior.cwd))) throw new Error('Staged native launch no longer matches the active session')
      // Pass explicit model choices only. Claude resolves the current default during resume.
      // Print-only flags (notably worktree) do not belong to a resumed native launch.
      launch = { ...claudeProfileOptions(prior as {profile?: import('../../../common/native-profile.ts').ClaudeNativeProfile}), ...overrides, cwd: previous.owner.sessionCwd ?? prior.cwd, sessionId: previous.owner.sessionId!, model: previous.owner.modelSelection ?? prior.model, permissionMode,
        allowedTools: prior.allowedTools, disallowedTools: prior.disallowedTools, appendSystemPrompt: prior.appendSystemPrompt, systemPromptSnapshot: prior.systemPromptSnapshot, addDir: resume?.addDir === undefined ? prior.addDir : [...new Set([...(prior.addDir ?? []), ...resume.addDir])], pluginDir: prior.pluginDir, channels: resume?.channels === undefined ? prior.channels : resume.channels }
    } else {
      const intent = { ...resume!, ...overrides }
      // Original native settings/policy are read again; no cached helpers run after Stop.
      const fresh = await readResume!({ ...intent, signal: abort.signal })
      settings = fresh.settings; launch = { ...intent, permissionMode: fresh.permissionMode }
    }
    if (!current()) throw new Error('Claude conversation changed during native terminal handoff')
    if (typeof launch.cwd !== 'string' || !launch.cwd) throw new Error('Native terminal handoff has no current working directory')
    // A native /autocompact edit clears the override. Keep it on this launch only.
    prepared = await prepare({ ...launch, autoCompactWindow, settings, signal: abort.signal }, backgroundObservers.get(key)?.observer.parentSessionId === launch.sessionId ? backgroundObservers.get(key)?.observer : undefined, key)
    if (!current()) throw new Error('Claude conversation changed before terminal startup')
    await previous?.owner.close()
    if (abort.signal.aborted || starting.get(key) !== ticket) throw new Error('Native terminal handoff was cancelled')
    const owner = await prepared.start()
    if (abort.signal.aborted || starting.get(key) !== ticket) { owner.kill(); await owner.done; throw new Error('Native terminal startup was cancelled') }
    terminals.set(key, owner); terminalResumes.set(key, launch); published = true
    if (owner.backgroundObserver && backgroundObservers.get(key)?.observer !== owner.backgroundObserver) {
      retireBackground(key)
      const observer = owner.backgroundObserver
      backgroundObservers.set(key, { observer, unsubscribe: observer.subscribe(() => { if (backgroundObservers.get(key)?.observer === observer) backgroundChanged(key) }) })
      backgroundChanged(key)
    }
    trace('handoff_end', {outcome:'ok',pid:owner.state.nativePid ?? owner.state.pid})
    owner.beforeRelease(async () => {
      if (terminalResumes.get(key) !== launch) return
      const state = owner.state
      launch.sessionId = state.sessionId; launch.cwd = state.session?.cwd ?? state.cwd
      launch.model = owner.modelSelection ?? state.session?.model ?? launch.model
      launch.permissionMode = state.session?.permissionMode ?? launch.permissionMode
      if (state.session?.permissionMode) launch.prePlanMode = state.session.prePlanMode
    })
    void owner.done.finally(() => { if (terminals.get(key) === owner) terminals.delete(key) })
    return owner
  } finally {
    trace('exit', {outcome: published ? 'ok' : abort.signal.aborted ? 'cancelled' : 'error'})
    try { if (!published) await prepared?.dispose() } finally {
      if (starting.get(key) === ticket) starting.delete(key)
      if (terminalTransitions.get(key) === abort) terminalTransitions.delete(key)
      signal?.removeEventListener('abort', cancel)
    }
  }
}
