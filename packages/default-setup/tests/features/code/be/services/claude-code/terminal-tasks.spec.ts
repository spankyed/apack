import { createHash, randomUUID } from 'node:crypto'
import vm from 'node:vm'
import { ClaudeNativeTaskResultSchema, parseClaudeNativeTaskResult } from '#features/code/be/services/claude-code/terminal-tasks.ts'
import { claudeTerminalTaskRuntime } from '#features/code/be/services/claude-code/terminal-task-runtime.ts'
import { claudeTerminalUiRuntime } from '#features/code/be/services/claude-code/terminal-ui-runtime.ts'
import { selectClaudeAgentTranscriptRows } from '#features/code/be/services/claude-code/ui-agent-transcript.ts'
function fixture() {
  const tasks: { id: string; agentId: string; type: string; status: string; description: string; parentAgentId?: string; evictAfter?: number; forkWorker?: boolean; identity?: { agentName: string }; handbackReport?: { text: string; warning?: string } }[] = [{ id: 'registry-a', agentId: 'agent-a', type: 'local_agent', status: 'running', description: 'Worker' }]
  const registry = { get: (id: string) => tasks.find(task => task.id === id), all: () => Object.fromEntries(tasks.map(task => [task.id, task])), getTranscript: vi.fn(() => ({ messages: [{ uuid: 'live', type: 'assistant', message: { content: [{ type: 'text', text: 'Live progress' }] } }] })) }
  const messageQueue = { getCommandQueueSnapshot: vi.fn(() => []) }, getMessages = vi.fn(() => [])
  const liveGate = vi.fn((_queue: unknown, read: () => unknown) => read)
  const nativeState: { viewingAgentTaskId?: string } = {}
  const show = vi.fn(async (value: { agentId?: string }) => { nativeState.viewingAgentTaskId = value.agentId === undefined ? undefined : tasks.find(task => task.agentId === value.agentId)?.id; return 'shown' })
  let openDialogs: unknown[] = []
  const context = { messageQueue, getMessages, taskRegistry: registry, session: {}, storageV5: {}, getAppState: vi.fn(() => nativeState), setAppState: vi.fn(), dialogStore: { getState: () => ({open: openDialogs}) } }
  const pause=vi.fn(()=>true)
  const stop = vi.fn(async () => {}), saved = vi.fn(async (): Promise<Record<string, unknown>[]> => [{ uuid: 'saved', type: 'user', message: { content: 'Task instruction' } }, { uuid: 'hidden', type: 'user', isMeta: true, message: { content: 'Hidden context' } }])
  const pin = vi.fn(), append = vi.fn(), queue = vi.fn(), raceQueue = vi.fn(() => true)
  class ResumeRace extends Error {}
  let resumeResult: unknown = { agentId: 'agent-a' }
  const resume = vi.fn(async () => resumeResult)
  const canUseTool = vi.fn(), tools = [{ name: 'SendMessage' }]
  let denied = false
  const message = vi.fn((value: unknown) => value)
  const runner = vi.fn(async function* (call: { id: string }, _assistant: unknown, _permission: unknown, _context: unknown, _clock: unknown) { yield { message: { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: call.id, ...(denied ? { is_error: true, content: 'Native refusal' } : {}) }] }, toolUseResult: { success: !denied } } } })
  let selectionRevision = 3
  const retireCommands = vi.fn(async () => {})
  const nativeViewFacts = () => {
    const selected = registry.get(nativeState.viewingAgentTaskId ?? '')
    return { sessionId: 'worker-session', sequence: selectionRevision, view: nativeState.viewingAgentTaskId === undefined ? { kind: 'main' } : { kind: 'agent', registryId: nativeState.viewingAgentTaskId, taskId: selected?.agentId } }
  }
  const transcriptState = {
    AE: vi.fn(() => true),
    Ldt: (task?: typeof tasks[number]) => task?.type === 'local_agent' && !task.forkWorker && task.evictAfter !== 0,
    xp: (task?: typeof tasks[number]) => task?.type === 'in_process_teammate',
  }
  const { run, background } = vm.runInNewContext(claudeTerminalTaskRuntime + ';({run: nativeTaskControl, background: nativeBackgroundAgentControl})', { nativeViewFacts, randomUUID: () => '12345678-1234-1234-1234-123456789abc', retireNativeAgentCommands: retireCommands, nativeAgentCommandPending: () => false }) as {
    run: (n: unknown, binding: unknown, request: unknown, abort: unknown, current: () => void) => Promise<any>
    background: (n: unknown, binding: unknown, request: unknown, abort: AbortController, config: () => unknown, hasClients: () => boolean, inputClientCurrent?: () => boolean) => Promise<any>
  }
  const native = { questionOptions: {q: () => 'worker-session'}, commandInput: {IS: (text: string) => text.startsWith('/')}, transcriptState, workflowTasks:{UAe:pause}, runtime: { GYt: (text: string) => ({input: text.replaceAll('\u200b',''), removed: {removedTotal: text.split('\u200b').length - 1}}), Jgr: (origin: { kind?: string } | undefined) => ({ kind: origin?.kind === 'human' ? 'composer' : 'unclassified' }), Dhs: pin, Ae: (value: unknown) => ({ uuid: '12345678-1234-1234-1234-123456789abc', ...value as object }), WXt: append, jXt: queue, CZ: raceQueue, Ewe: (text: string) => 'Native envelope: '+text, Z2: runner, _d: message, flt: (task: typeof tasks[number]) => ({ id: task.agentId }) }, taskInputGate: { ekt: liveGate }, taskControls: { gAe: stop }, taskResume: { MQ: resume, Y$: (value: any) => value?.deniedByPlugin !== undefined, OQ: ResumeRace, uSe: ResumeRace } }
  const binding = { view: { show }, tools: () => tools, canUseTool, toolContext: () => context, savedAgentMessages: saved }
  const request = (operation: string, id = 'agent-a', current: () => void = vi.fn(), text = 'User instruction', fromAgent?: { taskId: string; revision: number }, history?: { before: string; viewRevision: number }) => run(native, binding, { operation, task_id: id, text, ...(fromAgent ? { from_agent: fromAgent } : {}), history }, new AbortController(), current)
  const worker = (operation: string, options: { revision?: number; before?: string; session?: string; job?: string | null; hasClients?: boolean; text?: string; inputCurrent?: () => boolean } = {}) =>
    background(native, binding, {operation, task_id: 'agent-a', session_id: 'worker-session', view_revision: options.revision ?? 3, before: options.before, text: options.text},
      new AbortController(), () => ({sessionId: options.session ?? 'worker-session', jobSessionId: options.job === null ? undefined : 'background-job'}), () => !!options.hasClients, options.inputCurrent)
  return { worker, setOpenDialogs(dialogs: unknown[]) { openDialogs = dialogs }, pause, show, transcriptState, nativeState, retireCommands, changeSelectionRevision(revision: number) { selectionRevision = revision }, liveGate, messageQueue, getMessages, pin, append, queue, resume, raceQueue, ResumeRace, setResumeResult(value: unknown) { resumeResult = value }, tasks, registry, context, stop, saved, request, runner, message, canUseTool, tools, refuse() { denied = true } }
}
it('stops the exact native registry task through the original user-stop callback', async () => {
  const f = fixture(); expect(await f.request('stop')).toEqual({ stopped: true })
  expect(f.stop).toHaveBeenCalledExactlyOnceWith('registry-a', { taskRegistry: f.registry, session: f.context.session, storageV5: f.context.storageV5, getAppState: f.context.getAppState, setAppState: f.context.setAppState, source: 'user' })
})
it('refuses Stop if the addressed Agent finished after the desktop observed it', async () => {
  const f = fixture()
  f.tasks[0].status = 'completed'
  await expect(f.request('stop')).rejects.toThrow('no longer running')
  expect(f.stop).not.toHaveBeenCalled()
})
it('rejects foreign and ambiguous task identities before any native operation', async () => {
  const f = fixture(); await expect(f.request('stop', 'foreign')).rejects.toThrow('no longer owned')
  f.tasks.push({ ...f.tasks[0], id: 'registry-b' }); await expect(f.request('stop')).rejects.toThrow('no longer owned')
  expect(f.stop).not.toHaveBeenCalled(); expect(f.saved).not.toHaveBeenCalled()
})
it('reads original saved and live Agent messages without exposing hidden context or stopping work', async () => {
  const f = fixture(); const result = await f.request('inspect')
  expect(result.details.messages).toEqual([{ uuid: 'saved', role: 'user', text: 'Task instruction', renderText: 'Task instruction', origin: { kind: 'unclassified' } }, { uuid: 'live', role: 'assistant', text: 'Live progress', renderText: 'Live progress', origin: { kind: 'unclassified' } }])
  expect(f.registry.getTranscript).toHaveBeenCalledWith('registry-a'); expect(f.saved).toHaveBeenCalledWith('agent-a'); expect(f.stop).not.toHaveBeenCalled()
})
it('keeps readable Agent rows when hidden native records fill the newest part of the transcript', async () => {
  const f = fixture()
  f.saved.mockResolvedValue([
    { uuid: 'first', type: 'user', message: { content: 'Keep the original instruction' } },
    ...Array.from({ length: 110 }, (_, index) => ({
      uuid: `hidden-${index}`, type: 'user', isMeta: true, message: { content: 'Unrelated context' },
    })),
  ])
  const result = ClaudeNativeTaskResultSchema.parse(await f.request('inspect')).details!
  expect(result.messages.map(row => row.uuid)).toEqual(['first', 'live'])
  expect(result.truncated).toBe(false)
})

