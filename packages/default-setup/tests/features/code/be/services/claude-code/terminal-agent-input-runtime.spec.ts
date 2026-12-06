import { AsyncLocalStorage } from 'node:async_hooks'
import { claudeTerminalFileCompletionRuntime } from '#features/code/be/services/claude-code/terminal-file-completion-runtime.ts'
import { claudeTerminalParentCommandRuntime } from '#features/code/be/services/claude-code/terminal-parent-command-runtime.ts'
import { randomUUID } from 'node:crypto'
import { claudeTerminalAgentInputRuntime } from '#features/code/be/services/claude-code/terminal-agent-input-runtime.ts'
import { CLAUDE_UI_TEXT_MAX_LENGTH } from '#features/code/be/services/claude-code/ui-text-limits.ts'

type PickerFiber = { tag?: number; type?: unknown; memoizedProps?: unknown; children?: PickerFiber[] }
function visitPickerFibers(root?: PickerFiber): PickerFiber[] {
  return root ? [root, ...(root.children ?? []).flatMap(visitPickerFibers)] : []
}

function fixture(main = false, background = false) {
  let draft = '', sequence = 1, sessionId = 'session', panelShown = false, finish!: () => void
  const messageId = randomUUID(), rows: unknown[] = [], parentRows: unknown[] = [], notices: { current?: unknown } = {}
  const picker = () => {}
  const selector = () => {}
  const rewindNotice = () => {}
  const choices = () => {}
  const filePreview = () => {}
  const hashes = new Map<unknown, string>([
    [picker, 'f4db7ccab9408cf65ebfc6dd5b49ce4af93a784a7073fd690da9b79d7b74de34'],
    [rewindNotice, '3afc606b945d902d4132bf278be6489d1a5533fcf64f4fabafe9c35dd0dca5db'],
    [choices, 'e4dae558e89660907f9bba0c9481fcbc49b0b2efb6c32e5695b4799212e419a5'],
    [filePreview, '11c4d20ee35e0d15576f6215bb91d34acb16054c09bde8dbe64a0113d6253a2a'],
    [selector, '91b2e74f1152fe4a8ef0c3a7b147558d145f97c28dde57d8af69b48eccbeb6e4'],
  ])
  let pickerRoot: PickerFiber | undefined, parentRowsReadable = true
  const cancel = vi.fn(() => finish()), confirm = vi.fn(() => finish())
  const show = vi.fn((_element: unknown, _options: unknown) => { panelShown = true; return { nodeId: 'native-node', closed: new Promise<void>(resolve => { finish = () => { panelShown = false; resolve() } }) } })
  const localJsx = { show }
  const dismissPanel = vi.fn((_id: string) => finish()), stdin = { unshift: vi.fn(), emit: vi.fn() }
  const task = { id: 'registry', type: 'local_agent', status: 'completed' }
  const context = { dialogStore: { dismiss: dismissPanel, getState: () => ({ open: panelShown ? [{ id: 'native-dialog', kind: 'local_jsx', payload: { nodeId: 'native-node' } }] : [] }) }, localJsx, getAppState: () => ({ notifications: notices }), taskRegistry: { all: () => ({ registry: task }), getTranscript: () => ({ messages: rows }) } }
  const composer = {
    read: vi.fn(async () => ({ text: draft })),
    write: vi.fn(async (text: string, _mode: 'replace'): Promise<{ isFilled: boolean; refusal?: string }> => {
      draft = text
      return { isFilled: true }
    }),
    attribute: vi.fn((_origin: { kind: string }, write: () => Promise<{ isFilled: boolean; refusal?: string }>) => write()),
  }
  const module = { call: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ type: 'text', value: '' })) }, commands = new Map<string, { name: string; type: string; load(): Promise<typeof module> }>()
  const command = (name: string) => { if (!commands.has(name)) commands.set(name, { type: ['context', 'ultraplan'].includes(name) ? 'local-jsx' : 'local', name, load: async () => module }); return commands.get(name)! }
  const binding = { messages: () => parentRowsReadable ? parentRows : undefined, commands: () => [...commands.values()], composer, toolContext: () => context, savedAgentMessages: async () => [] }
  const parseCommand = (text: string) => {
    if (!text.startsWith('/')) return null
    const [name, ...args] = text.slice(1).split(' ')
    return { commandName: name, args: args.join(' ') }
  }
  const rewindCommand = vi.fn((_content: unknown): {message:string; args:string; isSkillFormat:boolean} | null => null)
  const showRewindCommand = vi.fn((_command: unknown) => false)
  const native = { jsx: { e: (type: unknown, props: unknown) => ({ type, props }) }, commandTags: { Ms: () => null }, questionOptions: { q: () => sessionId }, commandInput: { IS: parseCommand }, engine: { Rs: command, Cie: (command: { name: string }, args = '') => ({ command: command.name, args }) }, commandOutput: { s4t: (text: string) => ({ message: { content: [{ type: 'text', text }] } }) }, gate: { _Jo: async () => {} }, themeRoots: { ai: () => ({ get: () => ({container: {current: pickerRoot}}) }) }, runtime: { AFn: rewindCommand, ddt: showRewindCommand, flt: () => ({ id: 'agent' }), GYt: (text: string) => ({ input: text, removed: { removedTotal: 0 } }) } }
  const enter = vi.fn(async () => {
    if (draft === '/compact' || draft === '/clear' || draft === '/rewind') localJsx.show({ props: { title: 'Original parent confirmation', confirmLabel: 'Original confirm', onConfirm: confirm, onCancel: cancel } }, { commandName: draft.slice(1) })
    else if (draft === '/usage') localJsx.show({ type: () => {}, props: {} }, { commandName: 'usage' })
    else if (draft === '/model haiku') notices.current = { key: 'agent-view-command-notice', segments: [{ text: 'Original block notice' }] }
    else if (draft.startsWith('/ultraplan ')) {
      const args = draft.slice('/ultraplan '.length)
      const implementation = await command('ultraplan').load()
      await implementation.call((_text: unknown, options: { nextInput?: string }) => { draft = options.nextInput ?? '' }, {}, args)
    }
    else if (draft === '/context') { parentRows.push({ uuid: messageId, type: 'system', subtype: 'local_command', content: 'Native Context usage', commandRun: { command: 'context', args: '' } }); draft = '' }
    else if (draft === '/cost') { parentRows.push({ uuid: messageId, type: 'system', subtype: 'local_command', content: 'Original cost output', commandRun: { command: 'cost', args: '' } }); draft = '' }
    else { rows.push({ uuid: messageId, type: 'user', origin: { kind: 'human' }, message: { content: draft } }); draft = '' }
    return { entered: true }
  })
  const make = new Function('AsyncLocalStorage', 'randomUUID', 'clients', 'clientViewCurrent', 'nativeViewFacts', 'originalContext', 'config', 'ownerPost', 'process', 'nativeUiTextMaxLength', 'nativeModelFunctionHash', 'nativeModelFibers', claudeTerminalFileCompletionRuntime + claudeTerminalAgentInputRuntime + claudeTerminalParentCommandRuntime + '\nif(config.jobSessionId)submitNativeBackgroundAgentDraft=()=>ownerPost();return { dispatch:dispatchNativeAgentInput, answer:answerNativeAgentCommand, retire:retireNativeAgentCommands, panel:nativeAgentPanel, parentOperation:nativeParentCommand };')
  const controller = make(AsyncLocalStorage, randomUUID, new Set(['client']), () => true, () => ({ sessionId, sequence, view: main ? { kind: 'main' } : { kind: 'agent', taskId: 'agent' } }), binding, background ? {jobSessionId: 'job'} : {}, enter, { stdin }, CLAUDE_UI_TEXT_MAX_LENGTH, (type: unknown) => hashes.get(type), visitPickerFibers) as {
    dispatch(n: unknown, request: { client_id: string; text: string }, abort: AbortController): Promise<{ kind: string; id: string; messageId: string; message: string }>
    parentOperation(n: unknown, request: { client_id: string; operation: string; text?: string; command_id?: string }): Promise<{ kind: string; id: string; result?: Record<string, unknown> }>
    answer(n: unknown, request: { client_id: string; command_id: string; decision: string } | { client_id: string; command_id: string; operation: 'read'; source_session_id?: string }): Promise<unknown>
    panel(n: unknown, request: { client_id: string; panel_id: string; operation: string; text?: string; source_session_id?: string; action?: {kind:string;revision:string;id?:string;choice?:'conversation'|'code'|'both';direction?:'from'|'up_to';context?:string} }): Promise<{open:boolean;rewind?:{revision:string}}>
    retire(n: unknown, client: string): Promise<void>
  }
  return { controller, native, rewindCommand, showRewindCommand, picker, selector, choices, rewindNotice, filePreview, setParentRowsReadable: (value: boolean) => { parentRowsReadable = value }, setPickerRoot: (root: PickerFiber) => { pickerRoot = root }, module, command, task, closePanel: () => finish(), changeSession: (id: string) => { sessionId = id; sequence++ }, composer, enter, cancel, confirm, dismissPanel, localJsx, show, notices, stdin, messageId, rows, parentRows, draft: () => draft, setDraft: (value: string) => { draft = value }, move: () => { sequence++ } }
}
it('correlates the original human UUID and leaves native blocking policy in the dispatcher', async () => {
  const f = fixture()
  expect(await f.controller.dispatch(f.native, { client_id: 'client', text: 'Human input' }, new AbortController())).toMatchObject({ kind: 'input', messageId: f.messageId })
  expect(await f.controller.dispatch(f.native, { client_id: 'client', text: '/model haiku' }, new AbortController())).toMatchObject({ kind: 'blocked', message: 'Original block notice' })
  expect(f.draft()).toBe('')
  expect(f.composer.write.mock.calls).toEqual([['Human input', 'replace'], ['/model haiku', 'replace'], ['', 'replace']])
  expect(f.composer.attribute.mock.calls).toEqual(Array.from({ length: 3 }, () => [{ kind: 'composer' }, expect.any(Function)]))
})
it('submits to a running selected teammate through the native composer and refuses a stopped one', async () => {
  const f = fixture()
  Object.assign(f.task, { type: 'in_process_teammate', status: 'running' })
  const input = { client_id: 'client', text: 'Review the final heading' }
  await expect(f.controller.dispatch(f.native, input, new AbortController())).resolves.toMatchObject({ kind: 'input', messageId: f.messageId })
  expect(f.enter).toHaveBeenCalledOnce()
  expect(f.rows).toEqual([expect.objectContaining({ origin: { kind: 'human' }, message: { content: input.text } })])
  f.task.status = 'killed'
  await expect(f.controller.dispatch(f.native, input, new AbortController())).rejects.toThrow('cannot accept input')
  expect(f.enter).toHaveBeenCalledOnce()
})

