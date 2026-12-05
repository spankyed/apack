import vm from 'node:vm'
import { randomUUID, createHash } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { claudeTerminalFileRuntime } from '#features/code/be/services/claude-code/terminal-file-runtime.ts'
import { claudeTerminalUiRuntime } from '#features/code/be/services/claude-code/terminal-ui-runtime.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function fixture() {
  let sessionId = '11111111-1111-4111-8111-111111111111'
  let nativeSessionId = sessionId
  const item = { id: 'dialog-1', kind: 'permission_file', payload: { requestId: 'read-1', toolName: 'Read', operationType: 'read', input: { file_path: '/original' } } }
  const state = { open: [item] }
  const answer = vi.fn((_id: unknown, _result: unknown) => { state.open = [] })
  const store = { getState: () => state, answer }
  let appState = { mcp: {clients:[] as {name:string,type:string}[],tools:[] as {name:string}[]}, settings: { showClearContextOnPlanAccept: false }, toolPermissionContext: { mode: 'plan', prePlanMode: 'default', isAutoModeAvailable: true, isBypassPermissionsModeAvailable: false } }
  let turnBusy = false
  const activityListeners = new Set<() => void>()
  const turnActivity = { getSnapshot: () => turnBusy, subscribe(listener: () => void) {
    activityListeners.add(listener)
    return () => activityListeners.delete(listener)
  } }
  const context = { turnActivity, appendSystemMessage: vi.fn(async (_message: unknown) => {}), dialogStore: store, getAppState: () => appState, setAppState: (update: (state: typeof appState) => typeof appState) => { appState = update(appState) } }
  const binding = { surface: 'terminal', toolContext: () => context }
  let disabled = false
  const reconnect = vi.fn(async (_name: string) => ({client:{type:'connected'}})), toggle = vi.fn(async (name: string) => {disabled = !disabled;const result={name,type:disabled?'disabled':'connected'};appState.mcp.clients=[result];return result}), isDisabled = vi.fn(() => disabled)
  const native = { mcpControls: {Mot: () => reconnect, urs: () => toggle, Z_e: () => isDisabled}, mcp: { Q_n: vi.fn((_input: unknown) => [{name:'research',status:'connected'}]) }, globalConfig: { tp: vi.fn(() => true) }, rename: { Qar: vi.fn(async () => ({ newName: 'Native title', requestedName: 'Requested', isGenerated: false, message: 'Renamed' })), G8s: vi.fn(() => 'Original native reminder') }, questionOptions: { q: () => nativeSessionId, Sye: vi.fn(), x$: vi.fn(), s3: vi.fn(), EN: vi.fn() }, paths: { ce: () => '/workspace', Ar: () => null }, questionText: { VL: (value: string) => value.includes('UNSAFE') }, runtime: { lpe: () => null as {turnId:string;cancelled():boolean} | null, ty: () => true, Cf: () => '/private/original.jsonl', Ae: vi.fn((value: unknown) => value) }, planConsent: { kTe: (mode: string) => ({ applies: [{ type: 'setMode', mode, destination: 'session' }] }), Y_n: () => ({ applies: [] }), hv: () => true }, planAuto: { yp: () => false, Fx: vi.fn() }, planNormalize: { nV: (value: unknown) => value, vSe: (value: unknown) => value }, planTool: { Cxn: () => '' }, planTeams: { is: () => false }, planProactivity: { BG: () => false } }

  let feedback = ''
  const setter = (value: string) => { feedback = value; fileFiber.memoizedState.memoizedState = value }
  const options: any[] = [{ value: 'yes', label: 'Yes', option: { type: 'accept-once' } }, { value: 'no', label: 'No', option: { type: 'reject' } }]
  const fileControl = { options, onInputModeToggle: (value: string) => { Object.assign(options.find(option => option.value === value), { type: 'input', onChange: setter }) }, onChange: (value: string) => { answer(item.id, value === 'yes' ? { behavior: 'allow', updatedInput: item.payload.input } : { behavior: 'deny', ...(feedback ? { feedback } : {}) }); return true } }
  // This fixture isolates wire validation; callback/state behavior also has dedicated native-file tests.
  const fileFiber = { type: function Sat() {}, memoizedProps: { payload: item.payload, wouldTakeAnswer: () => true }, memoizedState: { memoizedState: '', queue: { dispatch: setter }, next: null }, child: { type: function Xe() {}, memoizedProps: fileControl } }
  const fileStdout = {}, fileHashes = new WeakMap([[fileFiber.type, '4d3297fd160d4c1497f0a21f0f98372ea53943f0e951256c3fbd8ac13dd5b406']])
  Object.assign(native, { themeRoots: { ai: () => new Map([[fileStdout, { container: { current: fileFiber } }]]) } })
  const attachmentBytes = Buffer.from('fixture image')
  const start = claudeTerminalUiRuntime.indexOf('const dialogRevisions=')
  const end = claudeTerminalUiRuntime.indexOf('const server=http.createServer')
  const control = vm.runInNewContext(`${claudeTerminalFileRuntime};${claudeTerminalUiRuntime.slice(start, end)};Object.assign(control,{async questionFixture(shownInput){const d=nativeDialog(await initialize(),'permission_ask_user_question');const frame={token:'original-question-frame',client:'question-client',item:d.item,revision:d.revision,sessionId:d.sessionId,shownInput:shownInput??d.payload.input};clients.set(frame.client,{});questionFrames.set(frame.client,frame);return {id:d.item.id,revision:d.revision,session_id:d.sessionId,render_token:frame.token}}})`, {
    nativeFunctionHash: (hash: string) => hash, nativeFunctionName: (name: string) => name, process: { stdout: fileStdout, getuid: () => 1000 }, createHash, composerFunctionHashes: fileHashes, runToolGroupAction: () => undefined, runToolBackgroundAction: () => undefined, nativeBashChoices: () => undefined,
    clients: new Map(), originalContext: binding, initialize: async () => native, AbortController, randomUUID, setTimeout,
    URL, fsConstants, configUrl: 'file:///fixture/native-config.json',
    lstatSync: () => ({ isDirectory: () => true, uid: 1000, mode: 0o700 }),
    openSync: () => 42, closeSync: () => undefined,
    fstatSync: () => ({ isFile: () => true, uid: 1000, mode: 0o600, size: attachmentBytes.length }),
    readFileSync: (source: string | number) => typeof source === 'number' ? attachmentBytes : JSON.stringify({ sessionId }),
  }) as (request: Record<string, unknown>, abort: AbortController) => Promise<any>
  const snapshot = async () => (await control({ subtype: 'apack_file_dialogs' }, new AbortController())).dialogs[0]
  const reply = (dialog: any, overrides = {}) => control({ subtype: 'apack_answer_file_dialog', id: dialog.id, revision: dialog.revision, session_id: dialog.sessionId, decision: 'allow', ...overrides }, new AbortController())
  return { state, item, answer, snapshot, reply, control, native, context, activityListeners, setTurnBusy(busy: boolean) { turnBusy = busy; for (const listener of activityListeners) listener() }, replaceNativeSession() { nativeSessionId = randomUUID() }, replaceSession() { sessionId = randomUUID() } }
}

