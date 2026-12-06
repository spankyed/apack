import { PassThrough } from 'node:stream'
import { runThreadTeardown } from '#features/threads/be/thread-teardown.ts'
import { createClaudeTerminalViews, type ClaudeTerminalViewReply } from '#features/threads/be/claude-terminal-views.ts'
import * as checkpoint from '#features/code/be/services/claude-code/background-observer-checkpoint.ts'
import * as cliPath from '#features/code/be/utils/resolve-cli.ts'
import { getNativeBackgroundDesktopOwner, prepareNativeBackgroundDesktop, getNativeBackgroundStatus, restoreNativeBackgroundStatus, storeHandle, clearHandle, openConversation, getNativeLaunch, openNativeTerminal, getNativeTerminal, getConversation, isConversationBusy, killAllHandles } from '#features/code/be/services/claude-code/handle-store.ts'
import type { QueryHandle } from '#features/code/be/services/claude-code/query.ts'
import type { ClaudeNativeTerminalOwner } from '#features/code/be/services/claude-code/terminal-owner.ts'
const mocks = { prepare: vi.fn() }
const session = '11111111-1111-4111-8111-111111111111'
async function printOwner(configDir?: string, model: string | null = 'native-model') {
  const events = new PassThrough({ objectMode: true })
  const handle = { events, close: vi.fn(async () => { events.end() }), kill: vi.fn(() => events.end()), getPermissionMode: vi.fn(async () => 'plan'), getSettings: vi.fn(async () => ({ effective: {}, sources: [] })) } as unknown as QueryHandle
  const owner = await openConversation('thread', JSON.stringify({ profile:configDir?{configDir}:undefined, cwd: '/fixture', model: model ?? undefined, worktree: false }), async () => handle, async () => {})
  events.write({ type: 'system', subtype: 'init', session_id: session, cwd: '/native-cwd' })
  await vi.waitFor(() => expect(owner.sessionId).toBe(session))
  return { handle, owner }
}
function terminal() {
  let resolve!: () => void
  const done = new Promise<void>(yes => { resolve = yes })
  return { uiTransport: { promptHosts: { register: () => () => {}, answers: () => [], detach() {} }, request: vi.fn(async () => { throw new Error('UI is not used in the handoff fixture') }), subscribe: () => () => {} }, state: { ownerId: 'terminal-owner', sessionId: session, cwd: '/native-cwd', status: 'live', busy: false, tasks: [] }, busy: false, output: [], records: [], readJournal: vi.fn(async () => ({ entries: [], pending: false, problems: [] })), beforeRelease: vi.fn(), done,
    holdQuestionDialog: vi.fn(async () => {}), renderQuestionDialog: vi.fn(async () => { throw new Error('Question rendering is not used in this fixture') }), getQuestionDialogs: vi.fn(async () => []), rejectQuestionDialog: vi.fn(async () => {}), answerQuestionDialog: vi.fn(async () => {}), getPlanDialogs: vi.fn(async () => []), answerPlanDialog: vi.fn(async () => {}), getBashDialogs: vi.fn(async () => []), answerBashDialog: vi.fn(async () => {}), canReplyBackground: false, replyBackground: async () => { throw new Error('Unexpected background reply') }, refreshMcpInput: vi.fn(async () => {}), operateMcpUrl: vi.fn(async () => {}), operateMcpForm: vi.fn(async () => {}), cancelMcpInput: vi.fn(async () => {}), refreshNotice: vi.fn(async () => {}), answerNotice: vi.fn(async () => {}), getWorkflowDialogs: vi.fn(async () => []), answerWorkflowDialog: vi.fn(async () => {}), getGenericToolPermissionDialogs: vi.fn(async () => []), answerGenericToolPermissionDialog: vi.fn(async () => {}), getToolPermissionDialogs: vi.fn(async () => []), answerToolPermissionDialog: vi.fn(async () => {}), getFileDialogs: vi.fn(async () => []), answerFileDialog: vi.fn(async () => {}), controlMcpServer: vi.fn(async () => ({mcpServers:[]})), readAgentHistory: vi.fn(async () => { throw new Error('Agent history is not used in this fixture') }), operateTask: vi.fn(async () => ({ stopped: true })), getMemoryDialog: async () => { throw new Error('Memory is not used in this fixture') }, setAutoMemory: async () => {}, setAutoDream: async () => {}, getMcpStatus: vi.fn(async () => ({mcpServers:[]})), getModels: vi.fn(async () => ({ models: [] })), renameSession: vi.fn(async (title: string) => ({ title, message: 'Renamed' })), setModel: vi.fn(async (model: string) => ({selection:model,notice:`Set model to ${model} for this session only`})), setPermissionMode: vi.fn(async (mode: Parameters<ClaudeNativeTerminalOwner['setPermissionMode']>[0]) => mode), kill: vi.fn(resolve), close: vi.fn(async () => resolve()), subscribe: vi.fn(() => () => {}), input: vi.fn(() => true), resize: vi.fn(() => true), submit: vi.fn(async () => ({ sessionId: '11111111-1111-4111-8111-111111111111', uuid: '22222222-2222-4222-8222-222222222222', text: 'Draft' })) } satisfies ClaudeNativeTerminalOwner
}
afterEach(async () => { killAllHandles(); mocks.prepare.mockReset(); await Promise.resolve() })
it('prepares before close, starts after print exit, and refuses a second owner', async () => {
  const first = await printOwner(), native = terminal()
  const prepared = { start: vi.fn(async () => { await first.owner.done; expect(first.handle.close).toHaveBeenCalledOnce(); return native }), dispose: vi.fn(async () => {}) }
  mocks.prepare.mockImplementation(async () => { expect(first.handle.close).not.toHaveBeenCalled(); return prepared })
  expect(await openNativeTerminal('thread', { cliPath: '/native' }, mocks.prepare)).toBe(native)
  expect(mocks.prepare).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/native-cwd', sessionId: session, model: 'native-model', permissionMode: 'plan' }), undefined, 'thread')
  expect(getConversation('thread')).toBeUndefined(); expect(getNativeTerminal('thread')).toBe(native)
  await expect(openConversation('thread', 'other', async () => first.handle, async () => {})).rejects.toThrow('already exists')
  expect(() => storeHandle('thread', first.handle)).toThrow('Native terminal owns')
  expect(first.handle.kill).toHaveBeenCalledOnce()
  clearHandle('thread'); expect(getNativeTerminal('thread')).toBe(native)
  runThreadTeardown('thread'); expect(native.kill).toHaveBeenCalledOnce(); expect(getNativeTerminal('thread')).toBeUndefined()
})
it.each([null, 'configured-model'])('resumes with only an explicit launch model (%s)', async model => {
  const first = await printOwner(undefined, model), native = terminal()
  vi.mocked(first.handle.getSettings).mockResolvedValueOnce({ effective: {}, sources: [], applied: { model: 'effective-print-model' } })
  mocks.prepare.mockResolvedValueOnce({ start: async () => native, dispose: async () => {} })
  await openNativeTerminal('thread', {}, mocks.prepare)
  expect(mocks.prepare).toHaveBeenCalledWith(expect.objectContaining({ model: model ?? undefined }), undefined, 'thread')
})
it('passes an explicit auto-compact override to one native owner and omits it on reopen', async () => {
  await printOwner()
  const native = terminal(), replacement = terminal()
  mocks.prepare.mockResolvedValueOnce({ start: async () => native, dispose: async () => {} })
    .mockResolvedValueOnce({ start: async () => replacement, dispose: async () => {} })
  await openNativeTerminal('thread', { autoCompactWindow: 180000 }, mocks.prepare)
  expect(mocks.prepare.mock.calls[0][0].autoCompactWindow).toBe(180000)
  expect(await getNativeLaunch('thread')).not.toHaveProperty('autoCompactWindow')
  await native.close()

  await openNativeTerminal('thread', {}, mocks.prepare,
    async () => ({ settings: { effective: {}, sources: [] }, permissionMode: 'plan' }))
  expect(mocks.prepare.mock.calls[1][0]).toMatchObject({ sessionId: session })
  expect(mocks.prepare.mock.calls[1][0].autoCompactWindow).toBeUndefined()
})
it('keeps the print process available when preparation fails', async () => {
  const first = await printOwner()
  mocks.prepare.mockRejectedValueOnce(new Error('Configuration cannot be wrapped'))
  await expect(openNativeTerminal('thread', {}, mocks.prepare)).rejects.toThrow('cannot be wrapped')
  expect(first.handle.close).not.toHaveBeenCalled(); expect(first.handle.kill).not.toHaveBeenCalled()
  expect(getConversation('thread')?.owner).toBe(first.owner); expect(isConversationBusy('thread')).toBe(false)
})
it('cancels a handoff waiting for native settings without starting a terminal', async () => {
  const first = await printOwner()
  let resolve!: (value: { effective: {}; sources: [] }) => void
  vi.mocked(first.handle.getSettings).mockImplementationOnce(() => new Promise(yes => { resolve = yes }))
  const pending = openNativeTerminal('thread', {}, mocks.prepare), rejected = expect(pending).rejects.toThrow('cancelled')
  expect(isConversationBusy('thread')).toBe(true); expect(getConversation('thread')).toBeUndefined()
  await vi.waitFor(() => expect(resolve).toBeTypeOf('function'))
  runThreadTeardown('thread'); resolve({ effective: {}, sources: [] }); await rejected
  expect(mocks.prepare).not.toHaveBeenCalled(); expect(getNativeTerminal('thread')).toBeUndefined()
})
it('retires a late-created terminal when teardown wins during startup', async () => {
  await printOwner(); const native = terminal()
  let resolve!: (value: ClaudeNativeTerminalOwner) => void
  const prepared = { start: vi.fn(() => new Promise<ClaudeNativeTerminalOwner>(yes => { resolve = yes })), dispose: vi.fn(async () => {}) }
  mocks.prepare.mockResolvedValueOnce(prepared)
  const pending = openNativeTerminal('thread', {}, mocks.prepare), rejected = expect(pending).rejects.toThrow('cancelled')
  await vi.waitFor(() => expect(prepared.start).toHaveBeenCalledOnce())
  runThreadTeardown('thread'); resolve(native); await rejected
  expect(native.kill).toHaveBeenCalledOnce(); expect(prepared.dispose).toHaveBeenCalledOnce(); expect(getNativeTerminal('thread')).toBeUndefined()
})