it('rejects a selected pane-backed teammate before writing or submitting a parent draft', async () => {
  const f = fixture()
  Object.assign(f.task, { type: 'in_process_teammate', status: 'running', paneTeardown: vi.fn() })
  await expect(f.controller.dispatch(f.native, { client_id: 'client', text: 'Keep this draft' }, new AbortController()))
    .rejects.toThrow('cannot accept input')
  expect(f.composer.write).not.toHaveBeenCalled()
  expect(f.enter).not.toHaveBeenCalled()
})

it('keeps confirmation alive after the initial HTTP request completes and refuses replay/foreign clients', async () => {
  const f = fixture(), abort = new AbortController()
  const result = await f.controller.dispatch(f.native, { client_id: 'client', text: '/compact' }, abort)
  expect(result.kind).toBe('confirmation'); abort.abort()
  await expect(f.controller.answer(f.native, { client_id: 'foreign', command_id: result.id, decision: 'cancel' })).rejects.toThrow('expired')
  expect(await f.controller.answer(f.native, { client_id: 'client', command_id: result.id, decision: 'cancel' })).toEqual({ answered: true })
  expect(f.cancel).toHaveBeenCalledOnce(); expect(f.confirm).not.toHaveBeenCalled(); expect(f.draft()).toBe('')
  await expect(f.controller.answer(f.native, { client_id: 'client', command_id: result.id, decision: 'cancel' })).rejects.toThrow('expired')
})
it('claims the original confirmation once even when Confirm waits on the desktop gate', async () => {
  const f = fixture()
  const result = await f.controller.dispatch(f.native, { client_id: 'client', text: '/compact' }, new AbortController())
  const gate = Promise.withResolvers<void>()
  f.native.gate._Jo = () => gate.promise
  const request = { client_id: 'client', command_id: result.id, decision: 'confirm' }
  const outcomes = Promise.allSettled([f.controller.answer(f.native, request), f.controller.answer(f.native, request)])

  gate.resolve()
  const [first, duplicate] = await outcomes
  expect(first).toEqual({ status: 'fulfilled', value: { answered: true } })
  expect(duplicate).toMatchObject({ status: 'rejected', reason: { message: 'Native command confirmation expired' } })
  expect(f.confirm).toHaveBeenCalledOnce()
})

it('rejects a pending Confirm if Cancel closes the original dialog first', async () => {
  const f = fixture()
  const result = await f.controller.dispatch(f.native, { client_id: 'client', text: '/compact' }, new AbortController())
  const gate = Promise.withResolvers<void>()
  f.native.gate._Jo = () => gate.promise
  const identity = { client_id: 'client', command_id: result.id }
  const pending = expect(f.controller.answer(f.native, { ...identity, decision: 'confirm' })).rejects.toThrow('confirmation expired')

  await expect(f.controller.answer(f.native, { ...identity, decision: 'cancel' })).resolves.toEqual({ answered: true })
  gate.resolve()
  await pending
  expect(f.cancel).toHaveBeenCalledOnce()
  expect(f.confirm).not.toHaveBeenCalled()
})