it('allows only the original native input once, ignoring arbitrary permission updates', async () => {
  const f = fixture(), d = await f.snapshot()
  await f.reply(d, { updatedInput: { file_path: '/tampered' }, permissionUpdates: ['untrusted'] })
  expect(f.answer).toHaveBeenCalledWith('dialog-1', { behavior: 'allow', updatedInput: { file_path: '/original' } })
  await expect(f.reply(d)).rejects.toThrow('changed or expired')
  expect(f.answer).toHaveBeenCalledOnce()
})
it.each(['payload', 'nested input', 'session', 'closed', 'another dialog'])('rejects stale approval after %s changes', async change => {
  const f = fixture(), d = await f.snapshot()
  if (change === 'payload') f.item.payload = { ...f.item.payload }
  if (change === 'nested input') f.item.payload.input.file_path = '/changed'
  if (change === 'session') f.replaceSession()
  if (change === 'closed') f.state.open = []
  if (change === 'another dialog') f.state.open.push({ ...f.item, id: 'dialog-2' })
  await expect(f.reply(d)).rejects.toThrow('changed or expired')
  expect(f.answer).not.toHaveBeenCalled()
})
/**
 * The offer side of one element, one renderer: the answer cases above prove a stale approval is refused,
 * and this proves nothing is offered to be approved while the TUI holds more than one.
 */
it('offers no dialog while a second is open, and offers the survivor once it closes', async () => {
  const f = fixture()
  f.state.open.push({ ...f.item, id: 'dialog-2', payload: { ...f.item.payload, requestId: 'read-2' } })
  expect(await f.snapshot(), 'two open dialogs are the app drawing neither').toBeUndefined()
  f.state.open.pop()
  const survivor = await f.snapshot()
  expect(survivor).toMatchObject({ id: 'dialog-1' })
  await f.reply(survivor)
  expect(f.answer).toHaveBeenCalledOnce()
})