it('reports older Agent messages omitted when newer messages use the exact text budget', async () => {
  const f = fixture()
  f.saved.mockResolvedValue([{ uuid: 'first', type: 'user', message: { content: 'An earlier instruction' } }])
  f.registry.getTranscript.mockReturnValue({
    messages: [{ uuid: 'last', type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(131072) }] } }],
  })
  const result = ClaudeNativeTaskResultSchema.parse(await f.request('inspect')).details!
  expect(result.messages.map(row => row.uuid)).toEqual(['last'])
  expect(result.truncated).toBe(true)
})

it('still bounds the Agent preview to the latest 100 readable rows', async () => {
  const f = fixture()
  f.saved.mockResolvedValue(Array.from({ length: 100 }, (_, index) => ({
    uuid: `visible-${index}`, type: 'assistant', message: { content: `Progress ${index}` },
  })))
  const result = ClaudeNativeTaskResultSchema.parse(await f.request('inspect')).details!
  expect(result.messages).toHaveLength(100)
  expect(result.messages[0]?.uuid).toBe('visible-1')
  expect(result.messages.at(-1)?.uuid).toBe('live')
  expect(result.truncated).toBe(true)
})

it('pages before the native UUID without returning duplicates or counting hidden Agent rows', async () => {
  const f = fixture()
  f.nativeState.viewingAgentTaskId = 'registry-a'
  f.saved.mockResolvedValue([
    { uuid: 'first', type: 'user', message: { content: 'First archived instruction' } },
    { uuid: 'hidden', type: 'user', isMeta: true, message: { content: 'Hidden context' } },
    ...Array.from({ length: 100 }, (_, index) => ({
      uuid: `visible-${index}`, type: 'assistant', message: { content: `Progress ${index}` },
    })),
  ])
  const latest = ClaudeNativeTaskResultSchema.parse(await f.request('inspect')).details!
  expect(latest.olderBefore).toBe('visible-1')
  const result = await f.request('inspect', 'agent-a', vi.fn(), '', undefined, { before: latest.olderBefore!, viewRevision: 3 })
  const earlier = ClaudeNativeTaskResultSchema.parse(result).details!
  expect(earlier.messages.map(row => row.uuid)).toEqual(['first', 'visible-0'])
  expect(earlier.olderBefore).toBeUndefined()
  expect(earlier.truncated).toBe(false)
})

it('rejects a stale cursor and rechecks Agent selection after reading history', async () => {
  const f = fixture()
  f.nativeState.viewingAgentTaskId = 'registry-a'
  const history = { before: 'live', viewRevision: 3 }
  await expect(f.request('inspect', 'agent-a', vi.fn(), '', undefined, { ...history, before: 'removed' })).rejects.toThrow('no longer available')
  await expect(f.request('stop', 'agent-a', vi.fn(), '', undefined, history)).rejects.toThrow('history view changed')
  expect(f.stop).not.toHaveBeenCalled()
  f.saved.mockImplementationOnce(async () => {
    f.changeSelectionRevision(4)
    return []
  })
  await expect(f.request('inspect', 'agent-a', vi.fn(), '', undefined, history)).rejects.toThrow('history view changed')
})

it('keeps a full older row for its own page and distinguishes one oversized message', async () => {
  const f = fixture()
  f.nativeState.viewingAgentTaskId = 'registry-a'
  f.saved.mockResolvedValue([{ uuid: 'archive', type: 'assistant', message: { content: 'a'.repeat(131071) + '😀' } }])
  const latest = ClaudeNativeTaskResultSchema.parse(await f.request('inspect')).details!
  expect(latest.messages.map(row => row.uuid)).toEqual(['live'])
  expect(latest.olderBefore).toBe('live')
  const page = await f.request('inspect', 'agent-a', vi.fn(), '', undefined, { before: 'live', viewRevision: 3 })
  const older = ClaudeNativeTaskResultSchema.parse(page).details!
  expect(older.messages[0]?.text).toHaveLength(131072)
  expect(older.messages[0]?.text.endsWith('😀')).toBe(true)
  expect(older.olderBefore).toBeUndefined()
  expect(older.textTruncated).toBe(true)
})

it('offers a selected Agent’s full Bash output for one matched native result in the active session', async () => {
  const f = fixture()
  const session = '12345678-1234-4234-8234-123456789012'
  const file = `/home/node/.claude/projects/release/${session}/tool-results/release-log.txt`
  const envelope = `<persisted-output>\nOutput too large (40KB). Full output saved to: ${file}\n\nPreview\n</persisted-output>`
  const metadata = { persistedOutputPath: file, persistedOutputSize: 40000 }
  const rows = [
    { uuid: 'request', type: 'assistant', message: { content: [{ type: 'tool_use', id: 'call', name: 'Bash', input: {} }] } },
    { uuid: 'result', type: 'user', sourceToolAssistantUUID: 'request', toolUseResult: metadata,
      message: { content: [{ type: 'tool_result', tool_use_id: 'call', content: envelope }] } },
  ]
  const getOutput = async (parent: string) => {
    const result = parseClaudeNativeTaskResult(await f.request('inspect'), parent).details?.messages.find(row => row.uuid === 'result')
    return result && result.role !== 'system' ? result.toolResult : undefined
  }
  f.saved.mockResolvedValue(rows)
  expect(await getOutput(session)).toEqual({
    toolUseId: 'call', assistantUuid: 'request', tool: 'Bash', isErrored: false, outputFile: file,
  })
  expect(await getOutput('12345678-1234-4234-8234-123456789013')).not.toHaveProperty('outputFile')
  f.saved.mockResolvedValue([rows[0], { ...rows[1], toolUseResult: undefined }])
  expect(await getOutput(session)).not.toHaveProperty('outputFile')
  f.saved.mockResolvedValue([rows[0], { ...rows[1], message: {
    content: [{ type: 'tool_result', tool_use_id: 'call', content: envelope, is_error: true }],
  } }])
  expect(await getOutput(session)).not.toHaveProperty('outputFile')
})

it('retains exact text tool result identity from the selected Agent transcript', async () => {
  const f = fixture()
  const call = (uuid: string, id: string, tool = 'Read') => ({
    uuid, type: 'assistant', message: { content: [{ type: 'tool_use', id, name: tool, input: { file_path: '/owned/release.md' } }] },
  })
  const result = (uuid: string, assistant: string, id: string, content: unknown, denied = false) => ({
    uuid, type: 'user', sourceToolAssistantUUID: assistant,
    message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: denied }] },
  })
  f.saved.mockResolvedValue([
    call('read-request','agent_read_0'),
    result('read-result','read-request','agent_read_0','1	Migration notes'),
    call('denied-request','agent_read_1'),
    result('denied-result','denied-request','agent_read_1','Permission denied',true),
    result('foreign-result','read-request','agent_read_1','Do not attribute this to the other call'),
    call('shell-request','agent_shell','Bash'),
    result('shell-result','shell-request','agent_shell','Shell output'),
    call('image-request','agent_read_2'),
    result('image-result','image-request','agent_read_2',[{ type:'image',source:{type:'base64',data:'not-separate-media'} }]),
  ])

  const details = ClaudeNativeTaskResultSchema.parse(await f.request('inspect')).details!
  expect(details.messages.filter(row => row.role === 'user' && row.toolResult)).toEqual([
    { role:'user',uuid:'read-result',text:'1	Migration notes',
      toolResult:{toolUseId:'agent_read_0',assistantUuid:'read-request',tool:'Read',isErrored:false} },
    { role:'user',uuid:'denied-result',text:'Permission denied',
      toolResult:{toolUseId:'agent_read_1',assistantUuid:'denied-request',tool:'Read',isErrored:true} },
    { role:'user',uuid:'shell-result',text:'Shell output',
      toolResult:{toolUseId:'agent_shell',assistantUuid:'shell-request',tool:'Bash',isErrored:false} },
  ])
  expect(details.messages.find(row => row.uuid === 'read-request')).toMatchObject({
    text: 'Read', toolUse: { id: 'agent_read_0', running: false, resultUuid: 'read-result' },
  })
  expect(details.messages.find(row => row.uuid === 'denied-request')).toMatchObject({
    text: 'Read', toolUse: { id: 'agent_read_1', running: false, resultUuid: 'denied-result' },
  })
  expect(selectClaudeAgentTranscriptRows(details, 'session').filter(row => row.component === 'ToolUse')).toMatchObject([
    { uuid:'agent_read_0',messageId:'read-request',assistantUuid:'read-request',text:'Read',agentTool:true,resultUuid:'read-result' },
    { uuid:'agent_read_1',messageId:'denied-request',assistantUuid:'denied-request',text:'Read',agentTool:true,resultUuid:'denied-result' },
    { uuid:'agent_shell',messageId:'shell-request',assistantUuid:'shell-request',text:'Bash',agentTool:true,resultUuid:'shell-result' },
    { uuid:'agent_read_2',messageId:'image-request',assistantUuid:'image-request',text:'Read',agentTool:true,resultUuid:'image-result' },
  ])
  expect(selectClaudeAgentTranscriptRows(details, 'session').filter(row => row.component === 'ToolResult')).toMatchObject([
    { uuid:'agent_read_0',messageId:'read-result',resultUuid:'read-result',assistantUuid:'read-request',tool:'Read',isErrored:false,agentResult:true },
    { uuid:'agent_read_1',messageId:'denied-result',resultUuid:'denied-result',assistantUuid:'denied-request',tool:'Read',isErrored:true,agentResult:true },
    { uuid:'agent_shell',messageId:'shell-result',resultUuid:'shell-result',assistantUuid:'shell-request',tool:'Bash',isErrored:false,agentResult:true },
  ])
})