it('holds an inline background Compact decision until its exact manual boundary is visible', async () => {
  const f = fixture(false, true)
  const boundaryId = randomUUID()
  const boundary = { type: 'system', subtype: 'compact_boundary', uuid: boundaryId, compactMetadata: { trigger: 'manual' } } as const
  const original = Promise.withResolvers<unknown>()
  const returned = Promise.withResolvers<void>()
  f.module.call.mockImplementationOnce(() => original.promise)
  f.confirm.mockImplementationOnce(() => {
    f.closePanel()
    void f.command('compact').load().then(async module => {
      await module.call('', { commandMessageUuid: f.messageId })
      returned.resolve()
    })
  })
  const request = { client_id: 'client', text: '/compact' }
  const dialog = await f.controller.dispatch(f.native, request, new AbortController())
  expect(dialog.kind).toBe('confirmation')
  const ticket = { client_id: 'client', command_id: dialog.id }
  const read = () => f.controller.answer(f.native, { ...ticket, operation: 'read' })

  await expect(f.controller.answer(f.native, { ...ticket, decision: 'confirm' })).resolves.toEqual({ pending: true })
  await expect(f.controller.answer(f.native, { ...ticket, decision: 'confirm' })).rejects.toThrow('confirmation expired')
  await expect(f.controller.answer(f.native, { ...ticket, client_id: 'other-window', operation: 'read' })).rejects.toThrow('confirmation expired')
  await expect(read()).resolves.toEqual({ pending: true })
  f.parentRows.push({ ...boundary, uuid: randomUUID() })
  f.rows.push(boundary)
  original.resolve({ type: 'compact', compactionResult: { boundaryMarker: boundary } })
  await returned.promise
  await expect(read()).resolves.toEqual({ pending: true })

  f.parentRows.push(boundary)
  await vi.waitFor(async () => { await expect(read()).resolves.toEqual({ answered: true, boundaryId }) })
  f.move()
  await expect(read()).rejects.toThrow('selection changed')
})

it('keeps a native Clear receipt during attachment retirement without reviving the old confirmation', async () => {
  const f = fixture(false, true)
  const newSession = randomUUID()
  const conversationId = randomUUID()
  const release = Promise.withResolvers<void>()
  const forwarded = vi.fn()
  f.module.call.mockImplementationOnce(async (_text, context) => {
    f.changeSession(newSession)
    const query = context as { onQueryEvent(event: unknown): void }
    query.onQueryEvent({type: 'conversation_reset', newConversationId: conversationId})
    await release.promise
    return {type: 'text', value: ''}
  })
  f.confirm.mockImplementationOnce(() => {
    f.closePanel()
    void f.command('clear').load().then(module => module.call('', {commandMessageUuid: f.messageId, onQueryEvent: forwarded}))
  })
  const dialog = await f.controller.dispatch(f.native, {client_id: 'client', text: '/clear'}, new AbortController())
  expect(dialog.kind).toBe('confirmation')
  const ticket = {client_id: 'client', command_id: dialog.id}
  const receipt = {...ticket, operation: 'read' as const, source_session_id: 'session'}

  await expect(f.controller.answer(f.native, {...ticket, decision: 'confirm'})).resolves.toEqual({pending: true})
  await vi.waitFor(() => expect(forwarded).toHaveBeenCalledExactlyOnceWith({type: 'conversation_reset', newConversationId: conversationId}))
  await f.controller.retire(f.native, 'client')
  await expect(f.controller.answer(f.native, {...ticket, decision: 'cancel'})).rejects.toThrow('confirmation expired')
  await expect(f.controller.answer(f.native, {...receipt, client_id: 'other-window'})).rejects.toThrow('confirmation expired')
  await expect(f.controller.answer(f.native, {...receipt, source_session_id: newSession})).rejects.toThrow('reset confirmation expired')
  await expect(f.controller.answer(f.native, receipt)).resolves.toEqual({pending: true})

  release.resolve()
  await vi.waitFor(async () => {
    await expect(f.controller.answer(f.native, receipt)).resolves.toEqual({answered: true, sessionId: newSession, conversationId, viewRevision: 2})
  })
  expect(f.confirm).toHaveBeenCalledOnce()
  expect(f.cancel).not.toHaveBeenCalled()
  f.move()
  await expect(f.controller.answer(f.native, receipt)).rejects.toThrow('selection changed')
})

it('refuses to report a Clear that returned without changing the native conversation', async () => {
  const f = fixture(false, true)
  f.confirm.mockImplementationOnce(() => {
    f.closePanel()
    void f.command('clear').load().then(module => module.call('', {commandMessageUuid: f.messageId}))
  })
  const dialog = await f.controller.dispatch(f.native, {client_id: 'client', text: '/clear'}, new AbortController())
  const ticket = {client_id: 'client', command_id: dialog.id}
  await expect(f.controller.answer(f.native, {...ticket, decision: 'confirm'})).resolves.toEqual({pending: true})
  await vi.waitFor(async () => {
    await expect(f.controller.answer(f.native, {...ticket, operation: 'read', source_session_id: 'session'}))
      .rejects.toThrow('Claude did not clear the conversation. Your draft was kept.')
  })
  expect(f.confirm).toHaveBeenCalledOnce()
})

async function openRewindPicker(f: ReturnType<typeof fixture>, sessionController?: object) {
  const mountPicker = Promise.withResolvers<void>()
  const onClose = () => f.closePanel()
  const pickerProps = {onClose,sessionController}
  f.confirm.mockImplementationOnce(() => {
    f.closePanel()
    void mountPicker.promise.then(() => f.localJsx.show({type:f.picker, props:pickerProps}, {commandName:'rewind'}))
  })
  const gate = await f.controller.dispatch(f.native, {client_id:'client', text:'/rewind'}, new AbortController())
  expect(gate.kind).toBe('confirmation')
  const ticket = {client_id:'client', command_id:gate.id}
  const result = () => f.controller.answer(f.native, {...ticket, operation:'read'})
  await expect(f.controller.answer(f.native, {...ticket, decision:'confirm'})).resolves.toEqual({pending:true})
  await expect(result()).resolves.toEqual({pending:true})
  f.localJsx.show({type:() => {},props:{onClose}}, {commandName:'rewind'})
  await expect(result()).resolves.toEqual({pending:true})
  f.closePanel()
  mountPicker.resolve()
  let panelId = ''
  await vi.waitFor(async () => {
    const value = await result() as {panel?: {id:string; commandName:string}}
    expect(value.panel?.commandName).toBe('rewind')
    panelId = value.panel!.id
  })
  const mounted = f.show.mock.lastCall![0] as {props:{
    onClose:()=>void
    sessionController?:{
      handleSummarize:(message:object,context:string|undefined,direction:string)=>Promise<void>
      handleRestoreMessage:(message:object,source:string)=>Promise<void>
      resume:(id:string,record:object,reason:string)=>Promise<void>
    }
  }}
  return { request: {client_id:'client', panel_id:panelId, operation:'rewind-read'}, pickerProps:mounted.props }
}