it('drains the detached native owner before a replacement print process can spawn', async () => {
  await printOwner(); const native = terminal()
  native.kill.mockImplementation(() => {})
  mocks.prepare.mockResolvedValueOnce({start:vi.fn(async()=>native),dispose:vi.fn(async()=>{})})
  await openNativeTerminal('thread',{},mocks.prepare)
  runThreadTeardown('thread')
  const events = new PassThrough({objectMode:true})
  const handle = {events,close:vi.fn(async()=>{events.end()}),kill:vi.fn(()=>events.end())} as unknown as QueryHandle
  const spawn = vi.fn(async()=>handle)
  const replacement = openConversation('thread','replacement',spawn,async()=>{})
  await Promise.resolve();expect(spawn).not.toHaveBeenCalled()
  await native.close();const owner = await replacement
  expect(spawn).toHaveBeenCalledOnce();await owner.close()
})


it('cancels a reopen waiting for the previous terminal to finish without admitting a competing writer', async () => {
  await printOwner()
  const previous = terminal(), next = terminal()
  previous.kill.mockImplementation(() => {})
  mocks.prepare.mockResolvedValueOnce({ start: async () => previous, dispose: async () => {} })
    .mockResolvedValueOnce({ start: async () => next, dispose: async () => {} })
  await openNativeTerminal('thread', {}, mocks.prepare)
  const resume = (await getNativeLaunch('thread'))!
  runThreadTeardown('thread')

  const controller = new AbortController()
  const read = vi.fn(async () => ({ settings: { effective: {}, sources: [] }, permissionMode: 'plan' as const }))
  const cancelled = vi.fn()
  const opening = openNativeTerminal('thread', { resume, signal: controller.signal }, mocks.prepare, read)
    .catch(error => cancelled(error))
  try {
    expect(isConversationBusy('thread')).toBe(true)
    controller.abort()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(cancelled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'Native terminal startup was cancelled' }))
    expect(isConversationBusy('thread')).toBe(false)
    expect(read).not.toHaveBeenCalled()
    expect(previous.kill).toHaveBeenCalledOnce()
    expect(getNativeTerminal('thread')).toBeUndefined()

    const retry = openNativeTerminal('thread', { resume }, mocks.prepare, read)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(read).not.toHaveBeenCalled()
    await previous.close()
    expect(await retry).toBe(next)
    expect(read).toHaveBeenCalledOnce()
  } finally {
    await previous.close()
    await opening
  }
})

