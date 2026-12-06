import {createClaudeBackgroundMainObservation} from './background-main-observation.ts'
import type { ClaudeBackgroundStatus } from '../../../common/native-background.ts'
import { createClaudeBackgroundHelperProjection } from './background-helper-projection.ts'
import { writeFileSync, renameSync } from 'node:fs'
import { createClaudeBackgroundControls } from './background-controls.ts'
import { prepareClaudeOwnedChildUi } from './owned-profile.ts'
import { createClaudeTerminalUiTransport, type ClaudeTerminalUiTransport } from './terminal-ui.ts'
import { CLAUDE_UI_TEXT_MESSAGE_MAX_BYTES } from './ui-text-limits.ts'
import {claimClaudeBackgroundCheckpoint, type ClaudeBackgroundCheckpoint} from './background-observer-checkpoint.ts'
import {createClaudeBackgroundFormatter, installClaudeBackgroundFormatterLauncher} from './background-formatter.ts'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, rm, lstat, unlink, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { ClaudeBackgroundStatusIdentity } from './terminal-background-status.ts'
import { createClaudeBackgroundStatus } from './terminal-background-status.ts'
import type { createClaudeBackgroundStatusAuthority } from './background-status-authority.ts'

export interface ClaudeBackgroundDesktopOwner {
  readonly id: string
  readonly parentSessionId: string
  readonly identity: Readonly<ClaudeBackgroundStatusIdentity>
  readonly terminalRewindDraft?: true
  readonly transport: ClaudeTerminalUiTransport
  readonly controls: ReturnType<typeof createClaudeBackgroundControls>
  readonly done: Promise<void>
}