it('waits for a legacy direct Rewind to settle and for its active history to update', async () => {
  const f = fixture(false, true)
  const releaseRestore = Promise.withResolvers<void>(), closed = Promise.withResolvers<void>()
  const target = {uuid:randomUUID(), type:'user', message:{content:'Legacy rewind input'}}
  const restore = vi.fn(async (_message:object, _source:string) => releaseRestore.promise)
  const {request,pickerProps} = await openRewindPicker(f,{handleRestoreMessage:restore})
  f.parentRows.push(target)
  const onSelect = vi.fn((index:number) => {
    expect(index).toBe(0)
    // The pinned list forwards the action without returning the restore promise.
    void pickerProps.sessionController!.handleRestoreMessage(target,'message_selector').then(() => {
      pickerProps.onClose()
      closed.resolve()
    })
  })
  const current = {uuid:randomUUID()}
  const row = (message:{uuid:string},isCurrent=false) => ({key:message.uuid,props:{children:{props:{message,isCurrent}}}})
  f.setPickerRoot({type:f.picker,memoizedProps:pickerProps,children:[
    {type:f.selector,children:[{memoizedProps:{title:'Rewind',onCancel:pickerProps.onClose},children:[
      {memoizedProps:{onSelect,children:[row(target),row(current,true)]}},
    ]}]},
  ]})
  const history = await f.controller.panel(f.native,request)
  const action={kind:'row',revision:history.rewind!.revision,id:target.uuid}
  const result=f.controller.panel(f.native,{...request, operation:'rewind-action',action})
  await vi.waitFor(() => expect(restore).toHaveBeenCalledExactlyOnceWith(target,'message_selector'))
  await expect(f.controller.panel(f.native,request)).resolves.toMatchObject({open:true,rewind:{disabled:true}})
  await expect(f.controller.panel(f.native,{...request, operation:'rewind-action',action})).rejects.toThrow('still restoring')
  f.setParentRowsReadable(false)
  releaseRestore.resolve()
  await closed.promise
  await expect(f.controller.panel(f.native,request)).resolves.toMatchObject({open:true,rewind:{disabled:true}})
  f.parentRows.length=0
  f.setParentRowsReadable(true)
  await expect(result).resolves.toEqual({open:false,restored:true})
  await expect(f.controller.panel(f.native,request)).resolves.toEqual({open:false,restored:true})
})

it('reports a previous-session Rewind timeout and refuses a late native resume', async () => {
  const f = fixture(false, true)
  const parentSessionId = randomUUID()
  const attempt = Promise.withResolvers<void>()
  const result = Promise.withResolvers<unknown>()
  const resume = vi.fn(async () => {})
  const { request, pickerProps } = await openRewindPicker(f, {resume})
  const previous = {uuid: randomUUID()}, current = {uuid: randomUUID()}
  const onSelect = vi.fn(() => {
    pickerProps.onClose()
    void attempt.promise.then(() => pickerProps.sessionController!.resume(parentSessionId, {}, 'rewind_pre_clear'))
      .then(result.resolve, result.reject)
  })
  f.setPickerRoot({type:f.picker, memoizedProps:pickerProps, children:[
    {type:f.selector, children:[{memoizedProps:{title:'Rewind', onCancel:pickerProps.onClose}, children:[
      {memoizedProps:{onSelect, children:[
        {key:previous.uuid, props:{children:{props:{message:previous, isPreClear:true, parentSessionId}}}},
        {key:current.uuid, props:{children:{props:{message:current, isCurrent:true}}}},
      ]}},
    ]}]},
  ]})
  const read = {...request, operation:'rewind-resume-result', source_session_id:'session'}
  const clock = vi.spyOn(Date, 'now')
  const now = Date.now()
  clock.mockReturnValue(now)
  try {
    const history = await f.controller.panel(f.native, request)
    await expect(f.controller.panel(f.native, {...request, operation:'rewind-action', action:{
      kind:'row', revision:history.rewind!.revision, id:previous.uuid,
    }})).resolves.toEqual({open:true})
    await expect(f.controller.panel(f.native, read)).resolves.toEqual({open:true})
    clock.mockReturnValue(now+30001)
    const notice = 'Claude did not confirm the previous session in time. Your draft was kept.'
    await expect(f.controller.panel(f.native, read)).resolves.toEqual({open:false, problem:notice})
    await expect(f.controller.panel(f.native, {...read, source_session_id:'other'})).rejects.toThrow('receipt expired')
    const refused = expect(result.promise).rejects.toThrow(notice)
    attempt.resolve()
    await refused
    expect(resume).not.toHaveBeenCalled()
  } finally { clock.mockRestore() }
})

it('uses Claude’s command labels in Rewind history and restore previews', async () => {
  const f = fixture(false, true)
  const { request, pickerProps } = await openRewindPicker(f)
  const envelope = '<command-name>/clear</command-name><command-message>clear</command-message><command-args>test</command-args>'
  const literal = 'An example of <command-name>/clear</command-name>, kept as text.'
  const command = { message:'clear', args:'test', isSkillFormat:false }
  f.rewindCommand.mockImplementation(content => content === envelope ? command : null)
  f.showRewindCommand.mockImplementation(candidate => candidate === command)
  const row = (content:string) => ({uuid:randomUUID(),message:{content}})
  const invocation = row(envelope), plain = row(literal), current = row('')
  const child = (message:ReturnType<typeof row>,isCurrent=false) => ({key:message.uuid,props:{children:{props:{message,isCurrent}}}})
  const mount = (...children: PickerFiber[]) => f.setPickerRoot({type:f.picker,memoizedProps:pickerProps,children:[
    {type:f.selector,children:[{memoizedProps:{title:'Rewind',onCancel:pickerProps.onClose},children}]},
  ]})
  mount({memoizedProps:{onSelect:vi.fn(),children:[child(invocation),child(plain),child(current,true)]}})
  await expect(f.controller.panel(f.native,request)).resolves.toMatchObject({rewind:{rows:[
    {id:invocation.uuid,text:'/clear test'},
    {id:plain.uuid,text:literal},
    {id:current.uuid,text:'(current)'},
  ]}})
  mount({memoizedProps:{userMessage:invocation,isCurrent:false}},
    {type:f.choices,memoizedProps:{onChange:vi.fn(),options:[{value:'conversation',label:'Restore conversation'}]}})
  await expect(f.controller.panel(f.native,request)).resolves.toMatchObject({rewind:{selectedId:invocation.uuid,text:'/clear test'}})
})

it('withdraws Rewind actions while Claude hides a registered picker and issues a new revision on reveal', async () => {
  const f = fixture(false, true)
  const {request,pickerProps} = await openRewindPicker(f)
  const id = randomUUID(), onSelect = vi.fn()
  const root: PickerFiber = {type:f.picker,memoizedProps:pickerProps,children:[
    {type:f.selector,children:[{memoizedProps:{title:'Rewind',onCancel:pickerProps.onClose},children:[
      {memoizedProps:{onSelect,children:[{key:id,props:{children:{props:{message:{uuid:id},isCurrent:true}}}}]}},
    ]}]},
  ]}
  f.setPickerRoot(root)
  const first = await f.controller.panel(f.native,request)
  expect(first.rewind?.revision).toBeTruthy()
  const oldAction = {kind:'row',id,revision:first.rewind!.revision}
  f.setPickerRoot({})
  await expect(f.controller.panel(f.native,request)).resolves.toEqual({open:true})
  await expect(f.controller.panel(f.native,{...request,operation:'rewind-action',action:oldAction}))
    .rejects.toThrow('Rewind picker is not visible')
  f.setPickerRoot(root)
  const fresh = await f.controller.panel(f.native,request)
  expect(fresh.rewind?.revision).toBeTruthy()
  expect(fresh.rewind?.revision).not.toBe(oldAction.revision)
  await expect(f.controller.panel(f.native,{...request,operation:'rewind-action',action:oldAction}))
    .rejects.toThrow('Rewind controls changed')
  expect(onSelect).not.toHaveBeenCalled()
})

