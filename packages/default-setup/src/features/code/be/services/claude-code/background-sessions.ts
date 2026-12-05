import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import * as agents from './agents.ts'
import { createClaudeBackgroundStatusAuthority } from './background-status-authority.ts'
import { buildChildEnv } from './runner.ts'
import { configDir } from './sessions.ts'
import { parseClaudeNativeContinuation, type ClaudeNativeContinuation } from './terminal-session.ts'
import type { SubcommandOptions } from './subcommand.ts'
import type { ClaudeBackgroundSession, ClaudeBackgroundSessionRequest } from '../../../common/native-background.ts'

const maximumJobStateBytes = 256 * 1024

/** The pinned CLI keeps launcher failures in the job record after its stream closes. */
async function failedLauncherDetail(row: {id: string; sessionId: string; cwd: string}, options: SubcommandOptions) {
  if (typeof process.getuid !== 'function' || !constants.O_NOFOLLOW) return
  try {
    const root = await realpath(configDir(buildChildEnv(options.env)))
    const directory = join(root, 'jobs', row.id)
    if (await realpath(directory) !== directory) return
    const path = join(directory, 'state.json')
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const before = await file.stat()
      if (!before.isFile() || before.uid !== process.getuid() || before.nlink !== 1 || before.size > maximumJobStateBytes) return
      const bytes = Buffer.alloc(before.size + 1)
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
      const after = await file.stat(), named = await lstat(path)
      if (await realpath(directory) !== directory || !named.isFile() || named.dev !== before.dev || named.ino !== before.ino
        || after.size !== bytesRead || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) return
      const state = JSON.parse(bytes.subarray(0, bytesRead).toString('utf8'))
      if (state?.daemonShort !== row.id || state.sessionId !== row.sessionId || state.cwd !== row.cwd || state.state !== 'failed'
        || typeof state.detail !== 'string' || state.detail.length > 1200) return
      // eslint-disable-next-line no-control-regex -- Do not surface terminal control characters as a job diagnostic.
      const launcherFailure = /^launcher `[^`\u0000-\u001f\u007f]+` (?:could not be executed \((?:EACCES|EPERM)\)|was deleted or moved \(ENOENT\) — fix CLAUDE_CODE_PROCESS_WRAPPER, then run your command again)$/u
      return launcherFailure.test(state.detail) ? state.detail : undefined
    } finally { await file.close() }
  } catch { /* A missing or replaced record never changes the live listing. */ }
}

/** Read only the child linked by the original parent's durable journal. */
export async function backgroundSession(
  continuation: ClaudeNativeContinuation,
  request: ClaudeBackgroundSessionRequest,
  options: SubcommandOptions = {},
): Promise<ClaudeBackgroundSession | undefined> {
  if (!parseClaudeNativeContinuation({ ...continuation, type: 'continued-in' }, continuation.sessionId)) throw new Error('Native continuation identity is invalid')
  const read = async (): Promise<ClaudeBackgroundSession | undefined> => {
    const rows = await agents.list({ ...options, all: true })
    const matches = rows.filter(row => row.kind === 'background' && row.id === continuation.continuedInSessionId.slice(0,8))
    if (matches.length > 1) throw new Error('Native background identity is ambiguous')
    const row = matches[0]
    if (!row || row.kind !== 'background' || row.id === undefined || row.state === undefined) return
    // The original listing reports the live resume session, while the durable parent link names the job root.
    // A matching short id only selects a candidate; the native authority proves its full root and process.
    if (row.sessionId !== continuation.continuedInSessionId) {
      if (!row.pid || !row.sessionId || !['working','blocked'].includes(row.state)) return
      const authority = createClaudeBackgroundStatusAuthority(continuation.sessionId, {...options,cwd:row.cwd,env:buildChildEnv(options.env)})
      try {
        const identity = await authority.identify(continuation.continuedInSessionId,row.pid,row.cwd)
        if (identity.sessionId !== continuation.continuedInSessionId || identity.activeSessionId !== row.sessionId || identity.jobId !== row.id || identity.pid !== row.pid || identity.cwd !== row.cwd) throw new Error('Native background identity changed')
      } finally { await authority.close() }
    }
    const failureDetail = row.state === 'failed' && row.sessionId === continuation.continuedInSessionId
      ? await failedLauncherDetail({id: row.id, sessionId: row.sessionId, cwd: row.cwd}, options) : undefined
    return { id: row.id, sessionId: continuation.continuedInSessionId, cwd: row.cwd, state: row.state,
      ...(failureDetail ? { failureDetail } : {}),
      ...(row.pid !== undefined ? { pid: row.pid } : {}), ...(row.name ? { name: row.name } : {}),
      ...(row.status ? { status: row.status } : {}), ...(row.waitingFor ? { waitingFor: row.waitingFor } : {}) }
  }
  let current = await read()
  // Native persists the fork before its worker registers; bound that observed startup gap.
  if (request.operation === 'refresh') {
    for (let attempt = 0; attempt < 3 && current?.state === 'working' && current.pid === undefined; attempt++) {
      await delay(250, undefined, options.signal ? { signal: options.signal } : undefined)
      current = await read()
    }
    return current
  }
  if (!current || current.id !== request.id || !Number.isSafeInteger(request.pid) || request.pid <= 1 || current.pid !== request.pid
    || !['working', 'blocked'].includes(current.state)) throw new Error('Background session changed; refresh before stopping it')
  await agents.stop(current.id, options)
  const stopped = await read()
  if (stopped?.state !== 'stopped') throw new Error('Native background Stop has not been confirmed; refresh its status')
  return stopped
}