it('projects tools in mixed saved Agent rows in block order and pairs only addressed results', async () => {
  const f = fixture()
  const call = (id: string, name: string) => ({ type: 'tool_use', id, name, input: {} })
  const result = (uuid: string, sourceToolAssistantUUID: string, id: string) => ({
    uuid, sourceToolAssistantUUID, type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: id, content: uuid }] },
  })
  f.saved.mockResolvedValue([
    { uuid: 'mixed', type: 'assistant', message: { id: 'native-reply', content: [
      { type: 'text', text: 'Check the release notes.' }, call('call-a', 'Bash'),
      { type: 'text', text: 'Then verify the checklist.' }, call('call-b', 'Read'),
    ] } },
    result('result-a', 'mixed', 'call-a'),
    result('result-b', 'mixed', 'call-b'),
    result('unaddressed', 'different-assistant', 'call-a'),
  ])
  const details = ClaudeNativeTaskResultSchema.parse(await f.request('inspect')).details!
  expect(details.messages[0]).toMatchObject({
    uuid: 'mixed', apiMessageId: 'native-reply',
    assistantBlocks: [
      { kind: 'text', text: 'Check the release notes.' },
      { kind: 'tool', id: 'call-a', tool: 'Bash', resultUuid: 'result-a' },
      { kind: 'text', text: 'Then verify the checklist.' },
      { kind: 'tool', id: 'call-b', tool: 'Read', resultUuid: 'result-b' },
    ],
  })
  const rows = selectClaudeAgentTranscriptRows(details, 'session')
  expect(rows.filter(row => row.component === 'ToolUse')).toMatchObject([
    { uuid: 'call-a', assistantUuid: 'mixed', blockIndex: 1, resultUuid: 'result-a' },
    { uuid: 'call-b', assistantUuid: 'mixed', blockIndex: 3, resultUuid: 'result-b' },
  ])
  expect(rows.filter(row => row.component === 'ToolResult').map(row => row.messageId)).toEqual(['result-a', 'result-b'])

  // The normalized native Read joins its saved block and result without hiding
  // the earlier Bash call or moving either narration block.
  const group = { id: 'native-group', anchorIds: [], members: [{ toolUseId: 'call-b', revision: 'read-revision' }],
    initialized: true, isExpanded: false, isActive: false, revision: 'group-revision', usesEngine: true }
  const collapsed = selectClaudeAgentTranscriptRows(details, 'session', [group])
  expect(collapsed).toContainEqual(expect.objectContaining({ component: 'ToolGroup', messageId: 'mixed', blockIndex: 3 }))
  expect(collapsed.filter(row => row.component === 'ToolUse' || row.component === 'ToolResult').map(row => row.uuid))
    .toEqual(['call-a', 'call-a'])
  const expanded = selectClaudeAgentTranscriptRows(details, 'session', [{ ...group, isExpanded: true }])
  expect(expanded.filter(row => row.uuid === 'call-b')).toMatchObject([
    { component: 'ToolUse', messageId: 'mixed', blockIndex: 3, producerRevision: 'read-revision' },
    { component: 'ToolResult', messageId: 'result-b', producerRevision: 'read-revision' },
  ])
})

it('binds Read formatting and actions to the current Agent attachment and native result', async () => {
  const f = fixture()
  const call = { uuid: 'call', type: 'assistant', message: { content: [{ type: 'tool_use', id: 'read', name: 'Read' }] } }
  const result = { uuid: 'result', type: 'user', sourceToolAssistantUUID: 'call', toolUseResult: 'Native output',
    message: { content: [{ type: 'tool_result', tool_use_id: 'read', content: 'Visible text' }] } }
  f.saved.mockResolvedValue([call, result])
  const getTranscript = vi.fn((): { messages: unknown[] } => ({ messages: [] }))
  const binding = { toolContext: () => ({ taskRegistry: { ...f.registry, getTranscript } }), savedAgentMessages: f.saved }
  let attachment = 'agent-a-view-1'
  const clientViews = new Map([['desktop', attachment]])
  const sandbox = {
    originalContext: binding, clients: new Set(['desktop']), clientViews,
    clientViewCurrent: (_native: unknown, id: string) => clientViews.get(id) === attachment,
    nativeViewFacts: () => ({ sessionId: 'session', view: { kind: 'agent', registryId: 'registry-a', taskId: 'agent-a' } }),
  }
  const start = claudeTerminalUiRuntime.indexOf('const toolResultFrames=new Map()')
  const end = claudeTerminalUiRuntime.indexOf('// ui-mount owns', start)
  const runtime = vm.runInNewContext(claudeTerminalTaskRuntime + ';' + claudeTerminalUiRuntime.slice(start, end) +
    ';({selectedAgentResultSource,currentToolResultAction,toolResultFrames})', sandbox)
  const value = { instance_id: 'read', props: { session_id: 'session', source_uuid: 'result', assistant_uuid: 'call' } }
  const request = { component: 'ToolResult', client_id: 'desktop', instance_id: 'read' }
  const abort = new AbortController()
  const source = await runtime.selectedAgentResultSource({}, 'desktop', value, abort)
  expect(f.saved).toHaveBeenCalledExactlyOnceWith('agent-a')
  expect(source()?.props).toEqual({ tool_use_id: 'read', tool: 'Read', output: 'Native output', isErrored: false })
  runtime.toolResultFrames.set(JSON.stringify(['desktop', 'read']), { agentSource: source, fingerprint: source().fingerprint })
  expect(() => runtime.currentToolResultAction({}, request)).not.toThrow()
  getTranscript.mockReturnValue({ messages: [{ ...result, toolUseResult: 'Replacement output' }] })
  expect(() => runtime.currentToolResultAction({}, request)).toThrow('changed or expired')
  getTranscript.mockReturnValue({ messages: [] })
  attachment = 'agent-a-view-2'
  clientViews.set('desktop', attachment)
  expect(source()).toBeUndefined()
  expect(() => runtime.currentToolResultAction({}, request)).toThrow('changed or expired')
  await expect(runtime.selectedAgentResultSource({}, 'desktop', { ...value, props: { ...value.props, session_id: 'different-session' } }, abort)).resolves.toBeUndefined()
})

it('anchors a selected Agent native group once and restores paired rows when expanded',()=>{
  const details = {
    taskId:'agent',name:'Worker',status:'completed',canInput:true,canMessage:false,truncated:false,
    messages:[
      {uuid:'note',role:'assistant' as const,text:'Earlier note',renderText:'Earlier note'},
      {uuid:'call',role:'assistant' as const,text:'Read',toolUse:{id:'native-read',running:false,resultUuid:'result'}},
      {uuid:'result',role:'user' as const,text:'Read 2 lines',toolResult:{toolUseId:'native-read',assistantUuid:'call',tool:'Read',isErrored:false}},
    ],
  }
  const group={id:'group',revision:'r1',anchorIds:[],members:[{toolUseId:'native-read',revision:'m1'}],
    usesEngine:true,isActive:false,initialized:true,isExpanded:false}
  const closed=selectClaudeAgentTranscriptRows(details,'session',[group])
  expect(closed.map(row=>[row.component,row.messageId])).toEqual([['AssistantMessage','note'],['ToolGroup','call']])
  const expanded=selectClaudeAgentTranscriptRows(details,'session',[{...group,isExpanded:true}])
  expect(expanded.map(row=>[row.component,row.messageId,row.producerRevision])).toEqual([
    ['AssistantMessage','note',undefined],['ToolGroup','call',undefined],['ToolUse','call','m1'],['ToolResult','result','m1'],
  ])
  const foreign={...group,members:[{toolUseId:'elsewhere',revision:'m1'}]}
  expect(selectClaudeAgentTranscriptRows(details,'session',[foreign]).map(row=>row.component)).toEqual(['AssistantMessage','ToolUse','ToolResult'])
})