it('passes only native denial feedback and rejects unsupported decisions', async () => {
  const f = fixture(), d = await f.snapshot()
  await expect(f.reply(d, { decision: 'always_allow' })).rejects.toThrow('Invalid')
  await f.reply(d, { decision: 'deny', feedback: 'No thanks' })
  expect(f.answer).toHaveBeenCalledWith('dialog-1', { behavior: 'deny', feedback: 'No thanks' })
})

function bashFixture() {
  const f = fixture(); f.item.kind = 'permission_bash'
  const payload = Object.assign(f.item.payload, { toolName: 'Bash', command: 'printf original', classifierState: 'none', input: { command: 'printf original', description: 'Fixture command' } })
  const snapshot = async () => (await f.control({ subtype: 'apack_bash_dialogs' }, new AbortController())).dialogs[0]
  const reply = (dialog: any, extra = {}) => f.control({ subtype: 'apack_answer_bash_dialog', id: dialog.id, revision: dialog.revision, session_id: dialog.sessionId, decision: 'allow', ...extra }, new AbortController())
  return { ...f, payload, snapshot, reply }
}
it('allows the original Bash input once and ignores attempted command replacement', async () => {
  const f = bashFixture(), dialog = await f.snapshot()
  await f.reply(dialog, { updatedInput: { command: 'tampered' }, permissionUpdates: ['untrusted'] })
  expect(f.answer).toHaveBeenCalledWith('dialog-1', { behavior: 'allow', updatedInput: { command: 'printf original', description: 'Fixture command' } })
  await expect(f.reply(dialog)).rejects.toThrow('changed or expired')
})
it.each(['command', 'classifier', 'session', 'native session'] as const)('refuses a Bash decision after native %s changes', async change => {
  const f = bashFixture(), dialog = await f.snapshot()
  if (change === 'command') f.payload.input.command = 'printf changed'
  if (change === 'classifier') f.payload.classifierState = 'checking'
  if (change === 'session') f.replaceSession()
  if (change === 'native session') f.replaceNativeSession()
  await expect(f.reply(dialog)).rejects.toThrow('changed or expired')
  expect(f.answer).not.toHaveBeenCalled()
})

it.each(['Write', 'Edit'] as const)('retains original %s review/input and refuses a changed proposal', async toolName => {
  const f = fixture()
  const input = toolName === 'Write' ? { file_path: '/original', content: 'after' } : { file_path: '/original', old_string: 'before', new_string: 'after' }
  const content = toolName === 'Write' ? { kind: 'file-write-diff', fileExists: true, oldContent: 'before', content: 'after' } : { kind: 'file-edit-diff', edits: [{ old_string: 'before', new_string: 'after', replace_all: true }] }
  const payload = Object.assign(f.item.payload, { toolName, operationType: 'write', input, content, contentWithheld: false })
  const dialog = await f.snapshot()
  expect(dialog.review).toEqual({ withheld: false, before: 'before', after: 'after', ...(toolName === 'Edit' ? { replaceAll: true } : {}) })
  payload.contentWithheld = true
  await expect(f.reply(dialog)).rejects.toThrow('changed or expired')
  const withheld = await f.snapshot()
  expect(withheld.review).toEqual({ withheld: true })
  await f.reply(withheld, { updatedInput: { file_path: '/tampered', content: 'tampered' } })
  expect(f.answer).toHaveBeenCalledWith('dialog-1', { behavior: 'allow', updatedInput: input })
})
it('preserves the native withheld-content warning without leaking before/after text', async () => {
  const f = fixture()
  Object.assign(f.item.payload, { toolName: 'Write', operationType: 'write', contentWithheld: true, content: { kind: 'no-changes', message: 'Proposed content is too large to show' } })
  expect((await f.snapshot()).review).toEqual({ withheld: true, notice: 'Proposed content is too large to show' })
})