it('clears the window startup after cancel while shared background recovery still runs', async () => {
  const first = await printOwner(), next = terminal()
  let release!: (path: string) => void
  const executable = new Promise<string>(resolve => { release = resolve })
  const resolveCli = vi.spyOn(cliPath, 'resolveForService').mockReturnValueOnce(executable)
  const claim = vi.spyOn(checkpoint, 'claimClaudeBackgroundCheckpoint').mockResolvedValueOnce(undefined)
  const continuation = { sessionId: session, continuedInSessionId: '22222222-2222-4222-8222-222222222222', timestamp: '2026-10-30T00:00:00Z' }
  const restore = restoreNativeBackgroundStatus('thread', continuation, '/native-cwd')
  mocks.prepare.mockResolvedValueOnce({ start: async () => next, dispose: async () => {} })
  const views = createClaudeTerminalViews({
    get: getNativeTerminal,
    open: (threadId, signal) => openNativeTerminal(threadId, { signal }, mocks.prepare),
    restoreBackground: () => restore,
  })
  const mount = { type: 'CLAUDE_TERMINAL_MOUNT', threadId: 'thread', mountId: '33333333-3333-4333-8333-333333333333' } as const
  const send = vi.fn<(state: ClaudeTerminalViewReply) => void>()
  try {
    views.handle(mount, 'window', send)
    views.handle({ ...mount, type: 'CLAUDE_TERMINAL_OPEN' }, 'window', send)
    const openingId = send.mock.calls.at(-1)![0].openingId!
    expect(openingId).toBeTruthy()
    views.handle({ ...mount, type: 'CLAUDE_TERMINAL_CANCEL_OPEN', openingId }, 'window', send)
    await vi.waitFor(() => expect(send.mock.calls.at(-1)![0]).toMatchObject({ opening: false, problem: 'Native startup cancelled' }))
    expect(claim).not.toHaveBeenCalled()
    expect(first.handle.close).not.toHaveBeenCalled()
    expect(getConversation('thread')?.owner).toBe(first.owner)

    views.handle({ ...mount, type: 'CLAUDE_TERMINAL_OPEN' }, 'window', send)
    expect(send.mock.calls.at(-1)![0].openingId).not.toBe(openingId)
    expect(mocks.prepare).not.toHaveBeenCalled()
    release('/fixture/claude')
    await restore
    await vi.waitFor(() => expect(send.mock.calls.at(-1)![0]).toMatchObject({ opening: false, state: { sessionId: session } }))
    expect(claim).toHaveBeenCalledOnce()
    expect(mocks.prepare).toHaveBeenCalledOnce()
    expect(getNativeTerminal('thread')).toBe(next)
  } finally {
    release('/fixture/claude')
    await restore
    views.clear()
    claim.mockRestore()
    resolveCli.mockRestore()
  }
})