it('keeps mixed history and hides virtual tool calls', async () => {
  const f = fixture()
  const tool = { type:'tool_use', id:'agent_call', name:'Bash', input:{ command:'pwd' } }
  f.saved.mockResolvedValue([
    { uuid:'mixed', type:'assistant', message:{ content:[{type:'text',text:'Plan'},tool] } },
    { uuid:'virtual', type:'assistant', isVirtual:true, message:{ content:[tool] } },
  ])
  const details=ClaudeNativeTaskResultSchema.parse(await f.request('inspect')).details!
  expect(details.messages.find(row=>row.uuid==='mixed')).toMatchObject({text:'Plan\nBash'})
  expect(details.messages.some(row=>row.uuid==='virtual')).toBe(false)
  expect(selectClaudeAgentTranscriptRows(details,'session').filter(row=>row.component==='ToolUse')).toMatchObject([
    { uuid: 'agent_call', assistantUuid: 'mixed', blockIndex: 1 },
  ])
})

it('projects the original worker compact boundary and summary without person-message hooks', async () => {
  const f = fixture()
  f.saved.mockResolvedValue([
    { uuid: 'worker-boundary', type: 'system', subtype: 'compact_boundary', timestamp: '2026-11-21T00:30:00.000Z' },
    { uuid: 'worker-summary', type: 'user', isCompactSummary: true, message: { content: 'Saved worker summary' }, timestamp: '2026-11-21T00:30:00.000Z' },
    { uuid: 'hidden-row', type: 'user', isMeta: true, message: { content: 'Unrelated model context' } },
  ])
  const result = ClaudeNativeTaskResultSchema.parse(await f.request('inspect')).details!
  expect(result.messages.map(({ uuid, role }) => [uuid, role])).toEqual([
    ['worker-boundary', 'system'], ['worker-summary', 'system'], ['live', 'assistant'],
  ])
  expect(result.messages[1]).toEqual({ uuid: 'worker-summary', role: 'system', compaction: 'summary', text: 'Saved worker summary' })
  expect(selectClaudeAgentTranscriptRows(result, 'session').map(row => row.uuid)).toEqual(['live'])
})

it('keeps completed ancestors of the selected Agent and refuses stale or unrelated breadcrumb targets', async () => {
  const f = fixture()
  f.tasks[0].parentAgentId = 'registry-parent'
  const parent = { id: 'registry-parent', agentId: 'parent', type: 'local_agent', status: 'completed', description: 'Completed parent' }
  f.tasks.push(parent, { ...parent, id: 'registry-other', agentId: 'other' })
  f.nativeState.viewingAgentTaskId = 'registry-a'
  const source = { taskId: 'agent-a', revision: 3 }
  expect(ClaudeNativeTaskResultSchema.parse(await f.request('inspect')).details?.ancestors).toEqual([{ taskId: 'parent', name: 'Completed parent' }])
  expect((await f.request('inspect', 'other')).details.ancestors).toBeUndefined()
  await expect(f.request('foreground', 'parent', vi.fn(), '', { ...source, revision: 2 })).rejects.toThrow('breadcrumb expired')
  await expect(f.request('foreground', 'other', vi.fn(), '', source)).rejects.toThrow('breadcrumb expired')
  f.tasks[1].evictAfter = 0
  await expect(f.request('foreground', 'parent', vi.fn(), '', source)).rejects.toThrow('breadcrumb expired')
  expect(f.show).not.toHaveBeenCalled()
  f.tasks[1].evictAfter = 100
  expect(await f.request('foreground', 'parent', vi.fn(), '', source)).toEqual({ view: { taskId: 'parent' } })
  expect(f.show).toHaveBeenCalledExactlyOnceWith({ agentId: 'parent' })
  await expect(f.request('foreground', 'parent', vi.fn(), '', source)).rejects.toThrow('breadcrumb expired')
})

it('refuses a reply when its native session expires during transcript loading', async () => {
  const f = fixture(); let calls = 0
  await expect(f.request('inspect', 'agent-a', () => { if (++calls > 1) throw new Error('Session changed') })).rejects.toThrow('Session changed')
})

it('uses the original permission-aware runner and confirms only its structured send result', async () => {
  const f = fixture(); expect(await f.request('send')).toEqual({ sent: true })
  expect(f.runner.mock.calls[0][0]).toEqual(expect.objectContaining({ name: 'SendMessage', input: { to: 'agent-a', message: 'User instruction' } }))
  expect(f.runner.mock.calls[0][2]).toBe(f.canUseTool)
  expect(f.message).toHaveBeenCalledWith(expect.objectContaining({ isVirtual: true }))
  expect(f.stop).not.toHaveBeenCalled()
})
it('preserves native messaging refusal and refuses empty, oversized or unavailable sends', async () => {
  const f = fixture(); f.refuse(); await expect(f.request('send')).rejects.toThrow('Native refusal')
  f.runner.mockClear(); await expect(f.request('send', 'agent-a', vi.fn(), ' ')).rejects.toThrow('1 to 16384')
  await expect(f.request('send', 'agent-a', vi.fn(), 'x'.repeat(16385))).rejects.toThrow('1 to 16384')
  f.tools.length = 0; await expect(f.request('send')).rejects.toThrow('not available')
  expect(f.runner).not.toHaveBeenCalled()
})

it('retains received coordinator instructions and live transcript order across overlapping saved rows', async () => {
  const f = fixture()
  const first = { uuid: 'first', type: 'user', message: { content: 'Initial task' } }
  const instruction = { uuid: 'instruction', type: 'user', isMeta: true, origin: { kind: 'coordinator' }, message: { content: 'Sent instruction' } }
  const reply = { uuid: 'reply', type: 'assistant', message: { content: [{ type: 'text', text: 'Agent reply' }] } }
  f.saved.mockResolvedValue([reply, first])
  f.registry.getTranscript.mockReturnValue({ messages: [first, instruction, reply] } as ReturnType<typeof f.registry.getTranscript>)
  expect((await f.request('inspect')).details.messages.map((message: { text: string }) => message.text)).toEqual(['Initial task', 'Sent instruction', 'Agent reply'])
})

it('orders saved-only coordinator messages by native timestamps between live prompt and reply', async () => {
  const f = fixture()
  const first = { uuid: 'first', type: 'user', timestamp: '2026-10-18T12:00:00Z', message: { content: 'Initial task' } }
  const instruction = { uuid: 'instruction', type: 'user', timestamp: '2026-10-18T12:00:01Z', isMeta: true, origin: { kind: 'coordinator' }, message: { content: 'Sent instruction' } }
  const reply = { uuid: 'reply', type: 'assistant', timestamp: '2026-10-18T12:00:02Z', message: { content: [{ type: 'text', text: 'Agent reply' }] } }
  f.saved.mockResolvedValue([instruction])
  f.registry.getTranscript.mockReturnValue({ messages: [first, reply] } as ReturnType<typeof f.registry.getTranscript>)
  expect((await f.request('inspect')).details.messages.map((message: { text: string }) => message.text)).toEqual(['Initial task', 'Sent instruction', 'Agent reply'])
})

it('uses a teammate name only for a live record and keeps ended opaque identities exact', async () => {
  const f = fixture(); Object.assign(f.tasks[0], { type: 'in_process_teammate', identity: { agentName: 'worker' } })
  await f.request('send'); expect(f.runner.mock.calls[0][0]).toEqual(expect.objectContaining({ input: { to: 'worker', message: 'User instruction' } }))
  f.tasks[0].status = 'completed'; f.runner.mockClear()
  await f.request('send'); expect(f.runner.mock.calls[0][0]).toEqual(expect.objectContaining({ input: { to: 'agent-a', message: 'User instruction' } }))
})
it('keeps the native teammate name distinct from the task description across its lifetime', async () => {
  const f = fixture()
  expect(ClaudeNativeTaskResultSchema.parse(await f.request('inspect')).details?.teammateName).toBeUndefined()
  Object.assign(f.tasks[0], { type: 'in_process_teammate', identity: { agentName: 'release-reviewer' } })
  expect(ClaudeNativeTaskResultSchema.parse(await f.request('inspect')).details).toMatchObject({
    name: 'Worker', teammateName: 'release-reviewer', taskId: 'agent-a',
  })
  f.tasks[0].status = 'killed'
  expect(ClaudeNativeTaskResultSchema.parse(await f.request('inspect')).details?.teammateName).toBe('release-reviewer')
})

