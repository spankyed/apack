import { randomUUID } from 'node:crypto'
import type { ClaudeBackgroundStatus } from '../../../common/native-background.ts'
export interface ClaudeBackgroundStatusIdentity { jobId: string; sessionId: string; activeSessionId: string; pid: number; start: string; hostPid: number; hostStart: string; cwd: string }
const object = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0
const amount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0
/** One child lease per parent; every write revalidates the original process incarnation. */
export function createClaudeBackgroundStatus(options: {
  identify(sessionId: string, pid: number): Promise<ClaudeBackgroundStatusIdentity>
  changed(): void
  now?(): number
}) {
  const now = options.now ?? Date.now
  let closed = false, nextRegistration = 0, acceptedRegistration = 0
  let expiry: ReturnType<typeof setTimeout> | undefined
  let lease: { token: string; identity: ClaudeBackgroundStatusIdentity; sequence: number; info?: ClaudeBackgroundStatus } | undefined
  function validate(value: Record<string, unknown>) {
    const metadata = object(value.metadata), usage = object(value.usage), context = object(usage?.context), cost = object(usage?.cost)
    if (!metadata || typeof metadata.model !== 'string' || !metadata.model || metadata.model.length > 256 || !count(metadata.turns) || !usage || !amount(usage.startedAt)
      || usage.context !== undefined && (!context || !count(context.tokens) || !count(context.window) || !amount(context.percent))
      || usage.cost !== undefined && (!cost || !amount(cost.usd))) throw new Error('Invalid original background status')
    return { model: metadata.model, turns: metadata.turns, startedAt: usage.startedAt, context, cost }
  }
  function publish(current: NonNullable<typeof lease>, { model, turns, startedAt, context, cost }: ReturnType<typeof validate>) {
    current.info = { jobId: current.identity.jobId, sessionId: current.identity.sessionId, pid: current.identity.pid, observedAt: now(), model, turns, startedAt,
      ...(context ? { context: { tokens: context.tokens as number, window: context.window as number, percent: context.percent as number } } : {}), ...(cost ? { totalCostUsd: cost.usd as number } : {}) }
    if (expiry) clearTimeout(expiry)
    const info = current.info
    expiry = setTimeout(() => {
      expiry = undefined
      if (!closed && lease && lease.info === info) { lease.info = undefined; options.changed() }
    }, 5000)
    expiry.unref?.()
    options.changed()
  }
  return {
    async register(sessionId: string, pid: number) {
      if (closed || !Number.isSafeInteger(pid) || pid <= 1) throw new Error('Background status owner unavailable')
      const registration = ++nextRegistration, identity = await options.identify(sessionId, pid)
      if (closed || registration < acceptedRegistration || identity.activeSessionId !== sessionId || identity.pid !== pid) throw new Error('Background status registration expired')
      // Completion order must not let an older lookup displace a newer accepted producer.
      // Failed identity lookups do not retire another pending registration.
      // A reloaded hook starts its counter again, even when the native process has not changed.
      const info = lease && JSON.stringify(lease.identity) === JSON.stringify(identity) ? lease.info : undefined
      lease = { token: randomUUID(), identity, sequence: 0, info }; acceptedRegistration = registration; options.changed()
      return { token: lease.token }
    },
    // Only the local observer can claim an identity proven by the native background authority.
    claimNative(identity: ClaudeBackgroundStatusIdentity, registration: number) {
      if (closed || lease || acceptedRegistration !== registration) return false
      lease = { token: randomUUID(), identity, sequence: 0 }
      acceptedRegistration = ++nextRegistration
      options.changed()
      return true
    },
    async accept(value: Record<string, unknown>) {
      const current = lease
      if (closed || !current || value.sessionId !== current.identity.activeSessionId || value.pid !== current.identity.pid || value.token !== current.token || !count(value.sequence) || value.sequence <= current.sequence) throw new Error('Background status lease expired')
      const observation = validate(value)
      const identity = await options.identify(current.identity.activeSessionId, current.identity.pid)
      if (closed || lease !== current || value.sequence <= current.sequence || JSON.stringify(identity) !== JSON.stringify(current.identity)) throw new Error('Background status worker replaced')
      current.sequence = value.sequence
      const accepted = { registration: acceptedRegistration, sequence: current.sequence }
      publish(current, observation)
      return accepted
    },
    // The caller has already revalidated the authenticated worker that answered the native snapshot.
    observe(value: Record<string, unknown>, registration: number, sequence: number) {
      const current = lease
      if (closed || !current || acceptedRegistration !== registration || current.sequence !== sequence
        || value.sessionId !== current.identity.activeSessionId) return false
      publish(current, validate(value))
      return true
    },
    get identity() { return closed || !lease ? undefined : { ...lease.identity } },
    get registration() { return acceptedRegistration },
    get sequence() { return lease?.sequence ?? -1 },
    reset() { lease = undefined; acceptedRegistration = ++nextRegistration; if (expiry) clearTimeout(expiry); expiry = undefined; options.changed() },
    get value(): ClaudeBackgroundStatus | undefined { const info = lease?.info; return !closed && info && now() - info.observedAt <= 5000 ? info : undefined },
    close() { closed = true; lease = undefined; if (expiry) clearTimeout(expiry); expiry = undefined },
  }
}