it('reopens a stopped native session only after fresh settings preflight finishes', async () => {
  await printOwner(); const first = terminal(), second = terminal()
  mocks.prepare.mockResolvedValueOnce({ start: async () => first, dispose: async () => {} })
  await openNativeTerminal('thread', {}, mocks.prepare); await first.close(); await first.done
  const fresh = { settings: { effective: { disableAllHooks: true }, sources: [] }, permissionMode: 'plan' as const }
  let finish!: (value: typeof fresh) => void
  const read = vi.fn((_options: unknown) => new Promise<typeof fresh>(resolve => { finish = resolve }))
  mocks.prepare.mockResolvedValueOnce({ start: async () => second, dispose: async () => {} })
  const pending = openNativeTerminal('thread', { cliPath: '/new-native' }, mocks.prepare, read)
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce())
  expect(read).toHaveBeenCalledWith(expect.objectContaining({ sessionId: session, cwd: '/native-cwd', cliPath: '/new-native' }))
  expect(read.mock.calls[0]![0]).not.toHaveProperty('worktree')
  expect(mocks.prepare).toHaveBeenCalledTimes(1); expect(isConversationBusy('thread')).toBe(true)
  await expect(openNativeTerminal('thread', {}, mocks.prepare, read)).rejects.toThrow('idle')
  finish(fresh); expect(await pending).toBe(second)
  expect(mocks.prepare).toHaveBeenLastCalledWith(expect.objectContaining({ settings: fresh.settings, sessionId: session, permissionMode: 'plan' }), undefined, 'thread')
})