it('advertises focused input for a running teammate without using the local Agent queue', async () => {
  const f = fixture()
  Object.assign(f.tasks[0], { type: 'in_process_teammate', status: 'running', identity: { agentName: 'worker' } })
  expect(ClaudeNativeTaskResultSchema.parse(await f.request('inspect')).details).toMatchObject({ canInput: false, canFocusInput: true, canMessage: true })
  await expect(f.request('input')).rejects.toThrow('cannot accept user input')
  expect(f.queue).not.toHaveBeenCalled()
  expect(f.runner).not.toHaveBeenCalled()
  f.tasks[0].status = 'killed'
  expect((await f.request('inspect')).details).toMatchObject({ canInput: false, canFocusInput: false })
})

it('advertises the pane destination without claiming the selected-view input can reach it', async () => {
  const f = fixture()
  Object.assign(f.tasks[0], { type: 'in_process_teammate', identity: { agentName: 'worker' }, paneTeardown: vi.fn() })
  expect(ClaudeNativeTaskResultSchema.parse(await f.request('inspect')).details).toMatchObject({
    canInput: false, canFocusInput: false, canMessage: true, externalPane: true,
  })
  await expect(f.request('send')).resolves.toEqual({ sent: true })
})

it('uses the live running-teammate display rows without duplicating the journal echoes', async () => {
  const f = fixture()
  Object.assign(f.tasks[0], { type: 'in_process_teammate', status: 'running' })
  const input = { type: 'user', origin: { kind: 'human' }, message: { content: 'Same instruction twice' } }
  f.saved.mockResolvedValue([{ ...input, uuid: 'journal-input' }])
  f.registry.getTranscript.mockReturnValue({ messages: [{ ...input, uuid: 'live-one' }, { ...input, uuid: 'live-two' }] } as any)
  expect((await f.request('inspect')).details.messages.map((row: { uuid: string }) => row.uuid)).toEqual(['live-one', 'live-two'])
  expect(f.saved).not.toHaveBeenCalled()
  f.registry.getTranscript.mockReturnValue({ messages: [] })
  expect((await f.request('inspect')).details.messages.map((row: { uuid: string }) => row.uuid)).toEqual(['journal-input'])
})

it('refuses an ended teammate address so a reused name cannot receive the old task message', async () => {
  const f = fixture(); Object.assign(f.tasks[0], { type: 'in_process_teammate', agentId: 'worker@team', status: 'completed', identity: { agentName: 'worker' } })
  expect((await f.request('inspect', 'worker@team')).details.canMessage).toBe(false)
  await expect(f.request('send', 'worker@team')).rejects.toThrow('No live teammate')
  expect(f.runner).not.toHaveBeenCalled()
})

it('projects native detail counters with result precedence and completed paused duration', async () => {
  const f = fixture()
  Object.assign(f.tasks[0], { status: 'completed', prompt: 'Original prompt', model: 'native-model', effort: 'high', startTime: 1000, endTime: 5500, totalPausedMs: 500, progress: { tokenCount: 5, toolUseCount: 2 }, result: { totalTokens: 0, totalToolUseCount: 4 } })
  expect((await f.request('inspect')).details.metadata).toEqual(expect.objectContaining({ prompt: 'Original prompt', promptTruncated: false, model: 'native-model', effort: 'high', elapsedMs: 4000, tokenCount: 0, toolUseCount: 4 }))
})
it('bounds original prompts/errors explicitly and omits invalid native numeric details', async () => {
  const f = fixture()
  Object.assign(f.tasks[0], { status: 'failed', prompt: 'p'.repeat(17000), error: 'e'.repeat(17000), startTime: NaN, progress: { tokenCount: -1, toolUseCount: Infinity } })
  const metadata = (await f.request('inspect')).details.metadata
  expect(metadata.prompt).toHaveLength(16384); expect(metadata.error).toHaveLength(16384)
  expect(metadata).toEqual(expect.objectContaining({ promptTruncated: true, errorTruncated: true, elapsedMs: undefined, tokenCount: undefined, toolUseCount: undefined }))
})

it('retains native integer effort budgets in the displayed effort value', async () => {
  const f = fixture(); Object.assign(f.tasks[0], { effort: 2048 })
  expect((await f.request('inspect')).details.metadata.effort).toBe('2048')
})

it('queues human input with native transcript identity without requiring the SendMessage tool', async () => {
  const f = fixture(); f.tools.length = 0
  expect((await f.request('inspect')).details.canInput).toBe(true)
  expect(await f.request('input')).toEqual({ input: { messageId: '12345678-1234-1234-1234-123456789abc', mode: 'queued' } })
  expect(f.pin).toHaveBeenCalledWith('registry-a', f.registry)
  expect(f.append).toHaveBeenCalledWith('registry-a', expect.objectContaining({ origin: { kind: 'human' }, content: 'User instruction' }), f.registry)
  expect(f.queue).toHaveBeenCalledWith('registry-a', 'User instruction', f.registry, { isMeta: true, origin: { kind: 'human' }, shownAs: '12345678-1234-1234-1234-123456789abc' })
  expect(f.runner).not.toHaveBeenCalled(); expect(f.resume).not.toHaveBeenCalled()
})
it('resumes ended Agents with original permission context and preserves native refusal', async () => {
  const f = fixture(); f.tasks[0].status = 'completed'
  expect((await f.request('input')).input.mode).toBe('resumed')
  expect(f.liveGate).toHaveBeenCalledWith(f.messageQueue, f.getMessages)
  expect(f.resume).toHaveBeenCalledWith(expect.objectContaining({ liveTranscript: f.getMessages, agentId: 'registry-a', promptOrigin: { kind: 'human' }, toolUseContext: f.context, canUseTool: f.canUseTool, userInitiated: true }))
  f.setResumeResult({ deniedByPlugin: 'Managed restriction' }); await expect(f.request('input')).rejects.toThrow('Managed restriction')
  expect(f.queue).not.toHaveBeenCalled(); expect(f.raceQueue).not.toHaveBeenCalled()
})
it('queues only original native resume-lock races without retrying unrelated failures', async () => {
  const f = fixture(); f.tasks[0].status = 'completed'; f.resume.mockRejectedValueOnce(new f.ResumeRace('Already resumed'))
  expect((await f.request('input')).input.mode).toBe('queued'); expect(f.raceQueue).toHaveBeenCalledTimes(1)
  f.resume.mockRejectedValueOnce(new Error('Storage failure')); await expect(f.request('input')).rejects.toThrow('Storage failure')
  expect(f.raceQueue).toHaveBeenCalledTimes(1)
})
it('deduplicates native human envelopes against visible live human messages and retains saved-only input', async () => {
  const f = fixture()
  f.saved.mockResolvedValue([{ uuid: 'meta', type: 'user', isMeta: true, origin: { kind: 'human' }, message: { content: 'Native envelope: Typed reply' } }])
  f.registry.getTranscript.mockReturnValue({ messages: [{ uuid: 'visible', type: 'user', origin: { kind: 'human' }, message: { content: 'Typed reply' } }] } as any)
  expect((await f.request('inspect')).details.messages).toEqual([{ uuid: 'visible', role: 'user', text: 'Typed reply', renderText: 'Typed reply', origin: { kind: 'composer' } }])
  f.registry.getTranscript.mockReturnValue({ messages: [] })
  expect((await f.request('inspect')).details.messages).toEqual([{ uuid: 'meta', role: 'user', text: 'Native envelope: Typed reply' }])
})

it('refuses ended input before native transcript writes when its live queue context is unavailable', async () => {
  const f = fixture(); f.tasks[0].status = 'completed'
  Object.assign(f.context, { messageQueue: undefined })
  await expect(f.request('input')).rejects.toThrow('Native live transcript context is unavailable')
  expect(f.pin).not.toHaveBeenCalled(); expect(f.append).not.toHaveBeenCalled(); expect(f.resume).not.toHaveBeenCalled()
})