it.each(['restore', 'unconfirmed', 'unmounted'] as const)('keeps the native Rewind panel bound through %s', async (scenario) => {
  const f = fixture(false, true)
  const { request, pickerProps } = await openRewindPicker(f)
  if (scenario === 'unmounted') {
    await expect(f.controller.panel(f.native,request)).resolves.toEqual({open:true})
    await expect(f.controller.panel(f.native,{...request,operation:'close',client_id:'other-window'})).rejects.toThrow('panel expired')
    await expect(f.controller.panel(f.native,{...request,operation:'close'})).resolves.toEqual({open:false})
    expect(f.dismissPanel).toHaveBeenCalledExactlyOnceWith('native-dialog')
    return
  }
  const selectedId = randomUUID()
  const message = {uuid:selectedId, type:'user', message:{content:'Restore this prior draft'}, timestamp:'2026-01-01T00:00:00Z'}
  const currentId = randomUUID()
  const listItem = (props: object, id: string) => ({key:id, props:{children:{props}}})
  const mount = (...children: PickerFiber[]) => f.setPickerRoot({type:f.picker,memoizedProps:pickerProps,children:[
    {type:f.selector,children:[{memoizedProps:{title:'Rewind',onCancel:pickerProps.onClose},children}]},
  ]})
  mount({memoizedProps:{onSelect:vi.fn(),defaultFocusIndex:1,children:[
    listItem({message,metadataLoaded:true,metadata:{filesChanged:['note.md']}},selectedId),
    listItem({message:{uuid:currentId},isCurrent:true},currentId),
  ]}})
  const history = await f.controller.panel(f.native,request)
  expect(history).toMatchObject({open:true,rewind:{stage:'history',selectedIndex:1,rows:[
    {id:selectedId,text:'Restore this prior draft',kind:'message',filesChanged:1},
    {id:currentId,text:'(current)',kind:'current'},
  ]}})
  expect(await f.controller.panel(f.native,request)).toEqual(history)
  const selectedMessage = {memoizedProps:{userMessage:message,isCurrent:false}}
  const pickerClosed = Promise.withResolvers<void>()
  const choices = {onChange:vi.fn(() => {
    mount({tag:6,memoizedProps:'Restoring conversation'} as PickerFiber)
    setTimeout(() => { f.setParentRowsReadable(false); f.closePanel(); pickerClosed.resolve() }, 80)
  }),defaultFocusValue:'conversation',options:[
    {value:'conversation',label:'Restore conversation'},{value:'summarize',label:'Summarize from here',type:'input'},
  ]}
  mount(selectedMessage,{type:f.choices,memoizedProps:choices,children:[{memoizedProps:{...choices}}]})
  await expect(f.controller.panel(f.native,request)).resolves.toMatchObject({open:true,rewind:{stage:'options',selectedId,options:[
    {value:'conversation',label:'Restore conversation',input:false},
    {value:'summarize',label:'Summarize from here',input:true},
  ]}})
  await expect(f.controller.panel(f.native,{...request,client_id:'other-window'})).rejects.toThrow('panel expired')
  const previous = (await f.controller.panel(f.native,request)).rewind!.revision
  f.parentRows.push(message)
  await expect(f.controller.panel(f.native,{...request,operation:'rewind-action',action:{kind:'restore',revision:randomUUID()}}))
    .rejects.toThrow('controls changed')
  const restore = f.controller.panel(f.native,{...request,operation:'rewind-action',action:{kind:'restore',revision:previous}})
  await pickerClosed.promise
  await expect(f.controller.panel(f.native,request)).resolves.toMatchObject({open:true,rewind:{stage:'options',disabled:true}})
  await expect(f.controller.panel(f.native,{...request,operation:'rewind-action',action:{kind:'restore',revision:previous}}))
    .rejects.toThrow('picker expired')
  f.setParentRowsReadable(true)
  await expect(f.controller.panel(f.native,request)).resolves.toMatchObject({open:true,rewind:{stage:'options',disabled:true}})
  if (scenario === 'restore') f.parentRows.length = 0
  const outcome = scenario === 'restore'
    ? {open:false,restored:true}
    : {open:false,problem:'Claude did not confirm the rewind. Your draft was kept.'}
  await expect(restore).resolves.toEqual(outcome)
  expect(choices.onChange).toHaveBeenCalledExactlyOnceWith('conversation')
  await expect(f.controller.panel(f.native,request)).resolves.toEqual(outcome)
  f.move()
  await expect(f.controller.panel(f.native,request)).rejects.toThrow('selection changed')
})

it('renders the original Rewind notice without the terminal shortcut and title', async () => {
  const f = fixture(false, true)
  const {request,pickerProps}=await openRewindPicker(f)
  const error='Failed to summarize:\nThe model refused the request.'
  f.setPickerRoot({type:f.picker,memoizedProps:pickerProps,children:[
    {type:f.selector,children:[{memoizedProps:{title:'Rewind',onCancel:pickerProps.onClose},children:[
      {tag:6,memoizedProps:'cancel to Esc'},
      {type:f.rewindNotice,memoizedProps:{error},children:[{tag:6,memoizedProps:error}]},
      {tag:6,memoizedProps:'Rewind'},
    ]}]},
  ]})
  await expect(f.controller.panel(f.native,request)).resolves.toMatchObject({open:true,rewind:{stage:'notice',paragraphs:[error]}})
})

it('addresses repeated native history rows by their mounted indexes after a summary', async () => {
  const f = fixture(false, true)
  const {request,pickerProps}=await openRewindPicker(f)
  const original={uuid:randomUUID(),message:{content:'Retained prompt'}}
  const recent={uuid:randomUUID(),message:{content:'Fresh prompt'}}
  const current={uuid:randomUUID()}
  f.parentRows.push(original,recent)
  const mount=(child:PickerFiber)=>f.setPickerRoot({type:f.picker,memoizedProps:pickerProps,children:[
    {type:f.selector,children:[{memoizedProps:{title:'Rewind',onCancel:pickerProps.onClose},children:[child]}]},
  ]})
  const select=vi.fn(()=>mount({tag:6,memoizedProps:'Selected native row'} as PickerFiber))
  const item=(message: {uuid:string},isCurrent=false)=>({key:message.uuid,props:{children:{props:{message,isCurrent}}}})
  mount({memoizedProps:{onSelect:select,children:[item(original),item(original),item(recent),item(current,true)]}})
  const frame=await f.controller.panel(f.native,request)
  expect(frame).toMatchObject({rewind:{stage:'history',rows:[
    {id:'0',index:0,text:'Retained prompt'},{id:'1',index:1,text:'Retained prompt'},
    {id:'2',index:2,text:'Fresh prompt'},{id:'3',index:3,kind:'current'},
  ]}})
  await expect(f.controller.panel(f.native,request)).resolves.toEqual(frame)
  await expect(f.controller.panel(f.native,{...request,operation:'rewind-action',
    action:{kind:'row',revision:frame.rewind!.revision,id:'1'},
  })).resolves.toMatchObject({rewind:{stage:'notice',paragraphs:['Selected native row']}})
  expect(select).toHaveBeenCalledExactlyOnceWith(1)
})