function planFixture() {
  const f = fixture()
  f.item.kind = 'permission_exit_plan_mode_v2'
  Object.assign(f.item.payload, { toolName: 'ExitPlanMode', plan: '# Original plan', planFilePath: '/private/plan.md', input: {} })
  const snapshot = async () => (await f.control({ subtype: 'apack_plan_dialogs' }, new AbortController())).dialogs[0]
  const reply = (dialog: any, extra = {}) => f.control({ subtype: 'apack_answer_plan_dialog', id: dialog.id, revision: dialog.revision, session_id: dialog.sessionId, choice: 'yes-default-keep-context', ...extra }, new AbortController())
  return { ...f, snapshot, reply }
}
it('constructs native plan mode updates and ignores arbitrary host permission updates', async () => {
  const f = planFixture(), dialog = await f.snapshot()
  await f.reply(dialog, { permissionUpdates: [{ mode: 'bypassPermissions' }], updatedInput: { plan: 'tampered' } })
  expect(f.answer).toHaveBeenCalledWith('dialog-1', { behavior: 'allow', updatedInput: {}, permissionUpdates: [{ type: 'setMode', mode: 'default', destination: 'session' }] })
  await expect(f.reply(dialog)).rejects.toThrow('changed or expired')
})
it('expires plan choices when native eligibility changes and withholds unsafe plans', async () => {
  const f = planFixture(), dialog = await f.snapshot()
  f.context.getAppState().toolPermissionContext.isAutoModeAvailable = false
  await expect(f.reply(dialog)).rejects.toThrow('changed or expired')
  Object.assign(f.item.payload, { plan: 'UNSAFE plan' })
  const withheld = await f.snapshot()
  expect(withheld.presentation.plan).toBe(''); expect(withheld.presentation.choices).toEqual([])
  await expect(f.reply(withheld)).rejects.toThrow('unavailable')
  await f.reply(withheld, { choice: 'no', feedback: 'Shorter plan please' })
  expect(f.answer).toHaveBeenCalledWith('dialog-1', { behavior: 'deny', feedback: 'Shorter plan please' })
})
it('keeps an offered Keep context approval current through native pre-plan bookkeeping changes', async () => {
  const f = planFixture()
  const permission = f.context.getAppState().toolPermissionContext
  permission.isAutoModeAvailable = false
  const dialog = await f.snapshot()
  permission.prePlanMode = 'acceptEdits'
  f.native.planAuto.yp = () => true
  expect((await f.snapshot()).revision).toBe(dialog.revision)

  await f.reply(dialog, { choice: 'yes-accept-edits-keep-context', plan: '# Reviewed plan' })
  expect(f.native.planAuto.Fx).toHaveBeenCalledExactlyOnceWith(false)
  expect(f.answer).toHaveBeenCalledExactlyOnceWith('dialog-1', {
    behavior: 'allow',
    updatedInput: { plan: '# Reviewed plan' },
    permissionUpdates: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
  })
})
it('queues native clear-context continuation and resolves with the native denial-shaped result', async () => {
  const f = planFixture(); f.context.getAppState().settings.showClearContextOnPlanAccept = true
  const dialog = await f.snapshot()
  await f.reply(dialog, { choice: 'yes-auto-clear-context', feedback: 'Keep the tests' })
  expect(f.context.getAppState()).toMatchObject({ initialMessage: { clearContext: true, resetTrigger: 'plan_mode_exit', mode: 'auto', message: { content: expect.stringContaining('# Original plan') } } })
  expect(f.answer).toHaveBeenCalledWith('dialog-1', { behavior: 'deny' })
})
it.each([false, true])('revalidates an edited clear-context plan before clearing Auto (policy changed: %s)', async policyChanged => {
  const f = planFixture()
  const state = f.context.getAppState()
  state.settings.showClearContextOnPlanAccept = true
  state.toolPermissionContext.isAutoModeAvailable = false
  f.native.planAuto.yp = () => f.native.planAuto.Fx.mock.calls.length === 0
  let savedPlan = ''
  Object.assign(f.native.runtime, { rat: vi.fn() })
  Object.assign(f.native, { planStore: {
    async ATo(_path: string, plan: string) {
      savedPlan = plan
      if (policyChanged) state.toolPermissionContext.isAutoModeAvailable = true
    },
    async bYe() { return savedPlan },
  } })
  const dialog = await f.snapshot()
  const response = f.reply(dialog, { choice: 'yes-accept-edits', plan: '# Edited plan' })
  if (policyChanged) {
    await expect(response).rejects.toThrow('Native plan changed while saving')
    expect(f.native.planAuto.Fx).not.toHaveBeenCalled()
    expect(f.answer).not.toHaveBeenCalled()
    return
  }
  await response
  expect(savedPlan).toBe('# Edited plan')
  expect(f.native.planAuto.Fx).toHaveBeenCalledWith(false)
  expect(f.context.getAppState()).toMatchObject({
    initialMessage: { clearContext: true, mode: 'acceptEdits', message: { planContent: '# Edited plan' } },
  })
  expect(f.answer).toHaveBeenCalledWith('dialog-1', { behavior: 'deny' })
})
it('leaves the native plan open when approval disconnects during save confirmation', async () => {
  const f = planFixture()
  const state = f.context.getAppState()
  state.settings.showClearContextOnPlanAccept = true
  state.toolPermissionContext.isAutoModeAvailable = false
  f.native.planAuto.yp = () => f.native.planAuto.Fx.mock.calls.length === 0
  const started = deferred<void>()
  const confirmation = deferred<string>()
  const editedPlan = '# Edited release plan'
  Object.assign(f.native.runtime, { rat: vi.fn() })
  Object.assign(f.native, { planStore: {
    ATo: vi.fn(async () => {}),
    bYe: vi.fn(() => {
      started.resolve()
      return confirmation.promise
    }),
  } })
  const dialog = await f.snapshot()
  const request = {
    subtype: 'apack_answer_plan_dialog', id: dialog.id, revision: dialog.revision,
    session_id: dialog.sessionId, choice: 'yes-accept-edits', plan: editedPlan,
  }
  const abort = new AbortController()
  const refusal = expect(f.control(request, abort)).rejects.toThrow('Client disconnected')
  await started.promise
  abort.abort(new Error('Client disconnected'))
  confirmation.resolve(editedPlan)
  await refusal

  expect(f.answer).not.toHaveBeenCalled()
  expect(f.native.planAuto.Fx).not.toHaveBeenCalled()
  expect(f.context.getAppState()).toBe(state)
  expect((await f.snapshot()).revision).toBe(dialog.revision)
  await expect(f.control(request, new AbortController())).resolves.toEqual({ answered: true })
  expect(f.answer).toHaveBeenCalledExactlyOnceWith('dialog-1', { behavior: 'deny' })
})
it('passes an edited, reviewable plan through the native tool input only', async () => {
  const f = planFixture(), dialog = await f.snapshot()
  await expect(f.reply(dialog, { plan: 'UNSAFE replacement' })).rejects.toThrow('cannot be reviewed')
  await f.reply(dialog, { plan: '# Reviewed revision', feedback: 'Proceed carefully' })
  expect(f.answer).toHaveBeenCalledWith('dialog-1', { behavior: 'allow', updatedInput: { plan: '# Reviewed revision' }, permissionUpdates: [{ type: 'setMode', mode: 'default', destination: 'session' }], feedback: 'Proceed carefully' })
})