it('uses original native view selection and returns only after exact registry selection', async () => {
  const f = fixture()
  expect(await f.request('foreground')).toEqual({ view: { taskId: 'agent-a' } })
  expect(f.show).toHaveBeenCalledWith({ agentId: 'agent-a' }); expect(f.nativeState.viewingAgentTaskId).toBe('registry-a')
  expect(await f.request('background', 'agent-a', vi.fn(), '', { taskId: 'agent-a', revision: 3 })).toEqual({ view: { taskId: null } })
  expect(f.show).toHaveBeenLastCalledWith({}); expect(f.nativeState.viewingAgentTaskId).toBeUndefined()
})
it('reports the original selection refusals and still rejects moved and foreign views', async () => {
  const f = fixture()
  for (const [outcome, message] of [
    ['unknown', 'no longer lists this Agent'], ['hidden', 'does not show this Agent'],
    ['ended', 'This Agent has ended'], ['moved', 'view moved while Claude was opening'],
    ['elsewhere', 'transcript is in another session'],
  ] as const) {
    f.show.mockResolvedValueOnce(outcome)
    await expect(f.request('foreground')).rejects.toThrow(message)
  }
  f.show.mockResolvedValueOnce('shown'); await expect(f.request('foreground')).rejects.toThrow('moved')
  f.show.mockClear()
  f.nativeState.viewingAgentTaskId = 'registry-a'
  await expect(f.request('background', 'other-agent', vi.fn(), '', { taskId: 'other-agent', revision: 3 })).rejects.toThrow('view changed')
  expect(f.show).not.toHaveBeenCalled()
})

it('returns from a retired native view safely but refuses empty task identity', async () => {
  const f = fixture(); f.nativeState.viewingAgentTaskId = 'retired-task'
  await expect(f.request('background', '')).rejects.toThrow('Invalid native task operation')
  expect(f.show).not.toHaveBeenCalled()
  const source = { taskId: 'retired-task', revision: 3 }
  expect(await f.request('background', source.taskId, vi.fn(), '', source)).toEqual({ view: { taskId: null } })
  expect(await f.request('background', '@main-view')).toEqual({ view: { taskId: null } })
})

it('never retires commands for a delayed return from an older selection of the same Agent', async () => {
  const f = fixture()
  f.nativeState.viewingAgentTaskId = 'registry-a'
  const source = { taskId: 'agent-a', revision: 3 }
  f.changeSelectionRevision(5)
  await expect(f.request('background', source.taskId, vi.fn(), '', source)).rejects.toThrow('view changed')
  await expect(f.request('background', '@main-view')).rejects.toThrow('view changed')
  expect(f.retireCommands).not.toHaveBeenCalled()
  expect(f.show).not.toHaveBeenCalled()

  f.retireCommands.mockImplementationOnce(async () => f.changeSelectionRevision(7))
  await expect(f.request('background', source.taskId, vi.fn(), '', { ...source, revision: 5 })).rejects.toThrow('view changed')
  expect(f.show).not.toHaveBeenCalled()
  expect(f.nativeState.viewingAgentTaskId).toBe('registry-a')
})

it('keeps Workflow identity and stop native without admitting Agent-only operations', async () => {
 const f=fixture(), task={id:'workflow-a',agentId:'not-an-agent',type:'local_workflow',status:'running',description:'Review release notes',stoppedByUser:false}
 f.tasks.push(task)
 f.stop.mockImplementationOnce(async () => { task.stoppedByUser = true })
 const result=await f.request('inspect','workflow-a')
 expect(result.details).toMatchObject({taskId:'workflow-a',name:'Review release notes',status:'running',canInput:false,canMessage:false,workflow:{agentCount:0,phaseCount:0},messages:[]})
 expect(f.saved).not.toHaveBeenCalled();expect(f.registry.getTranscript).not.toHaveBeenCalled()
 for(const operation of ['foreground','send','input'])await expect(f.request(operation,'workflow-a')).rejects.toThrow('inspection and native stop only')
 expect(await f.request('stop','workflow-a')).toEqual({stopped:true});expect(f.stop).toHaveBeenCalledWith('workflow-a',expect.objectContaining({taskRegistry:f.registry,source:'user'}))
 expect(f.show).not.toHaveBeenCalled();expect(f.runner).not.toHaveBeenCalled()
})

it('previews original Workflow phase/worker progress and terminal output without rewriting native state', () => {
 const project=vm.runInNewContext(claudeTerminalTaskRuntime+';nativeWorkflowProgress')
 const task={workflowProgress:[{type:'workflow_phase',index:1,title:'Review',kind:'parallel'},{type:'workflow_agent',index:1,label:'Release reviewer',phaseIndex:1,state:'done',resultPreview:'Worker result',tokens:12}],logs:['Review finished'],result:{review:'ready'}}
 const before=JSON.stringify(task),result=project({},task)
 expect(result).toMatchObject({progress:task.workflowProgress,logs:task.logs,output:'{"review":"ready"}',outputUnavailable:false,truncated:false})
 expect(JSON.stringify(task)).toBe(before)
})
it('uses original Workflow withholding sanitizers and bounds previews explicitly', () => {
 const project=vm.runInNewContext(claudeTerminalTaskRuntime+';nativeWorkflowProgress'),sanitize=vi.fn(()=>[{type:'workflow_phase',index:1,title:'phase 1'}]),filter=vi.fn((event:any)=>event.type!=='workflow_log')
 const hidden={workflowProgress:[{type:'workflow_phase',index:1,title:'Private phase'},{type:'workflow_log',message:'Private log'}],logs:['Private log'],withholdScriptFromSdkEvents:true}
 expect(project({workflowTasks:{$ar:sanitize,mAn:filter}},hidden)).toMatchObject({progress:[{type:'workflow_phase',index:1,title:'phase 1'}],logs:[]})
 expect(sanitize).toHaveBeenCalledWith([hidden.workflowProgress[0]])
 const circular:any={};circular.self=circular
 const bounded=project({},{workflowProgress:Array.from({length:101},(_,index)=>({type:'workflow_agent',index,label:'x'.repeat(10000)})),result:circular})
 expect(bounded.progress).toHaveLength(100);expect(bounded.truncated).toBe(true);expect(bounded.outputUnavailable).toBe(true)
 expect(bounded.progress.reduce((sum:number,event:any)=>sum+(event.label?.length??0),0)).toBeLessThanOrEqual(65536)
})

function workflowWorkerFixture() {
 const event={type:'workflow_agent',index:1,label:'Reviewer',agentId:'worker-a',state:'start'},controller=new AbortController()
 const task={id:'workflow-a',type:'local_workflow',status:'running',workflowRunId:'run-a',workflowProgress:[event],agentControllers:new Map([['worker-a',controller]])}
 const registry={all:()=>({[task.id]:task})},skip=vi.fn(()=>true),retry=vi.fn(()=>true)
 const n={workflowTasks:{_ot:skip,Sot:retry}},binding={toolContext:()=>({taskRegistry:registry})}
 const run=vm.runInNewContext(claudeTerminalTaskRuntime+';({control:nativeTaskControl,progress:nativeWorkflowProgress})',{createHash,randomUUID})
 const token=()=>run.progress(n,task).progress[0].controlToken
 const request=(operation:string,value=token())=>run.control(n,binding,{task_id:task.id,operation,worker:{agentId:event.agentId,token:value}},new AbortController(),()=>{})
 return {event,controller,task,registry,skip,retry,token,request}
}
it('dispatches native Workflow worker IDs and refuses controller capabilities after abort/replacement', async () => {
 const f=workflowWorkerFixture(),old=f.token()
 expect(old).toMatch(/^[a-f0-9]{64}$/);expect(f.token()).toBe(old)
 expect(await f.request('retry_worker',old)).toEqual({worker:{agentId:'worker-a',operation:'retry_worker',accepted:true}})
 expect(f.retry).toHaveBeenCalledExactlyOnceWith('workflow-a','worker-a',f.registry)
 f.controller.abort();await expect(f.request('skip_worker',old)).rejects.toThrow('changed or expired')
 f.task.agentControllers.set('worker-a',new AbortController());expect(f.token()).not.toBe(old)
 await expect(f.request('skip_worker',old)).rejects.toThrow('changed or expired')
 expect(await f.request('skip_worker')).toMatchObject({worker:{accepted:true,operation:'skip_worker'}})
 expect(f.skip).toHaveBeenCalledExactlyOnceWith('workflow-a','worker-a',f.registry)
})
it('withdraws Workflow worker controls at terminal states and never invents native acknowledgement', async () => {
 const f=workflowWorkerFixture();f.retry.mockReturnValue(false)
 await expect(f.request('retry_worker')).rejects.toThrow('action refused')
 f.event.state='done';expect(f.token()).toBeUndefined()
 f.event.state='start';f.task.status='completed';expect(f.token()).toBeUndefined()
 await expect(f.request('skip_worker','0'.repeat(64))).rejects.toThrow('changed or expired')
 expect(f.skip).not.toHaveBeenCalled()
})