it.each([
  { mode:'code', closedByAction:true },
  { mode:'both', closedByAction:true },
  { mode:'both', closedByAction:false },
] as const)('requires an action-scoped native close for $mode (matched: $closedByAction)', async ({mode,closedByAction}) => {
  const f = fixture(false, true)
  const { request, pickerProps } = await openRewindPicker(f)
  const message = {uuid:randomUUID(), type:'user', message:{content:'Write a release note'}}
  f.parentRows.push(message)
  const started = Promise.withResolvers<void>()
  const continueOriginal = Promise.withResolvers<void>()
  const onChange = vi.fn(async () => {
    started.resolve()
    await continueOriginal.promise
    if (mode === 'both') f.parentRows.length = 0
    if (closedByAction) pickerProps.onClose()
  })
  const options = [
    {value:'both',label:'Restore code and conversation'},
    {value:'conversation',label:'Restore conversation'},
    {value:'code',label:'Restore code'},
  ]
  const preview = {type:f.filePreview,memoizedProps:{canRestoreCode:true,
    diffStatsForRestore:{filesChanged:['/project/note.md'],insertions:2,deletions:1}}}
  const mount = (previews: PickerFiber[]) => f.setPickerRoot({type:f.picker,memoizedProps:pickerProps,children:[
    {type:f.selector,children:[{memoizedProps:{title:'Rewind',onCancel:pickerProps.onClose},children:[
      {memoizedProps:{userMessage:message,isCurrent:false}},
      {type:f.choices,memoizedProps:{onChange,defaultFocusValue:'both',options}},
      ...previews,
    ]}]},
  ]})
  mount([])
  const revisionWithoutPreview = (await f.controller.panel(f.native,request)).rewind!.revision
  const action = (revision: string) => ({...request,operation:'rewind-action',action:{kind:'restore',revision,choice:mode}})
  await expect(f.controller.panel(f.native,action(revisionWithoutPreview))).rejects.toThrow('file restore preview is unavailable')
  expect(onChange).not.toHaveBeenCalled()
  mount([preview])
  const frame = await f.controller.panel(f.native,request)
  expect(frame).toMatchObject({rewind:{files:{count:1,names:['note.md'],insertions:2,deletions:1}}})
  const restore = f.controller.panel(f.native,action(frame.rewind!.revision))
  await started.promise
  if (!closedByAction) pickerProps.onClose()
  continueOriginal.resolve()
  const outcome = closedByAction
    ? {open:false,restored:true}
    : {open:false,problem:'Claude did not confirm the rewind. Your draft was kept.'}
  await expect(restore).resolves.toEqual(outcome)
  expect(onChange).toHaveBeenCalledExactlyOnceWith(mode)
  expect(f.parentRows.includes(message)).toBe(mode === 'code')
})

it.each([
  {direction:'from', context:'  Keep the approval decision.  ', result:'accepted'},
  {direction:'up_to', context:'', result:'accepted'},
  {direction:'from', context:'  Keep the approval decision.  ', result:'stale-context'},
  {direction:'up_to', context:'Retain the release date.', result:'no-boundary'},
] as const)('requires the native summary context and new boundary ($direction, $result)', async ({direction,context,result}) => {
  const f = fixture(false, true)
  const message = {uuid:randomUUID(), type:'user', message:{content:'Write release notes'}}
  const existingBoundary = {uuid:randomUUID(),type:'system',subtype:'compact_boundary',compactMetadata:{trigger:'manual'}}
  const existingSummary = {uuid:randomUUID(),type:'user',isCompactSummary:true}
  f.parentRows.push(existingBoundary,existingSummary,message)
  const handleSummarize = vi.fn(async (_message: object, seenContext: string | undefined, seenDirection: string) => {
    const rows = f.parentRows
    if (seenDirection==='from') rows.splice(rows.indexOf(message),1)
    if (result==='no-boundary') return
    rows.push({uuid:randomUUID(),type:'system',subtype:'compact_boundary',compactMetadata:{trigger:'manual'}})
    rows.push({uuid:randomUUID(),type:'user',isCompactSummary:true,summarizeMetadata:{direction:seenDirection,userContext:seenContext}})
  })
  const { request, pickerProps } = await openRewindPicker(f,{handleSummarize})
  let mountedContext: string | undefined
  const option = direction==='from'
    ? {value:'summarize',label:'Summarize from here'}
    : {value:'summarize_up_to',label:'Summarize up to here'}
  const onChange = vi.fn(async () => {
    await pickerProps.sessionController!.handleSummarize(message,mountedContext,direction)
    pickerProps.onClose()
  })
  f.setPickerRoot({type:f.picker,memoizedProps:pickerProps,children:[{type:f.selector,children:[
    {memoizedProps:{title:'Rewind',onCancel:pickerProps.onClose},children:[
      {memoizedProps:{userMessage:message,isCurrent:false}},
      {type:f.choices,memoizedProps:{onChange,options:[
        {value:'conversation',label:'Restore conversation'},
        {...option,type:'input',onChange:(value: string)=>{mountedContext=result==='stale-context'?'stale':value||undefined}},
      ]}},
    ]},
  ]}]})
  const frame = await f.controller.panel(f.native,request)
  const action = {kind:'summarize',revision:frame.rewind!.revision,direction,context}
  const execution=f.controller.panel(f.native,{...request,operation:'rewind-action',action})
  if (result==='stale-context') {
    await expect(execution).rejects.toThrow('summary selection or context changed')
    expect(handleSummarize).not.toHaveBeenCalled()
    return
  }
  const outcome=result==='accepted'
    ? {open:false,restored:true}
    : {open:false,problem:'Claude did not confirm the rewind. Your draft was kept.'}
  await expect(execution).resolves.toEqual(outcome)
  expect(handleSummarize).toHaveBeenCalledExactlyOnceWith(message,context.trim()||undefined,direction)
})

it('preserves an unrelated native draft and refuses an old view confirmation', async () => {
  const f = fixture(); f.setDraft('Native person draft')
  await expect(f.controller.dispatch(f.native, { client_id: 'client', text: 'App draft' }, new AbortController())).rejects.toThrow('unsent draft')
  expect(f.enter).not.toHaveBeenCalled(); expect(f.draft()).toBe('Native person draft')
  f.setDraft('')
  const result = await f.controller.dispatch(f.native, { client_id: 'client', text: '/compact' }, new AbortController())
  f.move(); f.setDraft('New view draft')
  await expect(f.controller.answer(f.native, { client_id: 'client', command_id: result.id, decision: 'confirm' })).rejects.toThrow('selection changed')
  expect(f.confirm).not.toHaveBeenCalled()
  await f.controller.retire(f.native, 'client'); expect(f.cancel).toHaveBeenCalledOnce(); expect(f.draft()).toBe('New view draft')
})

it('reports an original dialog refusal before dispatch and allows a fresh command after it closes', async () => {
  const f = fixture(true)
  const request = { client_id: 'client', operation: 'prepare', text: '/cost' }
  f.composer.write.mockResolvedValueOnce({ isFilled: false, refusal: 'dialog' })

  const first = await f.controller.parentOperation(f.native, request)
  const refused = { client_id: 'client', command_id: first.id }
  await f.controller.parentOperation(f.native, { ...refused, operation: 'start' })
  const readRefusal = () => f.controller.parentOperation(f.native, { ...refused, operation: 'read' })
  await vi.waitFor(async () => expect((await readRefusal()).kind).toBe('failed'))
  expect(await readRefusal()).toMatchObject({
    message: 'Respond to the open Claude Code prompt before running this command.',
  })
  expect(f.enter).not.toHaveBeenCalled()
  expect(f.draft()).toBe('')

  const second = await f.controller.parentOperation(f.native, request)
  const retry = { client_id: 'client', command_id: second.id }
  await f.controller.parentOperation(f.native, { ...retry, operation: 'start' })
  await vi.waitFor(async () => {
    expect(await f.controller.parentOperation(f.native, { ...retry, operation: 'read' })).toMatchObject({
      kind: 'finished', result: { kind: 'command_output', text: 'Original cost output' },
    })
  })
  expect(f.enter).toHaveBeenCalledOnce()
})