/** The linked child owns this transport and plugin directory after the parent writer exits. */
export async function createClaudeBackgroundStatusObserver(options: {
  parentSessionId: string
  profile?: string
  childUiLaunch?: {configDir?: string; secureStorageConfigDir?: string; executable: string; cwd: string; searchPath: string | undefined}
  checkpoint?: ClaudeBackgroundCheckpoint
  target(): { sessionId: string; cwd: string } | undefined
  authority(parentSessionId: string): ReturnType<typeof createClaudeBackgroundStatusAuthority>
  changed(): void
}) {
  const directory = options.checkpoint?.directory ?? await mkdtemp(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'cc-child-'))
  const socketPath = join(directory, 'status.sock'), token = options.checkpoint?.token ?? randomBytes(32).toString('hex')
  let checkpoint = options.checkpoint
  try { if (!checkpoint && options.profile) checkpoint = await claimClaudeBackgroundCheckpoint({profile:options.profile,parentSessionId:options.parentSessionId,endpoint:{directory,token}}) }
  catch (error) { await rm(directory,{recursive:true,force:true});throw error }
  let childUiPrepared = false
  try { childUiPrepared = !!(options.profile && options.childUiLaunch && await prepareClaudeOwnedChildUi({userDataDir: options.profile, ...options.childUiLaunch, directory, socketPath, token})) }
  catch (error) { if (!options.checkpoint) { await checkpoint?.retire(); await rm(directory, {recursive: true, force: true}) }; throw error }
  const listeners = new Set<() => void>()
  let target = options.target, parentChanged = options.changed
  let parentSessionId = options.parentSessionId
  let authority = options.authority(parentSessionId), closed = false, released = false, checking = false, releaseTimer: ReturnType<typeof setTimeout> | undefined
  let monitor: ReturnType<typeof setInterval> | undefined, closing: Promise<void> | undefined
  let workerLookupTimeout: ReturnType<typeof setTimeout> | undefined
  let statusUpdates = 0, lastPluginReport = -Infinity
  let nativeStatusTimer: ReturnType<typeof setInterval> | undefined
  const changed = (force = false): void => {
    const identity = JSON.stringify(status.identity)
    if (childUi && childUi.identity !== identity) retireChildUi()
    if (childUi && childUi.statusRegistration !== status.registration) {
      // Renew the reporter and helper scopes without withdrawing the verified worker's desktop.
      childUi.statusRegistration = status.registration
      childUi.helperNeedsGeneration = true
      childUi.helper.clear()
      childUi.main.renew()
    }
    if (!force && statusUpdates && status.value) return
    parentChanged()
    for (const listener of listeners) { try { listener() } catch { /* Isolate windows. */ } }
  }
  async function identifyLinkedWorker(pid: number, activeSessionId?: string) {
    const currentTarget = target(), currentAuthority = authority
    if (closed || !currentTarget || activeSessionId === parentSessionId) throw new Error('Background session is not linked to this parent')
    const value = await currentAuthority.identify(currentTarget.sessionId, pid, currentTarget.cwd)
    if (closed || currentAuthority !== authority || target()?.sessionId !== currentTarget.sessionId || value.sessionId !== currentTarget.sessionId
      || value.activeSessionId === parentSessionId || activeSessionId !== undefined && value.activeSessionId !== activeSessionId
      || value.pid !== pid || value.cwd !== currentTarget.cwd || target()?.cwd !== currentTarget.cwd || !/^[a-f0-9]{8}$/.test(value.jobId)
      || typeof value.start !== 'string' || !value.start || typeof value.hostStart !== 'string' || !value.hostStart
      || !Number.isSafeInteger(value.hostPid) || value.hostPid <= 1) throw new Error('Background status identity changed')
    return value
  }
  const status = createClaudeBackgroundStatus({ identify: (sessionId, pid) => identifyLinkedWorker(pid, sessionId), changed })
  let formatter: ReturnType<typeof createClaudeBackgroundFormatter> | undefined
  let launcher: Promise<string> | undefined
  let formatterRegistration = -1, formatterSequence = -1
  let childUi: {statusRegistration: number; identity: string; token: string; transport: ClaudeTerminalUiTransport; bridge: ReturnType<typeof createClaudeTerminalUiTransport>; owner: ClaudeBackgroundDesktopOwner; helper: ReturnType<typeof createClaudeBackgroundHelperProjection>; main: ReturnType<typeof createClaudeBackgroundMainObservation>; helperConfigPath: string; helperGeneration: string; helperNeedsGeneration?: boolean; helperKey?: string; rewindDraft?: boolean; rewindDraftRead?: number; finish(): void} | undefined
  function retireChildUi() {
    const held = childUi
    childUi = undefined
    if (!held) return
    held.helper.clear()
    held.main.clear()
    held.owner.controls.close()
    held.bridge.close()
    held.finish()
  }
  function currentChildUi() {
    return !closed && childUi?.identity === JSON.stringify(status.identity) ? childUi : undefined
  }
  async function childUiCurrent() {
    const held = currentChildUi()
    if (!held) return
    const {sessionId, pid, cwd} = held.owner.identity
    try {
      const fresh = await authority.identify(sessionId, pid, cwd)
      if (currentChildUi() !== held) return
      if (held.identity !== JSON.stringify(fresh)) {
        retireChildUi(); changed(true); return
      }
    } catch (error) {
      if (childUi === held) { retireChildUi(); changed(true) }
      throw error
    }
    return held
  }
  /** Original identity and a fresh per-worker socket/token scope every desktop attachment. */
  let preparingDesktop: Promise<ClaudeTerminalUiTransport | undefined> | undefined
  function desktopTransport() {
    return preparingDesktop ??= prepareDesktopTransport().finally(() => { preparingDesktop = undefined })
  }
  async function prepareDesktopTransport() {
    const identity = status.identity, registration = status.registration
    if (!childUiPrepared || closed || !identity) return
    const fresh = await authority.identify(identity.sessionId, identity.pid, identity.cwd)
    if (closed || registration !== status.registration || JSON.stringify(fresh) !== JSON.stringify(identity)) throw new Error('Background UI owner changed')
    const current = currentChildUi()
    if (current) return current.transport
    const marker = join(directory, 'worker-' + identity.pid + '.json'), info = await lstat(marker)
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.size > 65536) throw new Error('Unowned background UI startup marker')
    const proof = JSON.parse(await readFile(marker, 'utf8'))
    const workerName = typeof proof.configPath === 'string' ? proof.configPath.split('/').at(-2) : undefined
    if (proof.pid !== identity.pid || proof.start !== identity.start || proof.sessionId !== identity.sessionId || !workerName || !new RegExp('^w-' + identity.pid + '-[A-Za-z0-9]+$').test(workerName) || proof.configPath !== join(directory, 'workers', workerName, 'observer.json')) throw new Error('Background UI startup does not match its original owner')
    for (const path of [join(directory, 'workers'), join(directory, 'workers', workerName)]) {
      const info = await lstat(path)
      if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) throw new Error('Unowned background UI startup directory')
    }
    const configInfo = await lstat(proof.configPath)
    if (!configInfo.isFile() || configInfo.uid !== process.getuid?.() || (configInfo.mode & 0o077) !== 0 || configInfo.size > 65536) throw new Error('Unowned background UI startup config')
    const config = JSON.parse(await readFile(proof.configPath, 'utf8'))
    if (typeof config.transportEpoch !== 'string' || !/^[a-f0-9]{32}$/.test(config.transportEpoch)) throw new Error('Background UI transport epoch is invalid')
    if (!config.generations || typeof config.generations.main !== 'string' || typeof config.mainObservationClaimed !== 'boolean' || typeof config.generations.subagent !== 'string' || !config.generations.subagent) throw new Error('Background helper generation is invalid')
    if (config.jobSessionId !== identity.sessionId || typeof config.sessionId !== 'string' || !/^[a-f0-9-]{36}$/i.test(config.sessionId) || config.uiSocketPath !== join(proof.configPath.slice(0, -'/observer.json'.length), 'ui.sock') || typeof config.token !== 'string' || !/^[a-f0-9]{64}$/.test(config.token)) throw new Error('Background UI scope is invalid')
    if (closed || registration !== status.registration || JSON.stringify(status.identity) !== JSON.stringify(identity)) throw new Error('Background UI owner changed')
    retireChildUi()
    // A surviving worker keeps its replay window across API owners. Rotate its transport scope
    // before a replacement starts at sequence 1; the daemon's root job proof stays unchanged.
    const transportEpoch = randomBytes(16).toString('hex')
    const temporary = proof.configPath + '.' + randomBytes(8).toString('hex')
    writeFileSync(temporary, JSON.stringify({...config, sessionId: identity.activeSessionId, transportEpoch}), {mode: 0o600, flag: 'wx'})
    renameSync(temporary, proof.configPath)
    const scope = JSON.stringify(identity), ownerId = randomBytes(16).toString('hex')
    const bridge = createClaudeTerminalUiTransport({socketPath: config.uiSocketPath, token: config.token, transportEpoch,
      current: () => currentChildUi()?.owner.id === ownerId ? {pid: identity.pid, sessionId: identity.activeSessionId} : undefined})
    const transport: ClaudeTerminalUiTransport = { ...bridge.transport, async request(value) {
      const held = await childUiCurrent()
      if (held?.bridge !== bridge) throw new Error('Background UI owner changed')
      const result = await bridge.transport.request(value)
      if (await childUiCurrent() !== held) throw new Error('Background UI owner changed before its reply')
      return result
    } }
    let finish!: () => void
    const done = new Promise<void>(resolve => { finish = resolve })
    const owner: ClaudeBackgroundDesktopOwner = {id: ownerId, parentSessionId, identity: Object.freeze({...identity}), transport, done,
      get terminalRewindDraft() { return currentChildUi()?.owner === owner && childUi?.rewindDraft ? true : undefined },
      get controls() { return controls },
    }
    childUi = {statusRegistration: registration, identity: scope, token: config.token, bridge, transport, owner, helper: createClaudeBackgroundHelperProjection(), main: createClaudeBackgroundMainObservation({configPath: proof.configPath, sessionId: identity.activeSessionId, pid: identity.pid, recoverObservedMain: true}), helperConfigPath: proof.configPath, helperGeneration: config.generations.subagent, finish}
    const controls = createClaudeBackgroundControls({sessionId: identity.activeSessionId, transport, changed: () => changed(true)})
    // Native authority can restore the desktop before there is a status sample to publish.
    void refreshRewindDraft(childUi)
    changed(true)
    return transport
  }
  async function acceptMain(held: NonNullable<typeof childUi>, value: Record<string, unknown>) {
    const observed = await held.transport.request({subtype: 'apack_owner_snapshot', policy_only: true, follow_native_session: true}) as {sessionId?: unknown; statusCommand?: unknown; hooksDisabled?: unknown; policy?: {allowManagedHooksOnly?: unknown; disableAllHooks?: unknown}}
    if (await childUiCurrent() !== held) return false
    if (typeof observed.policy?.allowManagedHooksOnly !== 'boolean' || typeof observed.policy.disableAllHooks !== 'boolean' || typeof observed.hooksDisabled !== 'boolean') {
      held.main.clear(); changed(true); return false
    }
    const policyKey = JSON.stringify([observed.policy.allowManagedHooksOnly, observed.policy.disableAllHooks, observed.hooksDisabled])
    if (!held.main.matchesPolicy(observed.statusCommand, policyKey)) { held.main.withdraw(); changed(true); return false }
    if (observed.sessionId !== value.sessionId || observed.statusCommand !== value.command || policyKey !== value.policyKey) return false
    return held.main.accept(value)
  }
  async function restoreMain(held: NonNullable<typeof childUi>, registration: number, sequence: number) {
    const cost = status.value?.totalCostUsd
    if (!held.main.canRestore(cost)&&!held.main.canRetainWorkerObservation(cost)) return
    const observed = await held.transport.request({subtype: 'apack_owner_snapshot', policy_only: true, follow_native_session: true, include_main_status_cache: true, include_main_status_observation: held.main.canRetainWorkerObservation(cost)}) as {mainStatusObservation?:unknown; sessionId?: unknown; statusCommand?: unknown; cachedMainStatus?: unknown; hooksDisabled?: unknown; policy?: {allowManagedHooksOnly?: unknown; disableAllHooks?: unknown}}
    if (await childUiCurrent() !== held || registration !== status.registration || sequence !== status.sequence) return
    if (typeof observed.policy?.allowManagedHooksOnly !== 'boolean' || typeof observed.policy.disableAllHooks !== 'boolean' || typeof observed.hooksDisabled !== 'boolean') return
    const policyKey = JSON.stringify([observed.policy.allowManagedHooksOnly, observed.policy.disableAllHooks, observed.hooksDisabled])
    if (observed.sessionId !== status.identity?.activeSessionId || !held.main.matchesPolicy(observed.statusCommand, policyKey)) return
    if(held.main.canRetainWorkerObservation(cost)){
      const observation=observed.mainStatusObservation as {pending?:unknown;receipt?:unknown}|null|undefined
      if(observation?.pending===false&&observation.receipt!==null&&observation.receipt!==undefined)held.main.retainWorkerObservation(observation.receipt,cost)
      // An older input cost can precede the next native helper's debounce. Absent/unsupported
      // observation ends recovery; a known original result at another cost can catch up later.
      else if(observation?.pending!==true)held.main.discardWorkerObservation()
    }
    if (held.main.restoreCached(observed.cachedMainStatus, cost)) changed(true)
  }
  async function configureHelperScope(held: NonNullable<typeof childUi>, identity: Record<string, unknown>,
    snapshot: Record<string, unknown>, current: () => boolean): Promise<boolean | null> {
    if ((snapshot.command !== null && (typeof snapshot.command !== 'string' || snapshot.command.length > 32768))
      || typeof snapshot.policyKey !== 'string' || !/^\[(true|false),(true|false),(true|false)\]$/.test(snapshot.policyKey)
      || !Array.isArray(snapshot.agents) || snapshot.agents.length > 256) return null
    const key = JSON.stringify([identity.sessionId, identity.pid, snapshot.command, snapshot.policyKey])
    if (held.helperNeedsGeneration || held.helperKey !== undefined && held.helperKey !== key) {
      const raw = await readFile(held.helperConfigPath, 'utf8')
      // Revalidate before persisting a generation; a newer status may have won during I/O.
      if (!current()) return false
      const config = JSON.parse(raw)
      const generation = randomBytes(32).toString('hex')
      const temporary = held.helperConfigPath + '.' + randomBytes(8).toString('hex')
      writeFileSync(temporary, JSON.stringify({...config, generations: {...config.generations, subagent: generation}}), {mode: 0o600, flag: 'wx'})
      renameSync(temporary, held.helperConfigPath)
      held.helperGeneration = generation
      held.helperNeedsGeneration = false
    }
    if (!current()) return false
    held.helperKey = key
    return held.helper.configure({sessionId: identity.sessionId as string, pid: identity.pid as number, generation: held.helperGeneration,
      command: snapshot.command as string | null, policyKey: snapshot.policyKey, agents: snapshot.agents})
  }
  async function claimNativeStartup() {
    const linked = target(), registration = status.registration
    if (!linked || status.identity) return
    const markers = (await readdir(directory)).filter(name => /^worker-[1-9][0-9]*\.json$/.test(name))
    if (markers.length > 32) return
    const candidates: ClaudeBackgroundStatusIdentity[] = []
    for (const name of markers) {
      const pid = Number(name.slice(7, -5)), path = join(directory, name)
      if (!Number.isSafeInteger(pid) || pid <= 1) continue
      try {
        const info = await lstat(path)
        if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.size > 65536) continue
        const proof = JSON.parse(await readFile(path, 'utf8'))
        if (proof.pid !== pid || proof.sessionId !== linked.sessionId) continue
        const identity = await identifyLinkedWorker(pid)
        if (identity.sessionId === linked.sessionId && identity.cwd === linked.cwd && identity.start === proof.start) candidates.push(identity)
      } catch { /* Retired markers can remain until native startup replaces them. */ }
    }
    if (!closed && released && candidates.length === 1 && target()?.sessionId === linked.sessionId && target()?.cwd === linked.cwd) {
      status.claimNative(candidates[0], registration)
    }
  }
  async function refreshRewindDraft(held: NonNullable<typeof childUi>) {
    const revision = (held.rewindDraftRead ?? 0) + 1
    held.rewindDraftRead = revision
    try {
      const result = await held.transport.request({subtype:'apack_background_rewind_draft'}) as {available?: unknown}
      if (currentChildUi() !== held || held.rewindDraftRead !== revision || typeof result?.available !== 'boolean'
        || held.rewindDraft === result.available) return
      held.rewindDraft = result.available
      changed(true)
    } catch { /* Scoped native reads may be refused while its process or view changes. */ }
  }
  async function observeReleasedNativeStatus() {
    if (closed || !released || statusUpdates || Date.now() - lastPluginReport < 2000) return
    statusUpdates++
    try {
      if (!status.identity) await claimNativeStartup()
      if (!childUi && released) await desktopTransport()
      const held = childUi, registration = status.registration, sequence = status.sequence
      if (!held || !released) return
      const current = () => !closed && released && childUi === held && registration === status.registration && sequence === status.sequence
      // A replacement observer has no cached value and may have missed the native notification.
      if (held.rewindDraft !== false) await refreshRewindDraft(held)
      if (!current()) return
      const observed = await held.transport.request({subtype: 'apack_background_status_snapshot'}) as Record<string, unknown> | null
      if (!observed || !current() || observed.sessionId !== held.owner.identity.activeSessionId) return
      const helpers = observed.helpers
      if (!helpers || typeof helpers !== 'object' || Array.isArray(helpers)
        || observed.pluginSuppressed !== undefined && typeof observed.pluginSuppressed !== 'boolean') return
      if (observed.statusCommand !== null && (typeof observed.statusCommand !== 'string' || observed.statusCommand.length > 32768)) return
      if (!await configureHelperScope(held, {...observed, pid: held.owner.identity.pid}, helpers as Record<string, unknown>, current) || !current()) return
      held.main.configure(observed.statusCommand, (helpers as {policyKey: string}).policyKey)
      // Older workers only returned a snapshot when policy suppressed the plugin.
      // An ordinary fallback read leaves the live plugin's formatter registration in place.
      if (observed.pluginSuppressed !== false) formatterRegistration = -1
      if (status.observe(observed, registration, sequence)) await restoreMain(held, registration, sequence)
    } catch { /* The existing freshness deadline still withdraws unavailable status. */ }
    finally { statusUpdates--; changed() }
  }
  const server = createServer(async (request, response) => {
    const reply = (code: number, value: unknown) => { if (!response.destroyed && !response.writableEnded) { response.writeHead(code, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)) } }
    try {
      const helperRoute = request.url === '/native-status'
      const uiRoute = helperRoute || request.url === '/ui-host' || request.url === '/ui-event'
      if (closed || request.method !== 'POST' || (uiRoute ? !childUi || request.headers['x-apack-native-token'] !== childUi.token : request.headers['x-apack-native-token'] !== token)) return reply(403, {})
      let bytes = 0
      const chunks: Buffer[] = []
      for await (const chunk of request) { bytes += chunk.length; if (bytes > (request.url === '/ui-host' ? CLAUDE_UI_TEXT_MESSAGE_MAX_BYTES : request.url === '/background-formatter' || helperRoute ? 262144 : 65536)) return reply(413, {}); chunks.push(Buffer.from(chunk)) }
      if (closed) return reply(409, {})
      const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (!value || typeof value !== 'object' || Array.isArray(value)) return reply(400, {})
      if (uiRoute) {
        const held = await childUiCurrent()
        if (!held || request.headers['x-apack-native-token'] !== held.token) return reply(409, {})
        if (helperRoute) {
          if (value.kind === 'main') {
            try { const accepted = await acceptMain(held, value); changed(true); return reply(accepted ? 200 : 409, {}) }
            catch { return reply(409, {}) }
          }
          if (!held.helper.canAccept(value)) return reply(409, {})
          try {
            const observed = await held.transport.request({subtype: 'apack_owner_snapshot', policy_only: true, follow_native_session: true}) as {sessionId?: unknown; subagentCommand?: unknown; hooksDisabled?: unknown; policy?: {allowManagedHooksOnly?: unknown; disableAllHooks?: unknown}}
            if (await childUiCurrent() !== held || !held.helper.canAccept(value)) return reply(409, {})
            if (observed.sessionId !== value.sessionId || observed.subagentCommand !== value.command
              || typeof observed.policy?.allowManagedHooksOnly !== 'boolean' || typeof observed.policy.disableAllHooks !== 'boolean' || typeof observed.hooksDisabled !== 'boolean'
              || JSON.stringify([observed.policy.allowManagedHooksOnly, observed.policy.disableAllHooks, observed.hooksDisabled]) !== value.policyKey) {
              held.helper.clear(); changed(true); return reply(409, {})
            }
            if (!held.helper.accept(value)) return reply(409, {})
            changed(true); return reply(200, {})
          } catch {
            // A rejected snapshot cannot withdraw a newer caption that arrived while it was pending.
            if (childUi === held && held.helper.canAccept(value)) { held.helper.clear(); changed(true) }
            return reply(409, {})
          }
        }
        if (request.url === '/ui-event') {
          const event = value.event
          if (value.pid !== status.identity?.pid || value.sessionId !== status.identity?.activeSessionId || !event || typeof event !== 'object' || Array.isArray(event) || event.type !== 'system') return reply(409, {})
          if (event.subtype === 'apack_background_rewind_draft') {
            reply(200, {})
            void refreshRewindDraft(held)
          } else { held.bridge.receive(event); reply(200, {}) }
          return
        }
        if (!held.bridge.receiveHost(value, (result, current) => { void childUiCurrent().then(fresh => reply(current && fresh === held ? 200 : 409, {request_id: value.request_id, pid: value.pid, sessionId: value.sessionId, result})).catch(() => reply(409, {})) })) return reply(409, {})
        response.once('close', () => held.bridge.cancelHost(String(value.request_id)))
        return
      }
      if (request.url === '/background-register') {
        const lease = await status.register(value.sessionId, value.pid)
        clearTimeout(workerLookupTimeout); workerLookupTimeout = undefined
        formatter?.reset(); changed(true)
        if (releaseTimer) clearTimeout(releaseTimer); releaseTimer = undefined
        reply(200, lease); return
      }
      if (request.url === '/background-status') {
        statusUpdates++
        try {
          const {registration, sequence} = await status.accept(value)
          const leaseCurrent = () => !closed && registration === status.registration
          const reportCurrent = () => leaseCurrent() && sequence === status.sequence
          // A verified report can outlive its desktop setup. Only a changed lease needs registration.
          const pending = () => reply(leaseCurrent() ? 202 : 409, {})
          if (!reportCurrent()) return pending()
          lastPluginReport = Date.now()
          if (childUiPrepared && value.helpers !== undefined) {
            const helpers = value.helpers
            if (!helpers || typeof helpers !== 'object' || Array.isArray(helpers)) return reply(400, {})
            let held: typeof childUi
            try {
              await desktopTransport()
              held = await childUiCurrent()
            } catch { return pending() }
            if (!held || !reportCurrent()) return pending()
            const snapshot = helpers as Record<string, unknown>
            const current = () => childUi === held && reportCurrent()
            const configured = await configureHelperScope(held, value, snapshot, current)
            if (!current()) return pending()
            if (!configured) return reply(400, {})
            const main = value.formatter as {command?: unknown} | undefined
            const mainCommand = main?.command ?? null
            if (mainCommand !== null && (typeof mainCommand !== 'string' || mainCommand.length > 32768)) return reply(400, {})
            const startup = held.main.configure(mainCommand as string | null, snapshot.policyKey as string)
            if (startup && typeof startup === 'object' && !Array.isArray(startup)) {
              try { if (!await acceptMain(held, startup as Record<string, unknown>)) held.main.discardStartup() }
              catch { /* Native UI binding may still be starting. This same lease retries on its next status report. */ }
            }
            try { await restoreMain(held, registration, sequence) } catch { /* A still-starting native cache is retried by the next status report. */ }
            if (!current()) return pending()
          }
          if (value.formatter && !formatter) {
            launcher ??= installClaudeBackgroundFormatterLauncher()
            const path = await launcher
            if (!reportCurrent()) return pending()
            formatter ??= createClaudeBackgroundFormatter({launcher: path, socketPath, brokerToken: token, changed})
          }
          if (childUi && childUi.rewindDraft !== false && reportCurrent()) void refreshRewindDraft(childUi)
          const result = formatter?.configure(value)
          formatterRegistration = status.registration; formatterSequence = status.sequence
          changed(); reply(200, result ?? {}); return
        } finally { statusUpdates--; changed() }
      }
      if (request.url === '/background-formatter') {
        const identity = status.identity, registration = status.registration
        if (!identity || !status.value || !formatter?.matches(value)) return reply(409, {})
        const fresh = await authority.identify(identity.sessionId, identity.pid, identity.cwd)
        if (closed || registration !== status.registration || JSON.stringify(fresh) !== JSON.stringify(identity) || !status.value || !formatter?.matches(value)) return reply(409, {})
        formatter!.accept(value); reply(200, {}); return
      }
      reply(404, {})
    } catch { reply(409, {}) }
  })
  const close = () => closing ??= (async () => {
    closed = true; if (releaseTimer) clearTimeout(releaseTimer); if (monitor) clearInterval(monitor)
    if (nativeStatusTimer) clearInterval(nativeStatusTimer)
    clearTimeout(workerLookupTimeout)
    retireChildUi(); status.close(); formatter?.reset(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()))
    await authority.close(); await checkpoint?.retire(); await rm(directory, { recursive: true, force: true }); changed(); listeners.clear()
  })()
  async function checkReleasedChild() {
    const identity = status.identity, registration = status.registration
    if (closed || checking || !identity) return
    checking = true
    const current = authority
    try {
      const fresh = await current.identify(identity.sessionId, identity.pid, identity.cwd)
      if (JSON.stringify(fresh) !== JSON.stringify(identity)) throw new Error('Background status worker replaced')
    } catch {
      if (!closed && status.registration === registration && authority === current) {
        // Retire the process lease, retaining the small listener/plugin for a later original restart.
        retireChildUi(); status.reset(); formatter?.reset(); const retiring = current.close(); authority = options.authority(parentSessionId); await retiring
      }
    } finally { checking = false }
  }
  try {
    if (options.checkpoint) {
      const prior = await lstat(socketPath).catch(error => { if (error.code !== 'ENOENT') throw error })
      if (prior) { if (!prior.isSocket() || prior.uid !== process.getuid?.()) throw Error('Background checkpoint socket is not owned'); await unlink(socketPath) }
    }
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve) })
  }
  catch (error) { await close(); throw error }
  return {
    directory, socketPath, token,
    get desktopOwner(): ClaudeBackgroundDesktopOwner | undefined {
      return currentChildUi()?.owner
    },
    /** Original identity and a fresh per-worker socket/token scope every desktop attachment. */
    desktopTransport,
    get parentSessionId() { return parentSessionId },
    get value(): ClaudeBackgroundStatus | undefined {
      const value = status.value
      if (!value) return
      const current = currentChildUi()
      const formatted = formatterRegistration === status.registration && formatterSequence === status.sequence && formatter?.matchesCost(value.totalCostUsd)
      // Both producers use the same host monotonic clock. A later execution, including a failed
      // one, supersedes startup text even when its input cost has not changed.
      const nativeLatest = current?.main.matchesCost(value.totalCostUsd) && (!formatted || formatter?.startedAt === undefined || current.main.startedAt! >= formatter.startedAt)
      const text = nativeLatest ? current?.main.value(value.totalCostUsd) : formatted ? formatter?.value : undefined
      return {...value, ...(text !== undefined ? {statusLine: text} : {}),
        ...(current ? {agents: current.helper.tasks.filter(task => task.statusText !== undefined)} : {})}
    },
    get available() { return !closed },
    prepareWorkerLookup() {
      if (closed || released || status.identity || workerLookupTimeout) return
      const preparing = authority
      // A refused or cancelled launch must not leave an idle identity reader on the parent.
      workerLookupTimeout = setTimeout(() => {
        workerLookupTimeout = undefined
        if (closed || status.identity || target() || authority !== preparing) return
        authority = options.authority(parentSessionId)
        void preparing.close().catch(() => {})
      }, 30000)
      workerLookupTimeout.unref()
      void preparing.prepare().catch(() => {
        if (closed || status.identity || authority !== preparing) return
        authority = options.authority(parentSessionId)
      })
    },
    async resetParent(sessionId: string) {
      if (closed || sessionId === parentSessionId) return
      clearTimeout(workerLookupTimeout); workerLookupTimeout = undefined
      await checkpoint?.retire()
      checkpoint = options.profile ? await claimClaudeBackgroundCheckpoint({profile:options.profile,parentSessionId:sessionId,endpoint:{directory,token}}) : undefined
      retireChildUi(); parentSessionId = sessionId; status.reset(); formatter?.reset()
      const retiring = authority.close(); authority = options.authority(parentSessionId); await retiring
    },
    adoptParent(nextTarget: typeof options.target, changed: () => void) {
      if (closed) throw new Error('Background status observer closed')
      const retained = target()
      target = () => nextTarget() ?? retained
      parentChanged = changed; released = false
      if (releaseTimer) clearTimeout(releaseTimer); releaseTimer = undefined
      if (monitor) clearInterval(monitor); monitor = undefined
      if (nativeStatusTimer) clearInterval(nativeStatusTimer); nativeStatusTimer = undefined
    },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    async releaseParent() {
      if (released || closed) return
      released = true
      // The final canonical continuation can arrive after the parent PTY exits.
      // Keep startup files through the existing registration grace; admission still
      // requires that continuation and the original worker identity.
      monitor = setInterval(() => { void checkReleasedChild() }, 5000); monitor.unref()
      if (childUiPrepared) { nativeStatusTimer = setInterval(() => { void observeReleasedNativeStatus() }, 2000); nativeStatusTimer.unref() }
      if (!status.identity) { releaseTimer = setTimeout(() => { if (!status.identity) void close() }, 30000); releaseTimer.unref() }
    },
    close,
  }
}
export type ClaudeBackgroundStatusObserver = Awaited<ReturnType<typeof createClaudeBackgroundStatusObserver>>