it('runs original native rename only for the current native and observer session',async()=>{
 const f=fixture(),request={subtype:'apack_rename_session',session_id:'11111111-1111-4111-8111-111111111111',title:'Requested'}
 expect(await f.control(request,new AbortController())).toEqual({title:'Native title',message:'Renamed'})
 expect(f.native.rename.Qar).toHaveBeenCalledWith('Requested',f.context,true)
 expect(f.native.rename.G8s).toHaveBeenCalledWith('Native title','Requested')
 expect(f.native.runtime.Ae).toHaveBeenCalledWith({content:'Original native reminder',isMeta:true})
 expect(f.context.appendSystemMessage).toHaveBeenCalledWith({content:'Original native reminder',isMeta:true})
 f.replaceNativeSession();await expect(f.control(request,new AbortController())).rejects.toThrow('session changed')
 expect(f.native.rename.Qar).toHaveBeenCalledOnce()
});

it.each(['same session', 'replaced session', 'defer gate off'])('uses native busy rename reminder timing with %s', async scenario => {
  const f = fixture()
  f.setTurnBusy(true)
  if (scenario === 'defer gate off') f.native.globalConfig.tp.mockReturnValue(false)
  const response = await f.control({
    subtype: 'apack_rename_session', session_id: '11111111-1111-4111-8111-111111111111', title: 'Requested',
  }, new AbortController())
  expect(response).toEqual({title: 'Native title', message: 'Renamed'})
  expect(f.context.appendSystemMessage).toHaveBeenCalledTimes(scenario === 'defer gate off' ? 1 : 0)
  if (scenario === 'replaced session') f.replaceNativeSession()
  f.setTurnBusy(false)
  await Promise.resolve()
  expect(f.context.appendSystemMessage).toHaveBeenCalledTimes(scenario === 'replaced session' ? 0 : 1)
  expect(f.activityListeners.size).toBe(0)
})