it('cancels a stopped-session preflight on teardown and cannot resurrect its launch', async () => {
  await printOwner(); const first = terminal()
  mocks.prepare.mockResolvedValueOnce({ start: async () => first, dispose: async () => {} })
  await openNativeTerminal('thread', {}, mocks.prepare); await first.close(); await first.done
  let finish!: (value: { settings: { effective: {}; sources: [] }; permissionMode: 'plan' }) => void
  const read = vi.fn(() => new Promise<{ settings: { effective: {}; sources: [] }; permissionMode: 'plan' }>(resolve => { finish = resolve }))
  const pending = openNativeTerminal('thread', {}, mocks.prepare, read), rejected = expect(pending).rejects.toThrow('changed')
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce()); runThreadTeardown('thread')
  finish({ settings: { effective: {}, sources: [] }, permissionMode: 'plan' }); await rejected
  expect(mocks.prepare).toHaveBeenCalledTimes(1); expect(getNativeTerminal('thread')).toBeUndefined()
  await expect(openNativeTerminal('thread', {}, mocks.prepare, read)).rejects.toThrow('idle')
})

it('retains a stopped-session retry after a failed settings read without starting another owner', async () => {
  await printOwner(); const first = terminal(), next = terminal()
  mocks.prepare.mockResolvedValueOnce({ start: async () => first, dispose: async () => {} })
  await openNativeTerminal('thread', {}, mocks.prepare); await first.close(); await first.done
  await expect(openNativeTerminal('thread', {}, mocks.prepare, async () => { throw Error('Settings unavailable') })).rejects.toThrow('Settings unavailable')
  expect(isConversationBusy('thread')).toBe(false); expect(mocks.prepare).toHaveBeenCalledTimes(1)
  mocks.prepare.mockResolvedValueOnce({ start: async () => next, dispose: async () => {} })
  expect(await openNativeTerminal('thread', {}, mocks.prepare, async () => ({ settings: { effective: {}, sources: [] }, permissionMode: 'plan' }))).toBe(next)
})


it('reopens validated persisted launch intent without any in-memory prior owner', async () => {
  const native = terminal(), prepare = vi.fn(async () => ({ start: async () => native, dispose: async () => {} }))
  const read = vi.fn(async () => ({ settings: { effective: {}, sources: [] }, permissionMode: 'plan' as const }))
  const resume = {sessionId:session,cwd:'/saved',allowedTools:['Read'],disallowedTools:['Bash'],appendSystemPrompt:'Saved review instructions',addDir:['/reference']}
  expect(await openNativeTerminal('cold', {resume}, prepare, read)).toBe(native)
  expect(read).toHaveBeenCalledWith(expect.objectContaining(resume))
  expect(prepare).toHaveBeenCalledWith(expect.objectContaining({...resume,permissionMode:'plan'}), undefined, 'cold')
  expect(await getNativeLaunch('cold')).not.toHaveProperty('settings')
  await expect(openNativeTerminal('invalid', {resume:{...resume,env:{TOKEN:'not persisted'}} as typeof resume}, prepare, read)).rejects.toThrow()
  expect(prepare).toHaveBeenCalledTimes(1)
})