it('returns a new matching parent command result without treating it as worker input', async () => {
  const f = fixture()
  f.parentRows.push({ uuid: randomUUID(), type: 'system', subtype: 'local_command', content: 'Old output', commandRun: { command: 'cost', args: '' } })
  f.parentRows.push({ uuid: randomUUID(), type: 'system', subtype: 'local_command', content: 'Other output', commandRun: { command: 'help', args: '' } })
  expect(await f.controller.dispatch(f.native, { client_id: 'client', text: '/cost' }, new AbortController())).toEqual({ kind: 'command_output', messageId: f.messageId, commandName: 'cost', text: 'Original cost output', isErrored: false })
  expect(f.rows).toHaveLength(0)
  expect(f.draft()).toBe('')
})

it('scopes live panel input and original store dismissal by client, selection and lifecycle', async () => {
  const f = fixture(), result = await f.controller.dispatch(f.native, { client_id: 'client', text: '/usage' }, new AbortController())
  expect(result.kind).toBe('panel')
  const request = { client_id: 'client', panel_id: result.id }
  await expect(f.controller.panel(f.native, { ...request, client_id: 'foreign', operation: 'input', text: 'x' })).rejects.toThrow('expired')
  expect(f.stdin.unshift).not.toHaveBeenCalled()
  await f.controller.panel(f.native, { ...request, operation: 'input', text: 'x' })
  expect(f.stdin.unshift).toHaveBeenCalledWith('x'); expect(f.stdin.emit).toHaveBeenCalledWith('readable')
  expect(await f.controller.panel(f.native, { ...request, operation: 'close' })).toEqual({ open: false })
  expect(f.dismissPanel).toHaveBeenCalledWith('native-dialog'); expect(f.rows).toHaveLength(0)
  await expect(f.controller.panel(f.native, { ...request, operation: 'input', text: 'late' })).rejects.toThrow('expired')
  await expect(f.controller.panel(f.native, { ...request, operation: 'close' })).rejects.toThrow('expired')
  const next = await f.controller.dispatch(f.native, { client_id: 'client', text: '/usage' }, new AbortController()); f.move()
  await expect(f.controller.panel(f.native, { ...request, panel_id: next.id, operation: 'input', text: 'stale' })).rejects.toThrow('selection changed')
  await f.controller.retire(f.native, 'client'); expect(f.dismissPanel).toHaveBeenCalledTimes(2)
})

it('observes JSX command text completion without requiring a panel or worker receipt', async () => {
  const f = fixture()
  expect(await f.controller.dispatch(f.native, { client_id: 'client', text: '/context' }, new AbortController())).toEqual({ kind: 'command_output', messageId: f.messageId, commandName: 'context', text: 'Native Context usage', isErrored: false })
  expect(f.rows).toHaveLength(0)
})

it('does not acknowledge an unrelated original panel as the submitted command', async () => {
  const f = fixture()
  f.enter.mockImplementationOnce(async () => {
    f.localJsx.show({ props: {} }, { commandName: 'foreign-command' })
    f.notices.current = { key: 'agent-view-command-notice', text: 'Original command block' }
    return { entered: true }
  })
  expect(await f.controller.dispatch(f.native, { client_id: 'client', text: '/usage' }, new AbortController())).toMatchObject({ kind: 'blocked', message: 'Original command block' })
  f.dismissPanel('native-dialog')
  expect(await f.controller.dispatch(f.native, { client_id: 'client', text: 'Human reply' }, new AbortController())).toMatchObject({ kind: 'input' })
})

it('dispatches parent local commands while leaving ordinary prompts on their original bridge', async () => {
  const f = fixture(true)
  expect(await f.controller.parentOperation(f.native, { client_id: 'client', text: 'Ordinary parent prompt', operation: 'prepare' })).toEqual({ kind: 'not_command' })
  expect(f.enter).not.toHaveBeenCalled(); expect(f.composer.write).not.toHaveBeenCalled()
  const prepared = await f.controller.parentOperation(f.native, { client_id: 'client', text: '/context', operation: 'prepare' }), ticket = { client_id: 'client', command_id: prepared.id }
  await f.controller.parentOperation(f.native, { ...ticket, operation: 'start' })
  await vi.waitFor(async () => expect(await f.controller.parentOperation(f.native, { ...ticket, operation: 'read' })).toMatchObject({ kind: 'finished', result: { kind: 'command_output', messageId: f.messageId, commandName: 'context', text: 'Native Context usage', isErrored: false } }))
  expect(f.rows).toHaveLength(0)
  await expect(f.controller.dispatch(f.native, { client_id: 'client', text: 'Worker input' }, new AbortController())).rejects.toThrow('No native Agent')
  const selected = fixture()
  await expect(selected.controller.parentOperation(selected.native, { client_id: 'client', text: '/help', operation: 'prepare' })).rejects.toThrow('main view')
  expect(selected.enter).not.toHaveBeenCalled()
})


it('settles a typed parent local-jsx command only from its new original invocation and callback output', async () => {
  vi.useFakeTimers()
  try {
    const f = fixture(true)
    const argument = 'invalid-cap', invocationId = randomUUID(), outputId = randomUUID()
    const command = f.command('autocompact')
    command.type = 'local-jsx'
    f.native.commandInput.IS = () => ({ commandName: command.name, args: argument })
    f.native.engine.Cie = () => ({ command: command.name, args: argument })
    const envelope = (name: string, args: string) => '<command-name>/' + name + '</command-name><command-message>' + name + '</command-message><command-args>' + args + '</command-args>'
    Object.assign(f.native.runtime, { Xse: envelope })
    const invocation = (name: string, args: string, uuid = randomUUID()) =>
      ({ type: 'user', uuid, message: { content: envelope(name, args) } })
    const output = (text: string, uuid = randomUUID(), parentUuid?: string) =>
      ({ type: 'user', uuid, parentUuid, message: { content: '<local-command-stdout>' + text + '</local-command-stdout>' } })
    f.parentRows.push(invocation(command.name, argument), output('Old result'))
    f.enter.mockImplementationOnce(async () => {
      f.parentRows.push(invocation(command.name, 'auto'), output('Different arguments'),
        invocation(command.name, argument), { ...output('Human text'), origin: { kind: 'human' } },
        invocation(command.name, argument), output('Wrong parent', randomUUID(), randomUUID()))
      f.setDraft('')
      return { entered: true }
    })
    const prepared = await f.controller.parentOperation(f.native, { client_id: 'client', operation: 'prepare', text: '/autocompact ' + argument })
    const ticket = { client_id: 'client', command_id: prepared.id }
    await f.controller.parentOperation(f.native, { ...ticket, operation: 'start' })
    await vi.advanceTimersByTimeAsync(100)
    expect(await f.controller.parentOperation(f.native, { ...ticket, operation: 'read' })).toMatchObject({ kind: 'running' })
    f.parentRows.push(invocation(command.name, argument, invocationId), output("Couldn't parse 'invalid-cap'.", outputId, invocationId))
    await vi.advanceTimersByTimeAsync(20)
    expect(await f.controller.parentOperation(f.native, { ...ticket, operation: 'read' })).toMatchObject({
      kind: 'finished',
      result: { kind: 'command_output', commandName: command.name, messageId: outputId, text: "Couldn't parse 'invalid-cap'.", isErrored: false },
    })
    expect(f.enter).toHaveBeenCalledOnce()
  } finally { vi.useRealTimers() }
})