it('does not add a manual rename reminder for an original generated title',async()=>{
 const f=fixture();f.native.rename.Qar.mockResolvedValueOnce({newName:'Generated',requestedName:'Generated',isGenerated:true,message:'Generated title'})
 await f.control({subtype:'apack_rename_session',session_id:'11111111-1111-4111-8111-111111111111',title:''},new AbortController())
 expect(f.native.rename.G8s).not.toHaveBeenCalled();expect(f.context.appendSystemMessage).not.toHaveBeenCalled()
});

it('uses original native MCP formatting with live clients/tools and refuses a foreign session',async()=>{
 const f=fixture(),options={mcpClients:[{name:'research',type:'connected'}],tools:[{name:'mcp__research__echo'}]}
 Object.assign(f.context,{options});Object.assign(f.context.getAppState().mcp,{clients:options.mcpClients,tools:options.tools})
 const request={subtype:'apack_mcp_status',session_id:'11111111-1111-4111-8111-111111111111'}
 expect(await f.control(request,new AbortController())).toEqual({mcpServers:[{name:'research',status:'connected'}]})
 expect(f.native.mcp.Q_n).toHaveBeenCalledWith({connections:options.mcpClients,tools:options.tools})
 f.replaceNativeSession();await expect(f.control(request,new AbortController())).rejects.toThrow('session changed')
 expect(f.native.mcp.Q_n).toHaveBeenCalledOnce()
});

function mcpControlFixture() {
 const f=fixture();f.context.getAppState().mcp.clients=[{name:'research',type:'connected'}]
 const request={subtype:'apack_mcp_control',session_id:'11111111-1111-4111-8111-111111111111',server_name:'research',operation:'reconnect'}
 return {...f,request,run:(extra={})=>f.control({...request,...extra},new AbortController())}
}
it('uses registered original reconnect and idempotent native enable/disable callbacks',async()=>{
 const f=mcpControlFixture(),reconnect=f.native.mcpControls.Mot(),toggle=f.native.mcpControls.urs()
 await f.run();expect(reconnect).toHaveBeenCalledWith('research')
 await f.run({operation:'enable'});expect(toggle).not.toHaveBeenCalled()
 await f.run({operation:'disable'});await f.run({operation:'disable'});expect(toggle).toHaveBeenCalledTimes(1)
 await f.run({operation:'enable'});expect(toggle).toHaveBeenCalledTimes(2)
})
it('rejects unknown servers and changed sessions before native mutation',async()=>{
 const f=mcpControlFixture();await expect(f.run({server_name:'foreign'})).rejects.toThrow('not found')
 f.replaceNativeSession();await expect(f.run()).rejects.toThrow('session changed')
 expect(f.native.mcpControls.Mot()).not.toHaveBeenCalled();expect(f.native.mcpControls.urs()).not.toHaveBeenCalled()
})
it('preserves original policy refusal and releases the in-flight control slot',async()=>{
 const f=mcpControlFixture();f.native.mcpControls.Mot().mockRejectedValueOnce(new Error('blocked by enterprise managed policy'))
 await expect(f.run()).rejects.toThrow('enterprise managed policy');await f.run()
 expect(f.native.mcpControls.Mot()).toHaveBeenCalledTimes(2)
})
it('refuses overlapping mutations and stale results after a session changes',async()=>{
 const f=mcpControlFixture();let resolve!:()=>void
 f.native.mcpControls.Mot().mockImplementationOnce(()=>new Promise<any>(r=>{resolve=()=>r({client:{type:'connected'}})}))
 const pending=f.run();await vi.waitFor(()=>expect(resolve).toBeTypeOf('function'))
 await expect(f.run({operation:'disable'})).rejects.toThrow('in progress')
 f.replaceSession();resolve();await expect(pending).rejects.toThrow('session changed')
 expect(f.native.mcpControls.urs()).not.toHaveBeenCalled()
})

it('reports the live engine connection after mutation rather than the startup tool snapshot',async()=>{
 const f=mcpControlFixture(),startup={mcpClients:[{name:'research',type:'connected'}],tools:[{name:'mcp__research__echo'}]}
 Object.assign(f.context,{options:startup})
 f.native.mcpControls.urs().mockImplementationOnce(async()=>{f.context.getAppState().mcp.clients=[{name:'research',type:'disabled'}];return {name:'research',type:'disabled'}})
 await f.run({operation:'disable'})
 expect(f.native.mcp.Q_n).toHaveBeenLastCalledWith({connections:[{name:'research',type:'disabled'}],tools:[]})
 await f.control({subtype:'apack_mcp_status',session_id:f.request.session_id},new AbortController())
 expect(f.native.mcp.Q_n).toHaveBeenLastCalledWith({connections:[{name:'research',type:'disabled'}],tools:[]})
 expect(startup.mcpClients[0]?.type).toBe('connected')
})