it('honors newly staged launch choices instead of the retained stopped-owner snapshot', async () => {
  await printOwner(); const first = terminal(), next = terminal()
  mocks.prepare.mockResolvedValueOnce({start:async()=>first,dispose:async()=>{}})
  await openNativeTerminal('thread',{},mocks.prepare);await first.close();await first.done
  const read = vi.fn(async()=>({settings:{effective:{},sources:[]},permissionMode:'plan' as const}))
  mocks.prepare.mockResolvedValueOnce({start:async()=>next,dispose:async()=>{}})
  await openNativeTerminal('thread',{resume:{sessionId:session,cwd:'/native-cwd',model:'haiku',permissionMode:'plan'}},mocks.prepare,read)
  expect(read).toHaveBeenCalledWith(expect.objectContaining({model:'haiku',permissionMode:'plan'}))
})

it('aborts a pending read-only handoff without closing the print owner or admitting a late settings reply', async () => {
 const first=await printOwner(),abort=new AbortController();let resolve!:(value:{effective:{};sources:[]})=>void;
 vi.mocked(first.handle.getSettings).mockImplementationOnce(()=>new Promise(yes=>{resolve=yes}));
 const pending=openNativeTerminal('thread',{signal:abort.signal},mocks.prepare);const rejected=expect(pending).rejects.toThrow('cancelled');
 await vi.waitFor(()=>expect(resolve).toBeTypeOf('function'));abort.abort();await rejected;
 expect(first.handle.close).not.toHaveBeenCalled();expect(first.handle.kill).not.toHaveBeenCalled();expect(getConversation('thread')?.owner).toBe(first.owner);expect(isConversationBusy('thread')).toBe(false);
 resolve({effective:{},sources:[]});await Promise.resolve();expect(mocks.prepare).not.toHaveBeenCalled();
 const native=terminal();mocks.prepare.mockResolvedValueOnce({start:async()=>native,dispose:vi.fn(async()=>{})});
 expect(await openNativeTerminal('thread',{},mocks.prepare)).toBe(native);expect(mocks.prepare.mock.calls[0][0].signal.aborted).toBe(false);
});


it('applies staged directory roots during a live print handoff while preserving original launch restrictions',async()=>{
 await printOwner();const native=terminal();mocks.prepare.mockResolvedValue({start:async()=>native,dispose:async()=>{}})
 await openNativeTerminal('thread',{resume:{sessionId:session,cwd:'/native-cwd',addDir:['/extra project']}},mocks.prepare)
 expect(mocks.prepare).toHaveBeenCalledWith(expect.objectContaining({sessionId:session,cwd:'/native-cwd',addDir:['/extra project'],model:'native-model',permissionMode:'plan'}), undefined, 'thread')
 expect((await getNativeLaunch('thread'))?.addDir).toEqual(['/extra project'])
})
it('refuses staged roots from a different session before closing the live print owner',async()=>{
 const first=await printOwner()
 await expect(openNativeTerminal('thread',{resume:{sessionId:'22222222-2222-4222-8222-222222222222',cwd:'/native-cwd',addDir:['/foreign']}},mocks.prepare)).rejects.toThrow('matches')
 expect(mocks.prepare).not.toHaveBeenCalled();expect(first.handle.close).not.toHaveBeenCalled()
})

it.each([{channels:['plugin:review@owned']},{channels:[]}])('uses saved channel selection during idle print-to-native handoff: $channels',async({channels})=>{
 await printOwner();const native=terminal()
 mocks.prepare.mockResolvedValueOnce({start:async()=>native,dispose:async()=>{}})
 await openNativeTerminal('thread',{resume:{sessionId:session,cwd:'/native-cwd',channels}},mocks.prepare)
 expect(mocks.prepare).toHaveBeenCalledWith(expect.objectContaining({channels}), undefined, 'thread')
})

