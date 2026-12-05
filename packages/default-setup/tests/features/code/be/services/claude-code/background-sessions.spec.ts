import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as agents from '../../../../../../src/features/code/be/services/claude-code/agents.ts'
import { backgroundSession } from '../../../../../../src/features/code/be/services/claude-code/background-sessions.ts'
const authority = vi.hoisted(() => {vi.resetModules();return {identify:vi.fn(),close:vi.fn(async()=>{})}})
vi.mock('#features/code/be/services/claude-code/background-status-authority.ts',()=>({createClaudeBackgroundStatusAuthority:()=>authority}))
const continuation = { sessionId: '24be904a-3c35-4981-9793-cbe7a6c19d46', continuedInSessionId: '05ff1d31-597d-4537-8737-4407191add6e', timestamp: '2026-10-29T12:13:13.909Z' }
const job = { kind: 'background' as const, id: '05ff1d31', sessionId: continuation.continuedInSessionId, cwd: '/owned/child-worktree', startedAt: 1, state: 'working' as const, status: 'idle' as const, pid: 119 }
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })
describe('linked background session controls', () => {
  it('reads only the durable linked child, including a child in a distinct worktree', async () => {
    vi.spyOn(agents, 'list').mockResolvedValue([{ ...job, id: '12345678', sessionId: continuation.sessionId }, job])
    const result = await backgroundSession(continuation, { operation: 'refresh' })
    expect(result).toMatchObject({ id: job.id, sessionId: job.sessionId, cwd: job.cwd, pid: 119, state: 'working' })
    expect(result).not.toHaveProperty('startedAt')
  })
  it('proves the full root and worker before accepting a live listing under the resumed session', async () => {
    const active='77777777-7777-4777-8777-777777777777'
    vi.spyOn(agents,'list').mockResolvedValue([{...job,sessionId:active}])
    authority.identify.mockResolvedValueOnce({sessionId:job.sessionId,activeSessionId:active,jobId:job.id,pid:job.pid,cwd:job.cwd})
    await expect(backgroundSession(continuation,{operation:'refresh'})).resolves.toMatchObject({sessionId:job.sessionId,pid:job.pid})
    expect(authority.identify).toHaveBeenLastCalledWith(job.sessionId,job.pid,job.cwd);expect(authority.close).toHaveBeenCalled()
    authority.identify.mockResolvedValueOnce({sessionId:active,activeSessionId:active,jobId:job.id,pid:job.pid,cwd:job.cwd})
    await expect(backgroundSession(continuation,{operation:'refresh'})).rejects.toThrow('identity changed')
  })
  it('does not adopt a short-id candidate after native authority refusal', async () => {
    vi.spyOn(agents,'list').mockResolvedValue([{...job,sessionId:'77777777-7777-4777-8777-777777777777'}])
    authority.identify.mockRejectedValueOnce(Error('Original full-root proof refused'))
    const stop=vi.spyOn(agents,'stop')
    await expect(backgroundSession(continuation,{operation:'stop',id:job.id,pid:job.pid})).rejects.toThrow('full-root proof refused')
    expect(stop).not.toHaveBeenCalled();expect(authority.close).toHaveBeenCalled()
  })
  it('waits through the observed persisted-record-before-registration gap', async () => {
    vi.useFakeTimers()
    const list = vi.spyOn(agents, 'list').mockResolvedValueOnce([{ ...job, pid: undefined, status: undefined }]).mockResolvedValue([job])
    const pending = backgroundSession(continuation, { operation: 'refresh' })
    await vi.advanceTimersByTimeAsync(250)
    await expect(pending).resolves.toMatchObject({ pid: 119 })
    expect(list).toHaveBeenCalledTimes(2)
  })
  it.skipIf(typeof process.getuid !== 'function')('shows only the original launcher diagnostic for the exact failed job', async () => {
    const profile = await mkdtemp(join(tmpdir(), 'apack-claude-job-'))
    try {
      const options = { env: { CLAUDE_CONFIG_DIR: profile } }
      const failedJob = { ...job, state: 'failed' as const, pid: undefined }
      const list = vi.spyOn(agents, 'list').mockResolvedValue([failedJob])
      const path = join(profile, 'jobs', job.id, 'state.json')
      await mkdir(join(profile, 'jobs', job.id), { recursive: true })
      const detail = 'launcher `/owned/launcher` could not be executed (EACCES)'
      const record = { daemonShort: job.id, sessionId: job.sessionId, cwd: job.cwd, state: 'failed', detail }
      await writeFile(path, JSON.stringify(record))
      const refresh = () => backgroundSession(continuation, { operation: 'refresh' }, options)
      await expect(refresh()).resolves.toMatchObject({ state: 'failed', failureDetail: detail })
      for (const change of [{ sessionId: continuation.sessionId }, { cwd: '/foreign' }, { state: 'working' }, { detail: 'Unrelated worker output' }]) {
        await writeFile(path, JSON.stringify({ ...record, ...change }))
        expect(await refresh()).not.toHaveProperty('failureDetail')
      }
      const foreignFile = join(profile, 'different-state.json')
      await writeFile(foreignFile, JSON.stringify(record))
      await rm(path)
      await symlink(foreignFile, path)
      expect(await refresh()).not.toHaveProperty('failureDetail')
      list.mockResolvedValue([job])
      expect(await refresh()).not.toHaveProperty('failureDetail')
    } finally { await rm(profile, { recursive: true, force: true }) }
  })
  it('returns absent rather than inventing completion when the job is not listed', async () => {
    vi.spyOn(agents, 'list').mockResolvedValue([])
    await expect(backgroundSession(continuation, { operation: 'refresh' })).resolves.toBeUndefined()
  })
  it('rechecks the worker and confirms original Stop from a second native listing', async () => {
    const list = vi.spyOn(agents, 'list').mockResolvedValueOnce([job]).mockResolvedValueOnce([{ ...job, state: 'stopped', pid: undefined, status: undefined }])
    const stop = vi.spyOn(agents, 'stop').mockResolvedValue('stopped 05ff1d31')
    const options = { cwd: '/owned/parent', timeoutMs: 15000 }
    await expect(backgroundSession(continuation, { operation: 'stop', id: job.id, pid: 119 }, options)).resolves.toMatchObject({ state: 'stopped', sessionId: job.sessionId })
    expect(stop).toHaveBeenCalledExactlyOnceWith(job.id, options)
    expect(list).toHaveBeenCalledTimes(2)
  })
  it.each([{ id: job.id, pid: 118 }, { id: '12345678', pid: 119 }, { id: job.id, pid: NaN }])('refuses stale worker or foreign job %#', async request => {
    vi.spyOn(agents, 'list').mockResolvedValue([job]); const stop = vi.spyOn(agents, 'stop')
    await expect(backgroundSession(continuation, { operation: 'stop', ...request })).rejects.toThrow('changed')
    expect(stop).not.toHaveBeenCalled()
  })
  it('does not treat successful command exit alone as Stop acknowledgement', async () => {
    vi.spyOn(agents, 'list').mockResolvedValue([job]); vi.spyOn(agents, 'stop').mockResolvedValue('ok')
    await expect(backgroundSession(continuation, { operation: 'stop', id: job.id, pid: 119 })).rejects.toThrow('not been confirmed')
  })
  it('rejects an invalid durable parent link before launching a native command', async () => {
    const list = vi.spyOn(agents, 'list')
    await expect(backgroundSession({ ...continuation, continuedInSessionId: continuation.sessionId }, { operation: 'refresh' })).rejects.toThrow('invalid')
    expect(list).not.toHaveBeenCalled()
  })
})