it('awaits original queued MCP publication before reporting a completed mutation',async()=>{
 const f=mcpControlFixture(),result={name:'research',type:'disabled'}
 f.native.mcpControls.urs().mockImplementationOnce(async()=>{setTimeout(()=>{f.context.getAppState().mcp.clients=[result]},16);return result})
 await f.run({operation:'disable'})
 expect(f.native.mcp.Q_n).toHaveBeenLastCalledWith({connections:[result],tools:[]})
})

it('reads only one supported original pending control without creating desktop clients', async () => {
 const f = fixture()
 const result = await f.control({subtype:'apack_pending_control'}, new AbortController())
 expect(result.control.kind).toBe('file')
 expect(result.control.dialog).toMatchObject({id:'dialog-1',toolName:'Read',input:{file_path:'/original'}})
 f.state.open.push({...f.item,id:'second'})
 expect(await f.control({subtype:'apack_pending_control'}, new AbortController())).toEqual({control:null,turn:null,pendingDialogCount:2})
 f.state.open=[f.item];f.item.kind='__proto__'
 expect(await f.control({subtype:'apack_pending_control'}, new AbortController())).toEqual({control:null,turn:null})
 expect(f.answer).not.toHaveBeenCalled()
})
it('refuses a pending snapshot if the native session changes during its projection', async () => {
 const f = fixture(), original=f.native.questionOptions.q()
 vi.spyOn(f.native.questionOptions,'q').mockReturnValueOnce(original).mockReturnValue('replacement')
 await expect(f.control({subtype:'apack_pending_control'},new AbortController())).rejects.toThrow(/changed|expired/)
 expect(f.answer).not.toHaveBeenCalled()
})

it('rejects a question only through its original current drawing, separately from disposal cancellation', async () => {
 const f=fixture();f.item.kind='permission_ask_user_question';Object.assign(f.item.payload,{toolName:'AskUserQuestion',questions:[]})
 const request=await (f.control as typeof f.control & {questionFixture():Promise<Record<string,unknown>>}).questionFixture()
 const deny=(extra={})=>f.control({subtype:'apack_deny_question_dialog',...request,...extra},new AbortController())
 await expect(deny({render_token:undefined})).rejects.toThrow('requires its drawing')
 await expect(deny({render_token:'retired'})).rejects.toThrow('drawing changed or expired')
 await expect(deny({session_id:randomUUID()})).rejects.toThrow('changed or expired')
 expect(f.answer).not.toHaveBeenCalled()
 await expect(deny()).resolves.toEqual({answered:true})
 expect(f.answer).toHaveBeenCalledWith('dialog-1',{behavior:'deny'})
 await expect(deny()).rejects.toThrow('changed or expired')
 expect(f.answer).toHaveBeenCalledOnce()
})

it('uses original question titles and displayed answer keys in clarification feedback, once', async () => {
  const f = fixture()
  f.item.kind = 'permission_ask_user_question'
  const questions = [{ question: 'First?', options: [{ preview: 'Example' }] }, { question: 'Second?', options: [{ preview: ' ' }] }]
  const shownInput = { questions: questions.map(row => ({ ...row, question: 'Release review: ' + row.question })) }
  Object.assign(f.item.payload, { toolName: 'AskUserQuestion', questions, input: { questions } })
  const admitCardAnswer = vi.fn((_card: unknown, answer: unknown) => ({ kind: 'admitted', input: answer }))
  const Xi = vi.fn((text: string) => ({ text }))
  Object.assign(f.native.questionText, { Xi, zL: (value: string) => !!value.trim() })
  Object.assign(f.native, { questionTool: { admitCardAnswer } })
  const request = await (f.control as typeof f.control & { questionFixture(drawing: typeof shownInput): Promise<Record<string, unknown>> }).questionFixture(shownInput)
  const answer = {
    answers: { 'Release review: First?': 'Alpha' },
    annotations: { 'Release review: First?': { notes: ' Context for Alpha ' }, 'Release review: Second?': { notes: 'Ineligible note' } },
  }
  const clarify = (extra = {}) => f.control({ subtype: 'apack_answer_question_dialog', ...request, decision: 'clarify', answer, ...extra }, new AbortController())
  await expect(clarify({ render_token: undefined })).rejects.toThrow('requires its drawing')
  await expect(clarify({ render_token: 'retired' })).rejects.toThrow('drawing changed or expired')
  await expect(clarify({ answer: { ...answer, response: 'Discarded draft' } })).rejects.toThrow('eligible notes')
  expect(f.answer).not.toHaveBeenCalled()
  await expect(clarify()).resolves.toEqual({ answered: true })
  expect(admitCardAnswer).toHaveBeenLastCalledWith(shownInput, answer)
  expect(Xi.mock.calls).toEqual([['First?'], ['Second?']])
  expect(f.answer).toHaveBeenCalledWith('dialog-1', {
    behavior: 'deny',
    feedback: [
      'The user wants to clarify these questions.',
      '    This means they may have additional information, context or questions for you.',
      '    Take their response into account and then reformulate the questions if appropriate.',
      '    Start by asking them what they would like to clarify.',
      '',
      '    Questions asked:',
      '- "First?"',
      '  Answer: Alpha',
      '  User notes: Context for Alpha',
      '- "Second?"',
      '  (No answer provided)',
    ].join('\n'),
  })
  await expect(clarify()).rejects.toThrow('changed or expired')
  expect(f.answer).toHaveBeenCalledOnce()
})