it('uses native pause acknowledgement and original loop settlement for Workflow controls', async () => {
 const f=fixture();f.tasks.push({id:'workflow-a',agentId:'not-an-agent',type:'local_workflow',status:'running',description:'Review'})
 expect(await f.request('pause_workflow','workflow-a')).toEqual({paused:true});expect(f.pause).toHaveBeenCalledWith('workflow-a',f.registry)
 f.pause.mockReturnValue(false);await expect(f.request('pause_workflow','workflow-a')).rejects.toThrow('pause refused')
 const flags=vm.runInNewContext(claudeTerminalTaskRuntime+';nativeWorkflowTaskFlags'),task={id:'workflow-a',status:'completed',scriptPath:'/private/workflow.js',workflowRunId:'run-a'}
 let settled=false;const n={transcriptState:{AE:()=>settled}}
 expect(flags(n,task)).toMatchObject({settled:false,canStop:true,canResume:false})
 task.status='paused';expect(flags(n,task)).toMatchObject({settled:false,canStop:false,canResume:true})
 task.scriptPath='';expect(flags(n,task).canResume).toBe(false);task.scriptPath='/private/workflow.js'
 task.workflowRunId='';expect(flags(n,task).canResume).toBe(false);task.workflowRunId='run-a'
 settled=true;expect(flags(n,task)).toMatchObject({settled:true,canStop:false,canResume:true})
})
it('refuses a settled Workflow before dispatching an old Stop click', async () => {
  const f = fixture()
  f.tasks.push({ id: 'workflow-a', agentId: 'not-an-agent', type: 'local_workflow', status: 'completed', description: 'Review' })
  await expect(f.request('stop', 'workflow-a')).rejects.toThrow('Workflow can no longer be stopped')
  expect(f.stop).not.toHaveBeenCalled()
})

it.each(['running', 'completed'])('requires the native Stop marker on the addressed %s Workflow run', async status => {
  const f = fixture()
  const task = { id: 'workflow-a', agentId: 'not-an-agent', type: 'local_workflow', status, description: 'Review', workflowRunId: 'run-a', stoppedByUser: false }
  f.transcriptState.AE.mockReturnValue(false)
  f.tasks.push(task)
  await expect(f.request('stop', task.id)).rejects.toThrow('Workflow did not confirm Stop')
  f.stop.mockImplementationOnce(async () => {
    const replacement = { ...task, workflowRunId: 'run-b', stoppedByUser: true }
    f.tasks[1] = replacement
  })
  await expect(f.request('stop', task.id)).rejects.toThrow('Workflow did not confirm Stop')
  f.tasks[1] = task
  f.stop.mockImplementationOnce(async () => { task.stoppedByUser = true })
  await expect(f.request('stop', task.id)).resolves.toEqual({ stopped: true })
  expect(f.stop).toHaveBeenLastCalledWith(task.id, expect.objectContaining({ taskRegistry: f.registry, source: 'user' }))
})

it.each([false,true])('resumes an original paused Workflow through its admitted command callback with settled=%s', async settled => {
 const done=vi.fn(),cancel=vi.fn(),task={id:'workflow-a',status:'paused',scriptPath:'/private/workflow.js',workflowRunId:'run-a'},ticket:any={},panel:any={workflowDone:done,cancel,closed:false,done:Promise.resolve()},parentCommands=new Map([['ticket',ticket]]),agentCommandDialogs=new Map([['panel',panel]])
 const nativeParentCommand=vi.fn(async(_n:unknown,request:any)=>request.operation==='prepare'?{kind:'prepared',id:'ticket'}:request.operation==='start'?{kind:'running'}:{kind:'finished',result:{kind:'panel',id:'panel'}})
 const text='Original Bar resume request',command={type:'local-jsx'},n={transcriptState:{AE:()=>settled},workflowTasks:{Bar:()=>text},workflowCommand:{default:command},engine:{Rs:()=>command}},binding={commands:()=>[command],toolContext:()=>({taskRegistry:{get:()=>task}})}
 const resume=vm.runInNewContext(claudeTerminalTaskRuntime+';resumeNativeWorkflow',{clients:new Set(['client']),clientViewCurrent:()=>true,nativeViewFacts:()=>({view:{kind:'main'}}),parentCommands,agentCommandDialogs,nativeParentCommand})
 expect(await resume(n,binding,task,new AbortController(),()=>{})).toEqual({resume:{taskId:'workflow-a',runId:'run-a',requested:true}})
 expect(ticket.workflowResumeTaskId).toBe('workflow-a');expect(done).toHaveBeenCalledExactlyOnceWith(text,{shouldQuery:true,display:'system',metaMessages:[text]});expect(cancel).not.toHaveBeenCalled()
 task.status='running';await expect(resume(n,binding,task,new AbortController(),()=>{})).rejects.toThrow('not paused or has no resume source')
 task.status='paused';panel.workflowDone=undefined;await expect(resume(n,binding,task,new AbortController(),()=>{})).rejects.toThrow('callback is unavailable');expect(cancel).toHaveBeenCalledTimes(1)
})


it('projects the original complete report and warning only for the inspected native Agent',async()=>{
 const f=fixture(),report={text:'Complete native report\n<script>literal text</script>',warning:'Original native warning'}
 f.tasks[0]!.handbackReport=report
 const result=await f.request('inspect')
 expect(result.details.handback).toEqual({taskId:'agent-a',...report})
 expect(ClaudeNativeTaskResultSchema.safeParse(result).success).toBe(true)
 expect(ClaudeNativeTaskResultSchema.safeParse({...result,details:{...result.details,handback:{taskId:'foreign',...report}}}).success).toBe(false)
 expect(f.stop).not.toHaveBeenCalled()
})

function mcpFixture() {
  const task = { id: 'registry-mcp', type: 'mcp_task', description: 'Review workspace', status: 'running', serverName: 'workspace', toolName: 'review', mcpTaskId: 'server-task-42', mcpStatus: 'input_required', startTime: 1000, pollIntervalMs: 5000, protocol: 'sep2663', isBackgrounded: true, parked: undefined as boolean | undefined, stoppedByUser: false }
  const registry = {
    all: () => ({ [task.id]: task }),
    get: (id: string): typeof task | undefined => id === task.id ? task : undefined,
  }
  const stop = vi.fn(async () => { task.status = 'killed'; task.stoppedByUser = true })
  const context = { taskRegistry: registry, session: {}, storageV5: {}, setAppState: vi.fn(), getAppState: vi.fn() }
  const runtime = vm.runInNewContext(claudeTerminalTaskRuntime + ';({control:nativeTaskControl,list:nativeMcpTasks})', { Buffer }) as { control: (...args: any[]) => Promise<any>; list: (...args: any[]) => any[] }
  const native = { runtime: { flt: () => undefined }, taskOutputText: { stripVTControlCharacters: (text: string) => text }, taskControls: { gAe: stop } }
  const request = (operation: string, id = task.id, current: () => void = vi.fn()) => runtime.control(native, {toolContext: () => context}, {operation,task_id:id}, new AbortController(), current)
  return { task, registry, context, stop, request, list: () => runtime.list(native,registry) }
}
it('keeps MCP registry/server identities and input-required details separate from Agent input', async () => {
  const f=mcpFixture(), value=await f.request('inspect')
  expect(ClaudeNativeTaskResultSchema.parse(value).details).toMatchObject({taskId:'registry-mcp',canInput:false,canMessage:false,messages:[],mcp:{serverName:'workspace',toolName:'review',serverTaskId:'server-task-42',status:'input_required',protocol:'sep2663'}})
  expect(f.stop).not.toHaveBeenCalled();expect(f.list()).toHaveLength(1)
  f.task.isBackgrounded=false;expect(f.list()).toEqual([])
  await expect(f.request('inspect')).rejects.toThrow('no longer listed')
})
it('preserves the native parked state and last poll interval through task details and activity', async () => {
  const f = mcpFixture()
  f.task.parked = true
  expect(f.list()[0].mcp).toMatchObject({ parked: true, status: 'input_required', pollIntervalMs: 5000 })
  expect(ClaudeNativeTaskResultSchema.parse(await f.request('inspect')).details?.mcp)
    .toMatchObject({ parked: true, status: 'input_required', pollIntervalMs: 5000 })

  f.task.parked = false
  expect(f.list()[0].mcp).not.toHaveProperty('parked')
  expect(ClaudeNativeTaskResultSchema.parse(await f.request('inspect')).details?.mcp).not.toHaveProperty('parked')
})
it('uses original MCP user-stop and rejects foreign, pending and Agent-only operations', async () => {
  const f=mcpFixture();expect(await f.request('stop')).toEqual({stopped:true})
  expect(f.stop).toHaveBeenCalledExactlyOnceWith(f.task.id,expect.objectContaining({taskRegistry:f.registry,session:f.context.session,storageV5:f.context.storageV5,source:'user'}))
  f.stop.mockClear()
  f.task.status='running';f.task.stoppedByUser=false
  for(const operation of ['input','send','foreground'])await expect(f.request(operation)).rejects.toThrow('details and Stop only')
  await expect(f.request('stop','foreign')).rejects.toThrow('no longer owned')
  f.task.status='pending';expect(f.list()[0].canStop).toBe(false)
  await expect(f.request('stop')).rejects.toThrow('no longer running');expect(f.stop).not.toHaveBeenCalled()
})
it.each(['completed', 'failed', 'killed without a user marker', 'still running', 'removed', 'replaced'])('does not acknowledge MCP Stop when the native callback resolves but the task is %s', async state => {
  const f = mcpFixture()
  f.stop.mockImplementationOnce(async () => {
    if (state === 'removed') f.registry.get = () => undefined
    else if (state === 'replaced') f.registry.get = () => ({
      ...f.task, mcpTaskId: 'replacement-server-task', status: 'killed', stoppedByUser: true,
    })
    else if (state === 'killed without a user marker') f.task.status = 'killed'
    else if (state !== 'still running') f.task.status = state
  })
  await expect(f.request('stop')).rejects.toThrow('Claude MCP task did not confirm Stop')
})