it('retains the original child observer after parent exit and reuses it on same-session reopening',async()=>{
 await printOwner()
 const child='22222222-2222-4222-8222-222222222222',continuation={sessionId:session,continuedInSessionId:child,timestamp:'2026-10-30T00:00:00Z'}
 const transport={} as import('#features/code/be/services/claude-code/terminal-ui.ts').ClaudeTerminalUiTransport
 const desktop={id:'desktop-original',parentSessionId:session,identity:{jobId:'22222222',sessionId:child,activeSessionId:child,pid:119,start:'worker-start',hostPid:100,hostStart:'host-start',cwd:'/native-cwd'},registration:1,transport,done:new Promise<void>(()=>{})}
 const prepareDesktop=vi.fn(async()=>transport)
 const observer={parentSessionId:session,value:{jobId:'22222222',sessionId:child,pid:119},desktopOwner:desktop,desktopTransport:prepareDesktop,subscribe:vi.fn(()=>()=>{}),close:vi.fn(async()=>{})} as unknown as NonNullable<ClaudeNativeTerminalOwner['backgroundObserver']>
 const first={...terminal(),backgroundObserver:observer},second={...terminal(),backgroundObserver:observer}
 mocks.prepare.mockResolvedValueOnce({start:async()=>first,dispose:async()=>{}})
 await openNativeTerminal('thread',{},mocks.prepare);await first.close();await first.done
 expect(getNativeTerminal('thread')).toBeUndefined();expect(getNativeBackgroundStatus('thread',continuation)?.pid).toBe(119)
 expect(getNativeBackgroundStatus('thread',{...continuation,sessionId:child})).toBeUndefined()
 expect(getNativeBackgroundDesktopOwner('thread',continuation)).toBe(desktop)
 expect(getNativeBackgroundDesktopOwner('thread',{...continuation,continuedInSessionId:session})).toBeUndefined()
 await expect(prepareNativeBackgroundDesktop('thread',continuation,'22222222',119)).resolves.toBe(desktop)
 for(const [target,job,pid] of [[{...continuation,sessionId:child},'22222222',119],[continuation,'foreign',119],[continuation,'22222222',120]] as const){
  await expect(prepareNativeBackgroundDesktop('thread',target,job,pid)).rejects.toThrow('worker changed')
 }
 expect(prepareDesktop).toHaveBeenCalledOnce()
 mocks.prepare.mockResolvedValueOnce({start:async()=>second,dispose:async()=>{}})
 await openNativeTerminal('thread',{},mocks.prepare,async()=>({settings:{effective:{},sources:[]},permissionMode:'plan'}))
 expect(mocks.prepare.mock.calls.at(-1)?.[1]).toBe(observer);expect(observer.close).not.toHaveBeenCalled()
 let finish!:(value:typeof transport)=>void
 prepareDesktop.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
 const pendingDesktop=prepareNativeBackgroundDesktop('thread',continuation,'22222222',119)
 runThreadTeardown('thread');finish(transport)
 await expect(pendingDesktop).rejects.toThrow('unavailable')
 expect(observer.close).toHaveBeenCalledOnce();expect(getNativeBackgroundStatus('thread',continuation)).toBeUndefined()
 expect(getNativeBackgroundDesktopOwner('thread',continuation)).toBeUndefined()
})


it('retains the print owner profile through terminal handoff without persisting its environment', async () => {
  await printOwner('/private/app owned/claude')
  const native = terminal()
  mocks.prepare.mockResolvedValue({start: async () => native, dispose: async () => {}})
  await openNativeTerminal('thread', {}, mocks.prepare)
  expect(mocks.prepare).toHaveBeenCalledWith(expect.objectContaining({env: {CLAUDE_CONFIG_DIR: '/private/app owned/claude',CLAUDE_SECURESTORAGE_CONFIG_DIR:undefined}}), undefined, 'thread')
  const saved = await getNativeLaunch('thread')
  expect(saved).not.toHaveProperty('env')
})