it.each(['disconnected request', 'replacement question'] as const)('discards a converted image after a %s', async reason => {
  const f = fixture()
  const questions = [{ question: 'Which release?' }]
  f.item.kind = 'permission_ask_user_question'
  Object.assign(f.item.payload, { toolName: 'AskUserQuestion', questions, input: { questions } })
  const draw = (f.control as typeof f.control & {questionFixture(): Promise<Record<string, unknown>>}).questionFixture
  const conversion = deferred<{block: {type: string}}>()
  const started = deferred<void>()
  const limit = {maxWidth: 100}
  const convert = vi.fn(() => { started.resolve(); return conversion.promise })
  Object.assign(f.native, {
    questionTool: { shownCardInput: (input: unknown) => input, admitCardAnswer: (_input: unknown, answer: unknown) => ({ kind: 'admitted', input: answer }) },
    questionImageModel: { CM: () => 'model' },
    questionImage: { jS: convert },
  })
  Object.assign(f.native.runtime, { ql: () => limit })
  const answer = { answers: { 'Which release?': 'Stable' } }
  const original = await draw()
  const abort = new AbortController()
  const pending = f.control({
    subtype: 'apack_answer_question_dialog', ...original, answer,
    question_media: {id: randomUUID(), types: ['image/png']},
  }, abort)
  const refusal = expect(pending).rejects.toThrow(reason === 'disconnected request' ? 'Client disconnected' : 'Native question changed while preparing attachments')
  await started.promise
  expect(convert).toHaveBeenCalledWith({ data: Buffer.from('fixture image'), mediaType: 'image/png', limits: limit })
  if (reason === 'disconnected request') abort.abort(new Error('Client disconnected'))
  else f.state.open = [{ ...f.item, id: 'fresh-question' }]
  conversion.resolve({block: {type: 'image'}})
  await refusal
  expect(f.answer).not.toHaveBeenCalled()
  const fresh = await draw()
  const retry = { answers: { 'Which release?': 'Next' } }
  await expect(f.control({subtype: 'apack_answer_question_dialog', ...fresh, answer: retry}, new AbortController())).resolves.toEqual({answered: true})
  expect(f.answer).toHaveBeenCalledExactlyOnceWith(reason === 'disconnected request' ? 'dialog-1' : 'fresh-question', {
    behavior: 'allow', updatedInput: { questions, ...retry },
  })
})

it('publishes original turn identity alongside an empty pending-control list', async () => {
 const f=fixture();f.state.open=[];f.native.runtime.lpe=()=>({turnId:'original-turn',cancelled:()=>false})
 expect(await f.control({subtype:'apack_pending_control'},new AbortController())).toEqual({control:null,turn:{id:'original-turn',cancelled:false}})
 expect(f.answer).not.toHaveBeenCalled()
})
it('refuses a control snapshot if its original turn changes during projection',async()=>{
 const f=fixture(),one={turnId:'one',cancelled:()=>false},two={turnId:'two',cancelled:()=>false}
 vi.spyOn(f.native.runtime,'lpe').mockReturnValueOnce(one).mockReturnValue(two)
 await expect(f.control({subtype:'apack_pending_control'},new AbortController())).rejects.toThrow('Native turn changed')
 expect(f.answer).not.toHaveBeenCalled()
})