it('does not acknowledge MCP Stop after native refusal or owner replacement', async () => {
  const f=mcpFixture();f.stop.mockRejectedValueOnce(Error('Native refusal'))
  await expect(f.request('stop')).rejects.toThrow('Native refusal')
  let current=true;f.stop.mockImplementationOnce(async()=>{current=false})
  await expect(f.request('stop',f.task.id,()=>{if(!current)throw Error('Owner replaced')})).rejects.toThrow('Owner replaced')
})


it('lists all remaining original task families without foreground or retired records', () => {
  const list = vm.runInNewContext(claudeTerminalTaskRuntime + ';nativeManagedTasks') as (registry: {all: () => Record<string, unknown>}) => any[]
  const kinds=['remote_agent','dream','auto_mode_scan','local_memory_import','monitor_mcp','monitor_ws']
  const tasks=Object.fromEntries(kinds.map((type,index)=>[type,{id:type,type,status:index%2?'pending':'running',title:'Remote review',description:'Review workspace'}]))
  tasks.foreground={id:'foreground',type:'monitor_ws',status:'running',isBackgrounded:false} as any
  tasks.retired={id:'retired',type:'dream',status:'killed'} as any
  tasks.agent={id:'agent',type:'local_agent',status:'running'} as any
  const result=list({all:()=>tasks})
  expect(result.map(task=>task.nativeTaskType)).toEqual(kinds)
  expect(result[0].name).toBe('Remote review')
  expect(result.map(task=>task.canStop)).toEqual([false,false,true,false,true,false])
  expect(result.every(task=>!('canInput' in task))).toBe(true)
})

function managedFixture(type = 'auto_mode_scan') {
 const task = {id:'managed-a',type,status:'running',isBackgrounded:true}
 const registry = {all:()=>({[task.id]:task}),get:(id:string)=>id===task.id?task:undefined}
 const context = {taskRegistry:registry,session:{id:'native-session'},storageV5:{},setAppState:vi.fn(),getAppState:vi.fn()}
 const stop = vi.fn(async()=>{task.status='killed'})
 const run = vm.runInNewContext(claudeTerminalTaskRuntime+';nativeTaskControl')
 return {task,stop,context,request:(operation='stop',taskId=task.id,current=()=>{})=>run({taskControls:{gAe:stop}}, {toolContext:()=>context}, {task_id:taskId,operation},new AbortController(),current)}
}
it.each(['dream','auto_mode_scan','local_memory_import','monitor_mcp','monitor_ws'])('stops owned %s through the original user handler without Agent controls',async type=>{
 const f=managedFixture(type)
 await expect(f.request('input')).rejects.toThrow('original native task manager')
 await expect(f.request('stop','foreign')).rejects.toThrow('no longer owned')
 expect(f.stop).not.toHaveBeenCalled()
 expect(await f.request()).toEqual({stopped:true})
 expect(f.stop).toHaveBeenCalledExactlyOnceWith(f.task.id,{...f.context,source:'user'})
 expect(f.task.status).toBe('killed')
 await expect(f.request()).rejects.toThrow('cannot be stopped directly')
 expect(f.stop).toHaveBeenCalledOnce()
})
it('preserves remote confirmation, pending and foreground refusal, native errors and late-owner isolation',async()=>{
 const remote=managedFixture('remote_agent');await expect(remote.request()).rejects.toThrow('require confirmation');expect(remote.stop).not.toHaveBeenCalled()
 const f=managedFixture();f.task.status='pending';await expect(f.request()).rejects.toThrow('cannot be stopped directly')
 f.task.status='running';f.task.isBackgrounded=false;await expect(f.request()).rejects.toThrow('cannot be stopped directly');expect(f.stop).not.toHaveBeenCalled()
 f.task.isBackgrounded=true;f.stop.mockRejectedValueOnce(Error('Original Stop refused'));await expect(f.request()).rejects.toThrow('Original Stop refused')
 let current=true;f.stop.mockImplementationOnce(async()=>{current=false})
 await expect(f.request('stop',f.task.id,()=>{if(!current)throw Error('Owner replaced')})).rejects.toThrow('Owner replaced')
})

it('binds background Agent selection, reads and return to the selected worker revision', async () => {
  const {worker, changeSelectionRevision, setOpenDialogs, show} = fixture()
  await expect(worker('view', {job: null})).rejects.toThrow('Native background worker changed')
  await expect(worker('list')).resolves.toMatchObject({agents: [{taskId: 'agent-a', name: 'Worker', status: 'running'}]})
  await expect(worker('view', {session: 'replacement'})).rejects.toThrow('Native background worker changed')
  await expect(worker('inspect')).rejects.toThrow('The native background Agent view changed')
  await expect(worker('foreground', {hasClients: true})).rejects.toThrow('Finish the background prompt')
  setOpenDialogs([{}])
  await expect(worker('foreground')).rejects.toThrow('Finish the background prompt')
  expect(show).not.toHaveBeenCalled()
  setOpenDialogs([])
  await expect(worker('foreground')).resolves.toMatchObject({selection: {sequence: 3, view: {taskId: 'agent-a'}}})
  changeSelectionRevision(4)
  await expect(worker('inspect')).rejects.toThrow('The native background Agent view changed')
  await expect(worker('inspect', {revision: 4})).resolves.toMatchObject({details: {taskId: 'agent-a', messages: [{uuid: 'saved'}, {uuid: 'live'}]}})
  await expect(worker('inspect', {revision: 4, before: 'live'})).resolves.toMatchObject({details: {messages: [{uuid: 'saved'}]}})
  await expect(worker('background')).rejects.toThrow('The native background Agent view changed')
  await expect(worker('background', {revision: 4})).resolves.toMatchObject({selection: {sequence: 4, view: {kind: 'main'}}})
  await expect(worker('inspect', {revision: 4})).rejects.toThrow('The native background Agent view changed')
})

it('withdraws a background Agent when the native task list stops admitting it', async () => {
  const {worker, tasks, show} = fixture()
  await expect(worker('list')).resolves.toMatchObject({agents: [{taskId: 'agent-a'}]})
  tasks[0]!.evictAfter = 0
  await expect(worker('list')).resolves.toMatchObject({agents: []})
  await expect(worker('foreground')).rejects.toThrow('Claude does not show this Agent')
  expect(show).not.toHaveBeenCalled()
})

it('drops a background Agent transcript if its selection changes during a saved read', async () => {
  const {worker, changeSelectionRevision, saved} = fixture()
  await worker('foreground')
  saved.mockImplementationOnce(async () => {
    changeSelectionRevision(4)
    return [{uuid: 'late', type: 'user', message: {content: 'Former selection'}}]
  })
  await expect(worker('inspect')).rejects.toThrow('The native background Agent view changed')
  expect(saved).toHaveBeenCalledOnce()
})

it('sends human text to the attached worker Agent and refuses stale, detached and dialog-bound input', async () => {
  const {worker, changeSelectionRevision, queue, append, setOpenDialogs} = fixture()
  const address = {inputCurrent: () => true, text: '  Review the saved notes.  '}
  await worker('foreground')
  await expect(worker('input', {...address, inputCurrent: undefined})).rejects.toThrow('UI client is detached')
  changeSelectionRevision(4)
  await expect(worker('input', address)).rejects.toThrow('Agent view changed')
  setOpenDialogs([{}])
  await expect(worker('input', {...address, revision: 4})).rejects.toThrow('Respond to the open Claude Code prompt')
  setOpenDialogs([])
  await expect(worker('input', {...address, revision: 4, text: '/config'})).rejects.toThrow('Open the native session')
  await expect(worker('input', {...address, revision: 4, text: 'Hello\u200b'})).resolves.toEqual({kind: 'review', text: 'Hello', removed: 1})
  expect(append).not.toHaveBeenCalled()
  await expect(worker('input', {...address, revision: 4})).resolves.toMatchObject({kind: 'input', previousStatus: 'running', messageId: '12345678-1234-1234-1234-123456789abc'})
  expect(append).toHaveBeenCalledOnce()
  expect(queue).toHaveBeenCalledExactlyOnceWith('registry-a', address.text, expect.anything(), expect.objectContaining({origin: {kind: 'human'}}))
})