it('prepares without Enter, refuses duplicate/foreign execution, and waits beyond the RPC window for the applied compact boundary', async () => {
  vi.useFakeTimers()
  try {
    const f = fixture(true), boundaryId = randomUUID(), commandMessageUuid = randomUUID()
    let finish!: (value: unknown) => void
    f.module.call.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    f.enter.mockImplementationOnce(async () => { void f.command('compact').load().then(module => module.call('', { commandMessageUuid })); f.setDraft(''); return { entered: true } })
    const request = { client_id: 'client', operation: 'prepare', text: '/compact' }
    const prepared = await f.controller.parentOperation(f.native, request)
    expect(prepared.kind).toBe('prepared'); expect(f.enter).not.toHaveBeenCalled(); expect(f.composer.write).not.toHaveBeenCalled()
    const ticket = { client_id: 'client', command_id: prepared.id }
    await expect(f.controller.parentOperation(f.native, { ...ticket, client_id: 'foreign', operation: 'start' })).rejects.toThrow('expired')
    expect(await f.controller.parentOperation(f.native, { ...ticket, operation: 'start' })).toMatchObject({ kind: 'running' })
    await expect(f.controller.parentOperation(f.native, { ...ticket, operation: 'start' })).rejects.toThrow('already used')
    await vi.advanceTimersByTimeAsync(6000)
    expect(await f.controller.parentOperation(f.native, { ...ticket, operation: 'read' })).toMatchObject({ kind: 'running' })
    finish({ type: 'compact', compactionResult: { boundaryMarker: { type: 'system', subtype: 'compact_boundary', uuid: boundaryId, compactMetadata: { trigger: 'manual' } } } })
    await vi.advanceTimersByTimeAsync(20)
    expect(await f.controller.parentOperation(f.native, { ...ticket, operation: 'read' })).toMatchObject({ kind: 'running' })
    f.parentRows.push({ type: 'system', subtype: 'compact_boundary', uuid: boundaryId })
    await vi.advanceTimersByTimeAsync(20)
    expect(await f.controller.parentOperation(f.native, { ...ticket, operation: 'read' })).toMatchObject({ kind: 'finished', result: { kind: 'command_complete', commandName: 'compact', messageId: commandMessageUuid, boundaryId } })
    expect(f.enter).toHaveBeenCalledOnce()
  } finally { vi.useRealTimers() }
})

it('follows only the original clear reset, keeps conversation and saved-session identities distinct, and rejects later view changes', async () => {
  vi.useFakeTimers()
  try {
    const f = fixture(true), commandMessageUuid = randomUUID(), conversationId = randomUUID(), nextSession = randomUUID()
    const query = vi.fn(), context = { commandMessageUuid, onQueryEvent: query }
    f.module.call.mockImplementationOnce(async () => { context.onQueryEvent({ type: 'conversation_reset', newConversationId: conversationId }); f.changeSession(nextSession); return { type: 'text', value: '' } })
    f.enter.mockImplementationOnce(async () => { void f.command('clear').load().then(module => module.call('', context)); f.setDraft(''); return { entered: true } })
    const prepared = await f.controller.parentOperation(f.native, { client_id: 'client', operation: 'prepare', text: '/clear' }), ticket = { client_id: 'client', command_id: prepared.id }
    await f.controller.parentOperation(f.native, { ...ticket, operation: 'start' }); await vi.advanceTimersByTimeAsync(20)
    expect(await f.controller.parentOperation(f.native, { ...ticket, operation: 'read' })).toMatchObject({ kind: 'finished', result: { kind: 'command_complete', messageId: commandMessageUuid, sessionId: nextSession, conversationId } })
    expect(query).toHaveBeenCalledOnce(); expect(context.onQueryEvent).toBe(query)
    f.move()
    await expect(f.controller.parentOperation(f.native, { ...ticket, operation: 'read' })).rejects.toThrow('session or selection changed')
  } finally { vi.useRealTimers() }
})


it('leaves ordinary prompts and admission review outside ticket execution', async () => {
  const f = fixture(true)
  expect(await f.controller.parentOperation(f.native, { client_id: 'client', operation: 'prepare', text: 'Ordinary prompt' })).toEqual({ kind: 'not_command' })
  f.native.runtime.GYt = text => ({ input: text.replace('hidden', ''), removed: { removedTotal: 6 } })
  expect(await f.controller.parentOperation(f.native, { client_id: 'client', operation: 'prepare', text: '/contexthidden' })).toEqual({ kind: 'review', text: '/context', removed: 6 })
  expect(f.enter).not.toHaveBeenCalled(); expect(f.composer.write).not.toHaveBeenCalled()
})

it('expires unused tickets before Enter and does not authorize unrelated session changes', async () => {
  vi.useFakeTimers()
  try {
    const f = fixture(true), prepared = await f.controller.parentOperation(f.native, { client_id: 'client', operation: 'prepare', text: '/clear' }), ticket = { client_id: 'client', command_id: prepared.id }
    await vi.advanceTimersByTimeAsync(30001)
    await expect(f.controller.parentOperation(f.native, { ...ticket, operation: 'start' })).rejects.toThrow('expired')
    expect(f.enter).not.toHaveBeenCalled()
    f.changeSession(randomUUID())
    await expect(f.controller.parentOperation(f.native, { ...ticket, operation: 'read' })).rejects.toThrow('session or selection changed')
  } finally { vi.useRealTimers() }
})

it.each([true, false])('settles an original Ultraplan callback with draft return %s and no transcript result', async (returnsDraft) => {
  const f = fixture(true)
  const text = 'Review the release notes.'
  f.module.call.mockImplementationOnce(async (done, _context, args) => {
    expect(args).toBe(text)
    expect(f.draft()).toBe('/ultraplan ' + text)
    const onDone = done as (message: undefined, options: { display: string; nextInput?: string }) => void
    onDone(undefined, { display: 'skip', nextInput: returnsDraft ? text : undefined })
    return null
  })
  const prepared = await f.controller.parentOperation(f.native, { client_id: 'client', operation: 'prepare', text: '/ultraplan ' + text })
  expect(prepared.kind).toBe('prepared')
  const ticket = { client_id: 'client', command_id: prepared.id }
  await f.controller.parentOperation(f.native, { ...ticket, operation: 'start' })
  try {
    await expect.poll(() => f.controller.parentOperation(f.native, { ...ticket, operation: 'read' })).toMatchObject({
      kind: 'finished', result: returnsDraft ? { kind: 'ultraplan_settled', draft: text } : { kind: 'ultraplan_settled' },
    })
    expect(f.draft()).toBe('')
    expect(f.parentRows).toHaveLength(0)
    expect(f.module.call).toHaveBeenCalledOnce()
  } finally {
    f.move()
  }
})
