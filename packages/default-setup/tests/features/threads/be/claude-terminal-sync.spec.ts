import { claudeOpus5RefusalRetryNotice } from '#features/code/common/native-notice.ts'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EntityId } from '#generated/services.ts'
import type { ClaudeNativeTerminalOwner } from '#features/code/be/services/claude-code/terminal-owner.ts'
import { createClaudeNativeJournalReader } from '#features/code/be/services/claude-code/terminal-journal.ts'
const fake = vi.hoisted(() => ({
  messages: [] as Record<string, unknown>[],
  thread: { context: {} as Record<string, unknown>, chatState: 'idle' },
  broadcast: vi.fn(),
  // A block is a row with an id of its own, and `blocksOf` is how a writer finds the one it owns. The
  // double names each one after the message and the type it holds, which is unique per message here:
  // every block a native row projects is one of a kind.
  stamp: (messageId: string, blocks: unknown) => (blocks as { type: string }[]).map(block => ({ ...block, id: `${messageId}-${block.type}` })),
}))
vi.mock('#generated/ears.ts', () => ({ write: (id: string) => ({ destroy: () => { const index=fake.messages.findIndex(message=>message.id===id);if(index!==-1)fake.messages.splice(index,1) } }) }))
vi.mock('#generated/events.ts', () => ({ broadcast: fake.broadcast }))
vi.mock('#generated/repository.ts', () => ({ repository: {
  chatQueries: { threadData: () => ({ ...fake.thread, messages: fake.messages }), messageById: (id: string) => fake.messages.find(message => message.id === id), blocksOf: (id: string) => ((fake.messages.find(message => message.id === id)?.blocks ?? []) as { type: string; id: string }[]) },
  threadQueries: { byId: () => fake.thread },
  chatCommands: {
    addMessage: (message: Record<string, unknown>) => { const id = String(fake.messages.length); const row = { ...message, id, ...(message.blocks ? { blocks: fake.stamp(id, message.blocks) } : {}) }; fake.messages.push(row); return row },
    updateMessageState: vi.fn(),
  },
  threadCommands: { update: (_: unknown, updates: Partial<typeof fake.thread>) => { Object.assign(fake.thread, updates) } },
} }))
vi.mock('#features/threads/be/services/chat.ts', () => ({ sendBlockMessage: vi.fn((options: Record<string, unknown>) => { const id = String(fake.messages.length); const row = { ...options, id, ...(options.blocks ? { blocks: fake.stamp(id, options.blocks) } : {}) }; fake.messages.push(row); return { messageId: row.id } }), updateMessageState: vi.fn((id: string, updates: Record<string, unknown>) => { Object.assign(fake.messages.find(message => message.id === id)!, updates) }), // A block is a row, so a sync writes each one by id. The double keeps them on the fake message, replacing
// the one of that type it already holds, which is what the real writer does by passing the row's id
updateMessageBlock: vi.fn((id: string, block: { type: string }) => { const row = fake.messages.find(message => message.id === id)!; const blocks = (row.blocks ??= []) as Array<{ type: string; id?: string }>; const at = blocks.findIndex(held => held.type === block.type); const stored = { ...block, id: `${id}-${block.type}` }; if (at === -1) blocks.push(stored); else blocks[at] = stored; return stored.id }) }))
vi.mock('#features/threads/be/services/threads.ts', () => ({ updateChatState: vi.fn() }))
const readLaunch = async () => undefined
const sessionId = '11111111-1111-1111-1111-111111111111'
let directory: string
beforeEach(async () => {
  vi.resetModules()
  directory = await mkdtemp(join(tmpdir(), 'native-sync-'))
  fake.messages.length = 0; fake.thread.chatState = 'idle'; fake.thread.context = { claudeCode: { sessionId } }; fake.broadcast.mockClear()
})
afterEach(async () => { await rm(directory, { recursive: true, force: true }) })
it.each([
  { label: 'disconnected native owner', override: {}, owner: false, expected: 'paused' },
  { label: 'live owner or handoff', override: {}, owner: true, expected: 'working' },
  { label: 'print conversation', override: { isRunning: true }, owner: false, expected: 'working' },
  { label: 'background continuation', override: { nativeContinuation: { sessionId } }, owner: false, expected: 'working' },
  { label: 'foreign launch', override: { nativeLaunch: { sessionId: 'different', cwd: '/project' } }, owner: false, expected: 'working' },
])('reconciles saved native working status for $label', async ({ override, owner, expected }) => {
  const { reconcileDisconnectedClaudeTerminal } = await import('#features/threads/be/claude-terminal-sync.ts')
  const state = { sessionId, cwd: '/project', nativeLaunch: { sessionId, cwd: '/project' }, chatState: 'working', totalCostUsd: 2, ...override }
  fake.thread.context = { claudeCode: state }; fake.thread.chatState = 'working'
  reconcileDisconnectedClaudeTerminal('thread' as EntityId, () => owner)
  expect(fake.thread.chatState).toBe(expected)
  expect(fake.thread.context.claudeCode).toEqual({ ...state, chatState: expected })
})

it.each([false, true])('persists the final row beyond the batch boundary on exit, damaged row: %s', async damaged => {
  const path = join(directory, sessionId + '.jsonl'), read = createClaudeNativeJournalReader()
  const row = (uuid: string, text: string) => JSON.stringify({ sessionId, uuid, timestamp: '2026-10-20T10:00:00Z', type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } }) + '\n'
  await writeFile(path, row('22222222-2222-2222-2222-222222222222', 'a'.repeat(1300000)) + (damaged ? '{broken\n' : '') + row('33333333-3333-3333-3333-333333333333', 'b'.repeat(1300000)) + row('44444444-4444-4444-4444-444444444444', 'Final native answer'))
  let exited = false, release: (() => Promise<void>) | undefined
  const owner: ClaudeNativeTerminalOwner = {
    uiTransport: { promptHosts: { register: () => () => {}, answers: () => [], detach() {} }, request: async () => { throw new Error('UI is not used in the persistence fixture') }, subscribe: () => () => {} },
    get state() { return { ownerId: 'owned', sessionId, cwd: directory, status: exited ? 'exited' as const : 'live' as const, busy: false, tasks: [] } },
    busy: false, done: Promise.resolve(), output: [], records: [],
    beforeRelease(listener) { release = listener },
    readJournal: () => read([{ sessionId, path }], { final: exited }),
    subscribe: () => () => {}, input: () => false, resize: () => false, close: async () => {}, kill() {},
    submit: async () => { throw new Error('No prompt submission in this fixture') },
    setPermissionMode: async mode => mode, holdQuestionDialog: vi.fn(async () => {}), renderQuestionDialog: vi.fn(async () => { throw new Error('Question rendering is not used in this fixture') }), getQuestionDialogs: vi.fn(async () => []), rejectQuestionDialog: vi.fn(async () => {}), answerQuestionDialog: vi.fn(async () => {}), getPlanDialogs: vi.fn(async () => []), answerPlanDialog: vi.fn(async () => {}), getBashDialogs: vi.fn(async () => []), answerBashDialog: vi.fn(async () => {}), canReplyBackground: false, replyBackground: async () => { throw new Error('Unexpected background reply') }, refreshMcpInput: vi.fn(async () => {}), operateMcpUrl: vi.fn(async () => {}), operateMcpForm: vi.fn(async () => {}), cancelMcpInput: vi.fn(async () => {}), refreshNotice: vi.fn(async () => {}), answerNotice: vi.fn(async () => {}), getWorkflowDialogs: vi.fn(async () => []), answerWorkflowDialog: vi.fn(async () => {}), getGenericToolPermissionDialogs: vi.fn(async () => []), answerGenericToolPermissionDialog: vi.fn(async () => {}), getToolPermissionDialogs: vi.fn(async () => []), answerToolPermissionDialog: vi.fn(async () => {}), getFileDialogs: vi.fn(async () => []), answerFileDialog: vi.fn(async () => {}), controlMcpServer: vi.fn(async () => ({mcpServers:[]})), readAgentHistory: vi.fn(async () => { throw new Error('Agent history is not used in this fixture') }), operateTask: vi.fn(async () => ({ stopped: true })), getMemoryDialog: async () => { throw new Error('Memory is not used in this fixture') }, setAutoMemory: async () => {}, setAutoDream: async () => {}, getMcpStatus: vi.fn(async () => ({mcpServers:[]})), getModels: async () => ({ models: [] }), renameSession: vi.fn(async (title: string) => ({ title, message: 'Renamed' })), setModel: async model => ({selection:model,notice:`Set model to ${model} for this session only`}),
  }
  const { syncClaudeTerminalThread } = await import('#features/threads/be/claude-terminal-sync.ts')
  syncClaudeTerminalThread('thread' as EntityId, owner, () => true, readLaunch)
  expect(release).toBeDefined()
  exited = true; await release!()
  expect(fake.messages, JSON.stringify(fake.thread.context)).not.toEqual([])
  expect(fake.messages.map(message => (message.context as Record<string, unknown>).cliUuid)).toEqual(['22222222-2222-2222-2222-222222222222', '33333333-3333-3333-3333-333333333333', '44444444-4444-4444-4444-444444444444'])
  expect(fake.messages.at(-1)?.text).toBe('Final native answer')
  expect(fake.messages.at(-1)?.context).toMatchObject({claudeTerminalMessage:{timestamp:Date.parse('2026-10-20T10:00:00Z'),order:3}})
  expect(fake.thread.context.claudeCode).toMatchObject(damaged ? { chatState: 'error', sessionError: 'Native transcript contains invalid JSON' } : { chatState: 'paused', sessionError: undefined })
})

it.each(['journal result', 'journal error'])('retires in-flight %s when the pack is unloaded', async outcome => {
  const { disposeClaudeTerminalHistory, syncClaudeTerminalThread } = await import('#features/threads/be/claude-terminal-sync.ts')
  let complete!: (result: Awaited<ReturnType<ClaudeNativeTerminalOwner['readJournal']>>) => void
  let fail!: (error: Error) => void
  const pending = new Promise<Awaited<ReturnType<ClaudeNativeTerminalOwner['readJournal']>>>((resolve, reject) => {
    complete = resolve
    fail = reject
  })
  const current = vi.fn(() => { throw new Error('Pack services are unavailable until the host accepts this runtime') })
  let release!: () => Promise<void>
  const readJournal = vi.fn(() => pending)
  const owner = {
    readJournal, beforeRelease(listener: () => Promise<void>) { release = listener },
  } as unknown as ClaudeNativeTerminalOwner
  syncClaudeTerminalThread('thread' as EntityId, owner, current, readLaunch)

  disposeClaudeTerminalHistory()
  const released = release()
  if (outcome === 'journal result') complete({ entries: [], pending: true, problems: [] })
  else fail(new Error('Terminal closed during the journal read'))
  await expect(released).resolves.toBeUndefined()
  expect(readJournal).toHaveBeenCalledOnce()
  expect(current).not.toHaveBeenCalled()
  expect(fake.messages).toEqual([])
})

it.each([false, true])('retains receipt-bound references when journal arrives before receipt: %s', async journalFirst => {
  const uuid = '55555555-5555-5555-5555-555555555555', otherUuid = '66666666-6666-6666-6666-666666666666'
  const entry = (id: string) => ({ sessionId, row: { sessionId, uuid: id, type: 'user', message: { content: 'Native rewritten text' } } })
  let release!: () => Promise<void>, active = true
  const readJournal = vi.fn(async () => ({ entries: journalFirst ? [entry(uuid), entry(otherUuid)] : [], pending: false, problems: [] }))
  const owner = { holdQuestionDialog: vi.fn(async () => {}), renderQuestionDialog: vi.fn(async () => { throw new Error('Question rendering is not used in this fixture') }), getQuestionDialogs: vi.fn(async () => []), answerQuestionDialog: vi.fn(async () => {}), getPlanDialogs: vi.fn(async () => []), answerPlanDialog: vi.fn(async () => {}), getBashDialogs: vi.fn(async () => []), answerBashDialog: vi.fn(async () => {}), refreshMcpInput: vi.fn(async () => {}), operateMcpUrl: vi.fn(async () => {}), operateMcpForm: vi.fn(async () => {}), cancelMcpInput: vi.fn(async () => {}), refreshNotice: vi.fn(async () => {}), answerNotice: vi.fn(async () => {}), getWorkflowDialogs: vi.fn(async () => []), answerWorkflowDialog: vi.fn(async () => {}), getGenericToolPermissionDialogs: vi.fn(async () => []), answerGenericToolPermissionDialog: vi.fn(async () => {}), getToolPermissionDialogs: vi.fn(async () => []), answerToolPermissionDialog: vi.fn(async () => {}), getFileDialogs: vi.fn(async () => []), state: { ownerId: 'owner', sessionId, status: 'live', tasks: [] }, busy: false,
    readJournal, beforeRelease(listener: () => Promise<void>) { release = listener } } as unknown as ClaudeNativeTerminalOwner
  const { syncClaudeTerminalThread } = await import('#features/threads/be/claude-terminal-sync.ts')
  const history = syncClaudeTerminalThread('thread' as EntityId, owner, () => active, readLaunch)
  await vi.waitFor(() => expect(readJournal).toHaveBeenCalled())
  // Allow the first journal batch to be persisted before attaching the receipt.
  await Promise.resolve()
  const references = { images: [{ name: 'original.png', url: 'media://message/original.png' }], files: [{ name: 'source.ts', path: '/project/source.ts', typeLabel: 'TypeScript', isImage: false }] }
  history.acceptSubmission({ sessionId, uuid, text: 'Native rewritten text' }, references)
  references.images[0].name = 'mutated later'
  readJournal.mockResolvedValue({ entries: [entry(uuid), entry(otherUuid)], pending: false, problems: [] })
  await release()
  expect(fake.messages).toHaveLength(2)
  expect(fake.messages[0]).toMatchObject({ text: 'Native rewritten text', references: { images: [{ name: 'original.png' }], files: [{ name: 'source.ts' }] } })
  expect(fake.messages[1].references).toBeUndefined()
  active = false
  history.acceptSubmission({ sessionId, uuid, text: '' }, { images: [{ name: 'stale', url: 'media://stale/x' }] })
  expect((fake.messages[0].references as typeof references).images[0].name).toBe('original.png')
})

it.each([true, false])('joins native task status only to its structured Agent record, matching identity: %s', async matching => {
  const uuid = '77777777-7777-7777-7777-777777777777', agentId = 'native-agent'
  const assistant = { sessionId, row: { sessionId, uuid, type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-tool', name: 'Agent', input: {} }, { type: 'tool_use', id: 'other-tool', name: 'Read', input: {} }] } } }
  const result = { sessionId, row: { sessionId, uuid: '88888888-8888-8888-8888-888888888888', type: 'user', sourceToolAssistantUUID: matching ? uuid : 'foreign', toolUseResult: { agentId }, message: { content: [{ type: 'tool_result', tool_use_id: 'agent-tool', content: 'Launched' }] } } }
  let release!: () => Promise<void>
  const tasks = [{ id: agentId, name: 'worker', status: 'running', statusText: 'Native progress' }]
  const owner = { holdQuestionDialog: vi.fn(async () => {}), renderQuestionDialog: vi.fn(async () => { throw new Error('Question rendering is not used in this fixture') }), getQuestionDialogs: vi.fn(async () => []), answerQuestionDialog: vi.fn(async () => {}), getPlanDialogs: vi.fn(async () => []), answerPlanDialog: vi.fn(async () => {}), getBashDialogs: vi.fn(async () => []), answerBashDialog: vi.fn(async () => {}), refreshMcpInput: vi.fn(async () => {}), operateMcpUrl: vi.fn(async () => {}), operateMcpForm: vi.fn(async () => {}), cancelMcpInput: vi.fn(async () => {}), refreshNotice: vi.fn(async () => {}), answerNotice: vi.fn(async () => {}), getWorkflowDialogs: vi.fn(async () => []), answerWorkflowDialog: vi.fn(async () => {}), getGenericToolPermissionDialogs: vi.fn(async () => []), answerGenericToolPermissionDialog: vi.fn(async () => {}), getToolPermissionDialogs: vi.fn(async () => []), answerToolPermissionDialog: vi.fn(async () => {}), getFileDialogs: vi.fn(async () => []), state: { ownerId: 'owner', sessionId, status: 'live', tasks }, busy: false,
    readJournal: vi.fn(async () => ({ entries: [assistant, result], pending: false, problems: [] })),
    beforeRelease(listener: () => Promise<void>) { release = listener } } as unknown as ClaudeNativeTerminalOwner
  const { syncClaudeTerminalThread } = await import('#features/threads/be/claude-terminal-sync.ts')
  syncClaudeTerminalThread('thread' as EntityId, owner, () => true, readLaunch)
  const entries = () => (fake.messages[0]!.blocks as { props: { entries: { nativeAgent?: unknown }[] } }[])[0].props.entries
  try {
    await vi.waitFor(() => expect(fake.messages).toHaveLength(1))
    expect(entries()[0].nativeAgent).toEqual(matching ? { ...tasks[0], ownerId: 'owner', sessionId } : undefined)
    expect(entries()[1].nativeAgent).toBeUndefined()
    tasks[0] = { ...tasks[0], status: 'completed', statusText: 'Finished' }
    await vi.waitFor(() => expect(entries()[0].nativeAgent).toEqual(matching ? { ...tasks[0], ownerId: 'owner', sessionId } : undefined))
    tasks.length = 0
    await vi.waitFor(() => expect(entries()[0].nativeAgent).toBeUndefined())
  } finally { await release() }
})

it.each(['Read', 'Bash', 'ExitPlanMode', 'Workflow', 'WebFetch', 'Skill'] as const)('retires %s approval on native payload replacement and exit without duplication', async toolName => {
  let release!: () => Promise<void>
  const dialog = { id: 'dialog-1', revision: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', sessionId, requestId: 'tool-read', toolName: 'Read' as const,
    title: 'Read file', question: 'Allow this read?', input: { file_path: '/outside/fixture.txt' } }
  const bashDialog = { id: dialog.id, revision: dialog.revision, sessionId, requestId: 'tool-bash', toolName: 'Bash' as const, command: 'printf original', cwd: '/workspace', input: { command: 'printf original' } }
  const planDialog = { id: dialog.id, revision: dialog.revision, sessionId, requestId: 'tool-plan', toolName: 'ExitPlanMode' as const, input: {}, presentation: { plan: '# Original plan', empty: false, withheld: false, choices: [] } }
  const workflowDialog = { id: dialog.id, revision: dialog.revision, sessionId, requestId: 'tool-workflow', toolName: 'Workflow' as const, input: { script: 'original' }, presentation: { token: 'a'.repeat(64), ready: true, withheld: false, script: 'original', choices: [] } }
  const toolDialog = { id: dialog.id, revision: dialog.revision, sessionId, requestId: 'tool-permission', toolName: toolName === 'Skill' ? 'Skill' as const : 'WebFetch' as const, input: { url: 'https://example.invalid/notes' }, presentation: { title: 'Original tool permission', details: [{ label: 'Target', value: 'Original preview' }], ready: true, token: 'a'.repeat(64), choices: [] } }
  const getToolPermissionDialogs = vi.fn(async () => toolName === 'Skill' || toolName === 'WebFetch' ? [toolDialog] : [])
  const getWorkflowDialogs = vi.fn(async () => toolName === 'Workflow' ? [workflowDialog] : [])
  const getPlanDialogs = vi.fn(async () => toolName === 'ExitPlanMode' ? [planDialog] : [])
  const getFileDialogs = vi.fn(async () => toolName === 'Read' ? [dialog] : [])
  const getBashDialogs = vi.fn(async () => toolName === 'Bash' ? [bashDialog] : [])
  const owner = { holdQuestionDialog: vi.fn(async () => {}), renderQuestionDialog: vi.fn(async () => { throw new Error('Question rendering is not used in this fixture') }), getQuestionDialogs: vi.fn(async () => []), getPlanDialogs, answerPlanDialog: vi.fn(async () => {}), getBashDialogs, answerBashDialog: vi.fn(async () => {}), refreshMcpInput: vi.fn(async () => {}), operateMcpUrl: vi.fn(async () => {}), operateMcpForm: vi.fn(async () => {}), cancelMcpInput: vi.fn(async () => {}), refreshNotice: vi.fn(async () => {}), answerNotice: vi.fn(async () => {}), getGenericToolPermissionDialogs: vi.fn(async () => []), answerGenericToolPermissionDialog: vi.fn(async () => {}), getToolPermissionDialogs, answerToolPermissionDialog: vi.fn(async () => {}), getWorkflowDialogs, getFileDialogs, state: { ownerId: 'owner', sessionId, status: 'live', tasks: [] }, busy: true,
    readJournal: vi.fn(async () => ({ entries: [], pending: false, problems: [] })),
    beforeRelease(listener: () => Promise<void>) { release = listener } } as unknown as ClaudeNativeTerminalOwner
  const { syncClaudeTerminalThread } = await import('#features/threads/be/claude-terminal-sync.ts')
  syncClaudeTerminalThread('thread' as EntityId, owner, () => true, readLaunch)
  await vi.waitFor(() => expect(fake.messages).toHaveLength(1))
  expect(fake.thread.context.claudeCode).toMatchObject({ chatState: 'paused', pendingControlRequest: { nativeTerminal: { ownerId: 'owner', revision: dialog.revision } } })
  await vi.waitFor(() => expect(getFileDialogs.mock.calls.length).toBeGreaterThan(1))
  expect(fake.messages).toHaveLength(1)
  dialog.revision = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  bashDialog.revision = dialog.revision
  planDialog.revision = dialog.revision
  workflowDialog.revision = dialog.revision
  toolDialog.revision = dialog.revision
  await vi.waitFor(() => expect(fake.messages).toHaveLength(2))
  expect(fake.messages[0]).toMatchObject({ blockResponse: { cancelled: true } })
  getToolPermissionDialogs.mockResolvedValue([])
  getWorkflowDialogs.mockResolvedValue([])
  getFileDialogs.mockResolvedValue([])
  getBashDialogs.mockResolvedValue([])
  getPlanDialogs.mockResolvedValue([])
  await release()
  expect(fake.messages[1]).toMatchObject({ blockResponse: { cancelled: true } })
  expect(fake.thread.context.claudeCode).toMatchObject({ pendingControlRequest: undefined })
})

it('refreshes native file readiness and permission scope without replacing the pending approval', async () => {
  let release!: () => Promise<void>
  const approval = { ready: false, token: 'a'.repeat(64), choices: [{ value: 'yes', label: 'Yes', decision: 'allow' as const, feedback: true }] }
  const dialog = { id: 'file-dialog', revision: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', sessionId, requestId: 'file-write', toolName: 'Write' as const,
    title: 'Write file', question: 'Allow?', input: { file_path: '/workspace/file.txt', content: 'original' }, approval }
  const owner = { state: { ownerId: 'owner', sessionId, status: 'live', tasks: [] }, busy: true,
    refreshMcpInput: vi.fn(async () => {}), operateMcpUrl: vi.fn(async () => {}), operateMcpForm: vi.fn(async () => {}), cancelMcpInput: vi.fn(async () => {}), refreshNotice: vi.fn(async () => {}), answerNotice: vi.fn(async () => {}), getWorkflowDialogs: vi.fn(async () => []), answerWorkflowDialog: vi.fn(async () => {}), getGenericToolPermissionDialogs: vi.fn(async () => []), answerGenericToolPermissionDialog: vi.fn(async () => {}), getToolPermissionDialogs: vi.fn(async () => []), answerToolPermissionDialog: vi.fn(async () => {}), getFileDialogs: async () => [dialog], getBashDialogs: async () => [], getQuestionDialogs: async () => [], getPlanDialogs: async () => [],
    readJournal: async () => ({ entries: [], pending: false, problems: [] }),
    beforeRelease(listener: () => Promise<void>) { release = listener },
  } as unknown as ClaudeNativeTerminalOwner
  const { syncClaudeTerminalThread } = await import('#features/threads/be/claude-terminal-sync.ts')
  syncClaudeTerminalThread('thread' as EntityId, owner, () => true, readLaunch)
  try {
    await vi.waitFor(() => expect(fake.messages).toHaveLength(1))
    const message = fake.messages[0]
    dialog.approval = { ...approval, ready: true, token: 'b'.repeat(64), choices: [...approval.choices, { value: 'yes-session', label: 'Original session scope', decision: 'allow', feedback: false }] }
    await vi.waitFor(() => expect(fake.thread.context.claudeCode).toMatchObject({ pendingControlRequest: { nativeTerminal: { file: { ready: true, token: 'b'.repeat(64), choices: dialog.approval.choices } } } }))
    expect(fake.messages).toHaveLength(1)
    expect(fake.messages[0]).toBe(message)
    expect(message).not.toHaveProperty('blockResponse')
  } finally { await release() }
})

it('publishes targeted Plan/Edit transitions from observed native mode without an approval callback', async () => {
  let release!: () => Promise<void>
  const readJournal = vi.fn(async () => ({ entries: [], pending: false, problems: [] }))
  const metadata = { cwd: '/workspace', model: 'fixture', turns: 1, startedAt: 100, permissionMode: 'default' }
  const owner = { state: { ownerId: 'owner', sessionId, status: 'live', tasks: [], session: metadata }, busy: false,
    refreshMcpInput: vi.fn(async () => {}), operateMcpUrl: vi.fn(async () => {}), operateMcpForm: vi.fn(async () => {}), cancelMcpInput: vi.fn(async () => {}), refreshNotice: vi.fn(async () => {}), answerNotice: vi.fn(async () => {}), getWorkflowDialogs: vi.fn(async () => []), answerWorkflowDialog: vi.fn(async () => {}), getGenericToolPermissionDialogs: vi.fn(async () => []), answerGenericToolPermissionDialog: vi.fn(async () => {}), getToolPermissionDialogs: vi.fn(async () => []), answerToolPermissionDialog: vi.fn(async () => {}), getFileDialogs: async () => [], getBashDialogs: async () => [], getQuestionDialogs: async () => [], getPlanDialogs: async () => [],
    readJournal, beforeRelease(listener: () => Promise<void>) { release = listener } } as unknown as ClaudeNativeTerminalOwner
  const { syncClaudeTerminalThread } = await import('#features/threads/be/claude-terminal-sync.ts')
  syncClaudeTerminalThread('thread' as EntityId, owner, () => true, readLaunch)
  try {
    await vi.waitFor(() => expect(fake.thread.context.claudeCode).toMatchObject({ permissionMode: 'default' }))
    metadata.permissionMode = 'plan'
    await vi.waitFor(() => expect(fake.broadcast).toHaveBeenCalledWith('threads', { type: 'SET_PHASE', source: 'native', threadId: 'thread', phase: 'Plan' }))
    const before = fake.broadcast.mock.calls.filter(([, event]) => event.type === 'SET_PHASE').length
    const polls = readJournal.mock.calls.length
    await vi.waitFor(() => expect(readJournal.mock.calls.length).toBeGreaterThan(polls + 1))
    expect(fake.broadcast.mock.calls.filter(([, event]) => event.type === 'SET_PHASE')).toHaveLength(before)
    metadata.permissionMode = 'acceptEdits'
    await vi.waitFor(() => expect(fake.broadcast).toHaveBeenCalledWith('threads', { type: 'SET_PHASE', source: 'native', threadId: 'thread', phase: 'Edit' }))
    metadata.permissionMode = 'auto'
    await vi.waitFor(() => expect(fake.thread.context.claudeCode).toMatchObject({ permissionMode: 'auto' }))
    expect(fake.broadcast.mock.calls.filter(([, event]) => event.type === 'SET_PHASE')).toHaveLength(before + 1)
  } finally { await release() }
})

it('reports native pending workflows as working without turning them into Agents or blocking submission', async () => {
  let release!: () => Promise<void>
  const state = { ownerId: 'owner', sessionId, status: 'live', tasks: [], activity: { pendingAgents: 0, pendingWorkflows: 1 } }
  const owner = { state, busy: false, refreshMcpInput: vi.fn(async () => {}), operateMcpUrl: vi.fn(async () => {}), operateMcpForm: vi.fn(async () => {}), cancelMcpInput: vi.fn(async () => {}), refreshNotice: vi.fn(async () => {}), answerNotice: vi.fn(async () => {}), getWorkflowDialogs: async () => [], getGenericToolPermissionDialogs: vi.fn(async () => []), answerGenericToolPermissionDialog: vi.fn(async () => {}), getToolPermissionDialogs: vi.fn(async () => []), answerToolPermissionDialog: vi.fn(async () => {}), getFileDialogs: async () => [], getBashDialogs: async () => [], getQuestionDialogs: async () => [], getPlanDialogs: async () => [], readJournal: async () => ({ entries: [], pending: false, problems: [] }), beforeRelease(listener: () => Promise<void>) { release = listener } } as unknown as ClaudeNativeTerminalOwner
  const { syncClaudeTerminalThread } = await import('#features/threads/be/claude-terminal-sync.ts')
  syncClaudeTerminalThread('thread' as EntityId, owner, () => true, readLaunch)
  try {
    await vi.waitFor(() => expect(fake.thread.context.claudeCode).toMatchObject({ chatState: 'working' }))
    expect(owner.busy).toBe(false); expect(state.tasks).toEqual([])
    state.activity.pendingWorkflows = 0
    await vi.waitFor(() => expect(fake.thread.context.claudeCode).toMatchObject({ chatState: 'success' }))
    state.activity.pendingWorkflows = 1; state.status = 'exited'
    await vi.waitFor(() => expect(fake.thread.context.claudeCode).toMatchObject({ chatState: 'paused' }))
  } finally { await release() }
})

it('persists a consumed journal batch even when native dialog discovery fails during that flush', async () => {
  const uuid='99999999-9999-9999-9999-999999999999'
  let release!:()=>Promise<void>
  const readJournal=vi.fn().mockResolvedValueOnce({entries:[{sessionId,row:{sessionId,uuid,type:'user',origin:{kind:'human'},message:{content:'Managed media submission'}}}],pending:false,problems:[]}).mockResolvedValue({entries:[],pending:false,problems:[]})
  const getWorkflowDialogs=vi.fn().mockRejectedValueOnce(new Error('Transient native dialog discovery failure')).mockResolvedValue([])
  const owner={state:{ownerId:'owner',sessionId,status:'live',tasks:[]},busy:false,readJournal,refreshMcpInput: vi.fn(async () => {}), operateMcpUrl: vi.fn(async () => {}), operateMcpForm: vi.fn(async () => {}), cancelMcpInput: vi.fn(async () => {}), refreshNotice:vi.fn(async()=>{}),answerNotice:vi.fn(async()=>{}),getWorkflowDialogs,getGenericToolPermissionDialogs: vi.fn(async () => []), answerGenericToolPermissionDialog: vi.fn(async () => {}), getToolPermissionDialogs: vi.fn(async () => []), answerToolPermissionDialog: vi.fn(async () => {}), getFileDialogs:async()=>[],getBashDialogs:async()=>[],getQuestionDialogs:async()=>[],getPlanDialogs:async()=>[],beforeRelease(listener:()=>Promise<void>){release=listener}} as unknown as ClaudeNativeTerminalOwner
  const {syncClaudeTerminalThread}=await import('#features/threads/be/claude-terminal-sync.ts')
  syncClaudeTerminalThread('thread' as EntityId,owner,()=>true,readLaunch)
  await vi.waitFor(()=>expect(getWorkflowDialogs).toHaveBeenCalled())
  await release()
  expect(fake.messages).toEqual([expect.objectContaining({sender:'user',text:'Managed media submission',context:expect.objectContaining({cliUuid:uuid})})])
})

it.each([
  ['answer', 'success', undefined],
  ['error', 'error', 'Native Claude turn failed; details remain in the native interface'],
] as const)('restores the native %s summary after dialog discovery recovers without another turn', async (reason, chatState, sessionError) => {
  let release!: () => Promise<void>
  let unavailable = false
  const emptyDialogs = async () => []
  const state = { ownerId: 'owner', sessionId, status: 'live' as const, tasks: [], lastTurn: { id: 'original-turn', reason } }
  const owner = {
    state, busy: false, readJournal: async () => ({ entries: [], pending: false, problems: [] }),
    refreshMcpInput: async () => {}, refreshNotice: async () => {},
    getGenericToolPermissionDialogs: emptyDialogs, getToolPermissionDialogs: emptyDialogs,
    getWorkflowDialogs: async () => {
      if (unavailable) throw new Error('Native UI request timed out')
      return []
    },
    getFileDialogs: emptyDialogs, getBashDialogs: emptyDialogs,
    getQuestionDialogs: emptyDialogs, getPlanDialogs: emptyDialogs,
    beforeRelease(listener: () => Promise<void>) { release = listener },
  } as unknown as ClaudeNativeTerminalOwner

  const { syncClaudeTerminalThread } = await import('#features/threads/be/claude-terminal-sync.ts')
  syncClaudeTerminalThread('thread' as EntityId, owner, () => true, readLaunch)
  try {
    await vi.waitFor(() => expect(fake.thread.context.claudeCode).toMatchObject({ sessionId, chatState, sessionError }))
    unavailable = true
    await vi.waitFor(() => expect(fake.thread.context.claudeCode).toMatchObject({ sessionId, chatState: 'error', sessionError: 'Native UI request timed out' }))
    unavailable = false
    await vi.waitFor(() => expect(fake.thread.context.claudeCode).toMatchObject({ sessionId, chatState, sessionError }))
    expect(fake.messages).toEqual([])
  } finally {
    await release()
  }
})

it('does not recount a saved tool when its native journal is read again after reopening', async () => {
 const uuid='22222222-2222-2222-2222-222222222222';
 fake.thread.context={claudeCode:{sessionId,toolCallCount:1}};
 fake.messages.push({id:'saved-tool',text:'',context:{cliUuid:uuid,claudeTerminalMessage:{uuid,sessionId}},blocks:[{type:'tool-activity',props:{entries:[{id:'read-saved',tool:'Read',status:'ok'}]}}]});
 const entries=[{sessionId,row:{sessionId,uuid,type:'assistant',message:{content:[{type:'tool_use',id:'read-saved',name:'Read',input:{}}]}}},{sessionId,row:{sessionId,uuid:'33333333-3333-3333-3333-333333333333',type:'user',message:{content:[{type:'tool_result',tool_use_id:'read-saved',content:'Saved result'}]}}}];
 const readJournal=vi.fn().mockResolvedValueOnce({entries,pending:false,problems:[]}).mockResolvedValue({entries:[],pending:false,problems:[]});
 let release!:()=>Promise<void>;
 const owner={state:{ownerId:'owner',sessionId,status:'live',tasks:[]},busy:false,readJournal,refreshMcpInput: vi.fn(async () => {}), operateMcpUrl: vi.fn(async () => {}), operateMcpForm: vi.fn(async () => {}), cancelMcpInput: vi.fn(async () => {}), refreshNotice:async()=>{},getWorkflowDialogs:async()=>[],getGenericToolPermissionDialogs: vi.fn(async () => []), answerGenericToolPermissionDialog: vi.fn(async () => {}), getToolPermissionDialogs: vi.fn(async () => []), answerToolPermissionDialog: vi.fn(async () => {}), getFileDialogs:async()=>[],getBashDialogs:async()=>[],getQuestionDialogs:async()=>[],getPlanDialogs:async()=>[],beforeRelease(listener:()=>Promise<void>){release=listener}} as unknown as ClaudeNativeTerminalOwner;
 const {syncClaudeTerminalThread}=await import('#features/threads/be/claude-terminal-sync.ts');
 syncClaudeTerminalThread('thread' as EntityId,owner,()=>true,readLaunch);
 try{await vi.waitFor(()=>expect(fake.thread.context.claudeCode).toMatchObject({toolCallCount:1,chatState:'success'}));expect(fake.messages).toHaveLength(1);expect(fake.messages[0]).toMatchObject({id:'saved-tool',blocks:[{props:{entries:[{nativeResult:{sessionId,uuid:'33333333-3333-3333-3333-333333333333'}}]}}]});}finally{await release();}
});

it.each(['WebFetch', 'Skill'] as const)('refreshes %s native readiness and scope without replacing its pending message', async toolName => {
  let release!: () => Promise<void>
  const presentation = { title: 'Original permission', details: [{ label: 'Target', value: 'Original preview' }], ready: false, token: 'a'.repeat(64), choices: [{ value: 'yes', label: 'Yes', decision: 'allow' as const, feedback: false }] }
  const dialog = { id: 'tool-dialog', revision: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', sessionId, requestId: 'tool-use', toolName, input: {}, presentation }
  const owner = { state: { ownerId: 'owner', sessionId, status: 'live', tasks: [] }, busy: true,
    refreshMcpInput: vi.fn(async () => {}), operateMcpUrl: vi.fn(async () => {}), operateMcpForm: vi.fn(async () => {}), cancelMcpInput: vi.fn(async () => {}), refreshNotice: async () => {}, getGenericToolPermissionDialogs: vi.fn(async () => []), answerGenericToolPermissionDialog: vi.fn(async () => {}), getToolPermissionDialogs: async () => [dialog], getWorkflowDialogs: async () => [], getFileDialogs: async () => [], getBashDialogs: async () => [], getQuestionDialogs: async () => [], getPlanDialogs: async () => [],
    readJournal: async () => ({ entries: [], pending: false, problems: [] }), beforeRelease(listener: () => Promise<void>) { release = listener },
  } as unknown as ClaudeNativeTerminalOwner
  const { syncClaudeTerminalThread } = await import('#features/threads/be/claude-terminal-sync.ts')
  syncClaudeTerminalThread('thread' as EntityId, owner, () => true, readLaunch)
  try {
    await vi.waitFor(() => expect(fake.messages).toHaveLength(1))
    const message = fake.messages[0]
    dialog.presentation = { ...presentation, ready: true, token: 'b'.repeat(64), choices: [...presentation.choices, { value: 'yes-exact', label: 'Original remembered scope', decision: 'allow', feedback: false }] }
    await vi.waitFor(() => expect(fake.thread.context.claudeCode).toMatchObject({ pendingControlRequest: { nativeTerminal: { tool: dialog.presentation } } }))
    expect(fake.messages).toHaveLength(1)
    expect(fake.messages[0]).toBe(message)
    expect(message).not.toHaveProperty('blockResponse')
  } finally { await release() }
})


it('refreshes original generic previews in place and retires the message when its native dialog closes', async () => {
  let release!: () => Promise<void>
  const presentation = { title: 'Tool use', details: [{ label: 'Parameters', value: 'Original withheld parameter' }], ready: false, token: 'a'.repeat(64), choices: [{ value: 'yes', label: 'Yes', decision: 'allow' as const, feedback: true }], canCancel: true, defaultFocusValue: 'yes', choiceDescriptions: {} }
  const dialog = { id: 'generic-dialog', revision: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', sessionId, requestId: 'tool-use', toolName: 'mcp__research__echo', input: {}, presentation }
  const getGenericToolPermissionDialogs = vi.fn(async () => [dialog])
  const owner = { state: { ownerId: 'owner', sessionId, status: 'live', tasks: [] }, busy: true,
    refreshMcpInput: vi.fn(async () => {}), operateMcpUrl: vi.fn(async () => {}), operateMcpForm: vi.fn(async () => {}), cancelMcpInput: vi.fn(async () => {}), refreshNotice: async () => {}, getGenericToolPermissionDialogs, getToolPermissionDialogs: async () => [], getWorkflowDialogs: async () => [], getFileDialogs: async () => [], getBashDialogs: async () => [], getQuestionDialogs: async () => [], getPlanDialogs: async () => [],
    readJournal: async () => ({ entries: [], pending: false, problems: [] }), beforeRelease(listener: () => Promise<void>) { release = listener },
  } as unknown as ClaudeNativeTerminalOwner
  const { syncClaudeTerminalThread } = await import('#features/threads/be/claude-terminal-sync.ts')
  syncClaudeTerminalThread('thread' as EntityId, owner, () => true, readLaunch)
  try {
    await vi.waitFor(() => expect(fake.messages).toHaveLength(1))
    const message = fake.messages[0]
    dialog.presentation = { ...presentation, ready: true, token: 'b'.repeat(64) }
    await vi.waitFor(() => expect(fake.thread.context.claudeCode).toMatchObject({ pendingControlRequest: { toolName: dialog.toolName, nativeTerminal: { genericTool: dialog.presentation } } }))
    expect(fake.messages).toHaveLength(1); expect(fake.messages[0]).toBe(message)
    getGenericToolPermissionDialogs.mockResolvedValue([])
    await vi.waitFor(() => expect((fake.thread.context.claudeCode as Record<string, unknown>).pendingControlRequest).toBeUndefined())
    expect(message).toMatchObject({ blockResponse: { cancelled: true } })
  } finally { await release() }
})

it('reconciles a paused print input by its exact native journal identity', async () => {
  const uuid = '22222222-2222-4222-8222-222222222222'
  const otherUuid = '33333333-3333-4333-8333-333333333333'
  const text = 'Keep the original composer text'
  const references = { files: [{ name: 'release.md' }] }
  fake.messages.push({ id: 'original', sender: 'user', text, references, context: {
    agent: 'Claude Code', claudeNativePendingPrintInput: { uuid, sessionId },
  } })
  const nativeEntry = (id: string, content: string) => ({ sessionId, row: {
    sessionId, uuid: id, type: 'user', turnOrigin: 'sdk', message: { role: 'user', content },
  } })
  const entries = [nativeEntry(uuid, 'Injected session prefix: ' + text), nativeEntry(otherUuid, text)]
  let release!: () => Promise<void>
  const owner = {
    state: { ownerId: 'native', sessionId, cwd: directory, status: 'live', busy: false, tasks: [] },
    busy: false, beforeRelease(listener: () => Promise<void>) { release = listener },
    readJournal: async () => ({ entries, pending: false, problems: [] }),
    refreshNotice: async () => {}, refreshMcpInput: async () => {},
    getGenericToolPermissionDialogs: async () => [], getToolPermissionDialogs: async () => [],
    getWorkflowDialogs: async () => [], getFileDialogs: async () => [], getBashDialogs: async () => [],
    getQuestionDialogs: async () => [], getPlanDialogs: async () => [],
  } as unknown as ClaudeNativeTerminalOwner
  const { syncClaudeTerminalThread } = await import('#features/threads/be/claude-terminal-sync.ts')
  syncClaudeTerminalThread('thread' as EntityId, owner, () => true, readLaunch)
  await release()
  expect(fake.messages).toHaveLength(2)
  expect(fake.messages[0]).toMatchObject({ id: 'original', text, references, context: {
    agent: 'Claude Code', cliUuid: uuid, claudeNativeUserMessage: { uuid, sessionId, text },
  } })
  expect(fake.messages[0].context).not.toHaveProperty('claudeNativePendingPrintInput')
  expect(fake.messages[1].context).toMatchObject({ cliUuid: otherUuid })
})

it('persists original retirements, removes only matching assistant rows and refuses replay under a new owner', async () => {
  const session='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',other='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',uuid='cccccccc-cccc-4ccc-8ccc-cccccccccccc',humanUuid='dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const row={sessionId:session,uuid,type:'assistant',message:{content:[{type:'text',text:'Retired original response'}]}}
  const base={sessionId:session,cwd:directory,status:'live' as const,busy:false,tasks:[],ownerId:'owned',messageRetirements:[{sessionId:session,uuids:[uuid,humanUuid]}]}
  fake.thread.context={claudeCode:{sessionId:session}}
  fake.messages.push({id:'owned',sender:'assistant',text:'Retired original response',context:{cliUuid:uuid,claudeTerminalMessage:{uuid,sessionId:session}}},{id:'foreign',sender:'assistant',text:'Other session response',context:{cliUuid:uuid,claudeTerminalMessage:{uuid,sessionId:other}}},{id:'human',sender:'user',text:'Keep the human draft',context:{cliUuid:humanUuid,claudeTerminalMessage:{uuid:humanUuid,sessionId:session}}})
  const makeOwner=()=>({state:base,busy:false,refreshNotice:async()=>{},readJournal:async()=>({entries:[{sessionId:session,row}],pending:false,problems:[]}),refreshMcpInput:async()=>{},getGenericToolPermissionDialogs:async()=>[],getToolPermissionDialogs:async()=>[],getWorkflowDialogs:async()=>[],getFileDialogs:async()=>[],getBashDialogs:async()=>[],getQuestionDialogs:async()=>[],getPlanDialogs:async()=>[],beforeRelease:vi.fn()} as unknown as ClaudeNativeTerminalOwner)
  const {syncClaudeTerminalThread}=await import('#features/threads/be/claude-terminal-sync.ts')
  let current=true;const first=makeOwner();syncClaudeTerminalThread('thread' as EntityId,first,()=>current,readLaunch)
  await vi.waitFor(()=>expect(fake.messages.some(message=>message.id==='owned')).toBe(false))
  expect(fake.messages.map(message=>message.id)).toEqual(['foreign','human'])
  expect((fake.thread.context.claudeCode as any).retiredNativeMessages).toEqual([{sessionId:session,uuids:[uuid,humanUuid]}])
  current=false;await (first.beforeRelease as ReturnType<typeof vi.fn>).mock.calls[0]![0]()
  const second=makeOwner();second.state.messageRetirements=[]
  syncClaudeTerminalThread('thread' as EntityId,second,()=>true,readLaunch)
  await (second.beforeRelease as ReturnType<typeof vi.fn>).mock.calls[0]![0]()
  expect(fake.messages.map(message=>message.id)).toEqual(['foreign','human'])
})

it('persists original rewound human identities and refuses their replay under a new owner', async () => {
  const session='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',other='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',uuid='cccccccc-cccc-4ccc-8ccc-cccccccccccc',humanUuid='dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const row={sessionId:session,uuid,type:'assistant',message:{content:[{type:'text',text:'Retired original response'}]}}
  const base={sessionId:session,cwd:directory,status:'live' as const,busy:false,tasks:[],ownerId:'owned',messageRetirements:[{sessionId:session,uuids:[uuid],rewoundUserUuids:[humanUuid]}]}
  fake.thread.context={claudeCode:{sessionId:session}}
  fake.messages.push({id:'owned',sender:'assistant',text:'Retired original response',context:{cliUuid:uuid,claudeTerminalMessage:{uuid,sessionId:session}}},{id:'foreign',sender:'assistant',text:'Other session response',context:{cliUuid:uuid,claudeTerminalMessage:{uuid,sessionId:other}}},{id:'human',sender:'user',text:'Keep the human draft',context:{cliUuid:humanUuid,claudeTerminalMessage:{uuid:humanUuid,sessionId:session}}})
  const makeOwner=()=>({state:base,busy:false,refreshNotice:async()=>{},readJournal:async()=>({entries:[{sessionId:session,row},{sessionId:session,row:{type:'user',uuid:humanUuid,message:{content:[{type:'text',text:'Original restored prompt'}]}}}],pending:false,problems:[]}),refreshMcpInput:async()=>{},getGenericToolPermissionDialogs:async()=>[],getToolPermissionDialogs:async()=>[],getWorkflowDialogs:async()=>[],getFileDialogs:async()=>[],getBashDialogs:async()=>[],getQuestionDialogs:async()=>[],getPlanDialogs:async()=>[],beforeRelease:vi.fn()} as unknown as ClaudeNativeTerminalOwner)
  const {syncClaudeTerminalThread}=await import('#features/threads/be/claude-terminal-sync.ts')
  let current=true;const first=makeOwner();syncClaudeTerminalThread('thread' as EntityId,first,()=>current,readLaunch)
  await vi.waitFor(()=>expect(fake.messages.some(message=>message.id==='owned')).toBe(false))
  expect(fake.messages.map(message=>message.id)).toEqual(['foreign'])
  expect((fake.thread.context.claudeCode as any).retiredNativeMessages).toEqual([{sessionId:session,uuids:[uuid],rewoundUserUuids:[humanUuid]}])
  current=false;await (first.beforeRelease as ReturnType<typeof vi.fn>).mock.calls[0]![0]()
  const second=makeOwner();second.state.messageRetirements=[]
  syncClaudeTerminalThread('thread' as EntityId,second,()=>true,readLaunch)
  await (second.beforeRelease as ReturnType<typeof vi.fn>).mock.calls[0]![0]()
  expect(fake.messages.map(message=>message.id)).toEqual(['foreign'])
})

it('persists exact refusal-note retirement and refuses its replay under a new owner', async () => {
  const session='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',other='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',uuid='cccccccc-cccc-4ccc-8ccc-cccccccccccc',humanUuid='dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const row={sessionId:session,uuid,type:'system',subtype:'informational',level:'notice',content:claudeOpus5RefusalRetryNotice}
  const base={sessionId:session,cwd:directory,status:'live' as const,busy:false,tasks:[],ownerId:'owned',messageRetirements:[{sessionId:session,uuids:[],rewoundNoticeUuids:[uuid]}]}
  fake.thread.context={claudeCode:{sessionId:session}}
  fake.messages.push({id:'owned',sender:'system',text:claudeOpus5RefusalRetryNotice,context:{claudeNativeNotice:{subtype:'informational',level:'notice'},cliUuid:uuid,claudeTerminalMessage:{uuid,sessionId:session}}},{id:'foreign',sender:'assistant',text:'Other session response',context:{cliUuid:uuid,claudeTerminalMessage:{uuid,sessionId:other}}},{id:'human',sender:'user',text:'Keep the human draft',context:{cliUuid:humanUuid,claudeTerminalMessage:{uuid:humanUuid,sessionId:session}}})
  const makeOwner=()=>({state:base,busy:false,refreshNotice:async()=>{},readJournal:async()=>({entries:[{sessionId:session,row},{sessionId:session,row:{type:'user',uuid:humanUuid,message:{content:[{type:'text',text:'Original restored prompt'}]}}}],pending:false,problems:[]}),refreshMcpInput:async()=>{},getGenericToolPermissionDialogs:async()=>[],getToolPermissionDialogs:async()=>[],getWorkflowDialogs:async()=>[],getFileDialogs:async()=>[],getBashDialogs:async()=>[],getQuestionDialogs:async()=>[],getPlanDialogs:async()=>[],beforeRelease:vi.fn()} as unknown as ClaudeNativeTerminalOwner)
  const {syncClaudeTerminalThread}=await import('#features/threads/be/claude-terminal-sync.ts')
  let current=true;const first=makeOwner();syncClaudeTerminalThread('thread' as EntityId,first,()=>current,readLaunch)
  await vi.waitFor(()=>expect(fake.messages.some(message=>message.id==='owned')).toBe(false))
  expect(fake.messages.map(message=>message.id)).toEqual(['foreign','human'])
  expect((fake.thread.context.claudeCode as any).retiredNativeMessages).toEqual([{sessionId:session,uuids:[],rewoundNoticeUuids:[uuid]}])
  current=false;await (first.beforeRelease as ReturnType<typeof vi.fn>).mock.calls[0]![0]()
  const second=makeOwner();second.state.messageRetirements=[]
  syncClaudeTerminalThread('thread' as EntityId,second,()=>true,readLaunch)
  await (second.beforeRelease as ReturnType<typeof vi.fn>).mock.calls[0]![0]()
  expect(fake.messages.map(message=>message.id)).toEqual(['foreign','human'])
})


it('persists the durable child link after native exit without changing the parent identity', async () => {
  const continuation = { sessionId, continuedInSessionId: '05ff1d31-597d-4537-8737-4407191add6e', timestamp: '2026-10-29T12:13:13.909Z' }
  const owner = { state: { sessionId, continuation, cwd: directory, status: 'exited', busy: false, tasks: [], ownerId: 'owned' }, busy: false,
    readJournal: async () => ({ entries: [], pending: false, problems: [] }), refreshNotice: async () => {}, refreshMcpInput: async () => {},
    getGenericToolPermissionDialogs: async () => [], getToolPermissionDialogs: async () => [], getWorkflowDialogs: async () => [],
    getFileDialogs: async () => [], getBashDialogs: async () => [], getQuestionDialogs: async () => [], getPlanDialogs: async () => [], beforeRelease: vi.fn() } as unknown as ClaudeNativeTerminalOwner
  const { syncClaudeTerminalThread } = await import('#features/threads/be/claude-terminal-sync.ts')
  syncClaudeTerminalThread('thread' as EntityId, owner, () => true, readLaunch)
  await vi.waitFor(() => expect(fake.thread.context.claudeCode).toMatchObject({ sessionId, nativeContinuation: continuation }))
  await (owner.beforeRelease as ReturnType<typeof vi.fn>).mock.calls[0]![0]()
  expect(fake.thread.context.claudeCode).toMatchObject({ sessionId, nativeContinuation: continuation, chatState: 'paused' })
})

it('retires conversation controls after a durable fork while the original terminal stays live', async () => {
  const continuation = { sessionId, continuedInSessionId: '05ff1d31-597d-4537-8737-4407191add6e', timestamp: '2026-10-29T12:13:13.909Z' }
  const owner = { state: { sessionId, continuation, cwd: directory, status: 'live', busy: false, tasks: [], ownerId: 'owned' }, busy: false,
    readJournal: async () => ({ entries: [], pending: false, problems: [] }), refreshNotice: vi.fn(async () => { throw new Error('Retired parent notice') }), refreshMcpInput: vi.fn(async () => { throw new Error('Native MCP form session changed') }),
    getGenericToolPermissionDialogs: vi.fn(async () => { throw new Error('Retired parent controls') }), getToolPermissionDialogs: async () => [], getWorkflowDialogs: async () => [],
    getFileDialogs: async () => [], getBashDialogs: async () => [], getQuestionDialogs: async () => [], getPlanDialogs: async () => [], beforeRelease: vi.fn() } as unknown as ClaudeNativeTerminalOwner
  const { syncClaudeTerminalThread } = await import('#features/threads/be/claude-terminal-sync.ts')
  syncClaudeTerminalThread('thread' as EntityId, owner, () => true, readLaunch)
  await vi.waitFor(() => expect(fake.thread.context.claudeCode).toMatchObject({ sessionId, nativeContinuation: continuation }))
  expect(owner.refreshMcpInput).not.toHaveBeenCalled()
  expect(owner.refreshNotice).not.toHaveBeenCalled()
  expect(owner.getGenericToolPermissionDialogs).not.toHaveBeenCalled()
  expect(fake.thread.context.claudeCode).toMatchObject({ sessionError: undefined })
  await (owner.beforeRelease as ReturnType<typeof vi.fn>).mock.calls[0]![0]()
  expect(fake.thread.context.claudeCode).toMatchObject({ sessionId, nativeContinuation: continuation, chatState: 'paused' })
})

it.each([false, true])('keeps one original user row when queued replay arrives first: %s', async queuedFirst => {
  const uuid = '22222222-2222-4222-8222-222222222222'
  const direct = { sessionId, row: { sessionId, uuid, type: 'user', message: { content: 'Original user row' } } }
  const queued = { sessionId, row: { sessionId, type: 'attachment', entrypoint: 'sdk-cli',
    uuid: '33333333-3333-4333-8333-333333333333',
    attachment: { type: 'queued_command', commandMode: 'prompt', source_uuid: uuid, prompt: 'Queued caption' } } }
  let release!: () => Promise<void>
  const readJournal = vi.fn().mockResolvedValueOnce({
    entries: queuedFirst ? [queued, direct, queued] : [direct, queued], pending: false, problems: [],
  }).mockResolvedValue({ entries: [], pending: false, problems: [] })
  const emptyDialogs = async () => []
  const owner = {
    state: { ownerId: 'owner', sessionId, status: 'live', tasks: [] }, busy: false, readJournal,
    getWorkflowDialogs: emptyDialogs, getGenericToolPermissionDialogs: emptyDialogs,
    getToolPermissionDialogs: emptyDialogs, getFileDialogs: emptyDialogs,
    getBashDialogs: emptyDialogs, getQuestionDialogs: emptyDialogs, getPlanDialogs: emptyDialogs,
    beforeRelease(listener: () => Promise<void>) { release = listener },
  } as unknown as ClaudeNativeTerminalOwner
  const { syncClaudeTerminalThread } = await import('#features/threads/be/claude-terminal-sync.ts')
  syncClaudeTerminalThread('thread' as EntityId, owner, () => true, readLaunch)
  await release()
  expect(fake.messages).toHaveLength(1)
  expect(fake.messages[0]).toMatchObject({ sender: 'user', text: 'Original user row', context: { cliUuid: uuid } })
  expect(fake.messages[0].context).not.toHaveProperty('claudeNativeQueuedPrompt')
})

it('reclassifies a previously imported teammate report without creating a second message', async () => {
  const uuid = '22222222-2222-2222-2222-222222222222'
  const body = 'The release is ready.'
  const frame = JSON.stringify({ type: 'idle_notification', from: 'reviewer', timestamp: '2026-11-23T15:53:53.013Z', result: body })
  const text = 'Another Claude session sent a message:\n<teammate-message teammate_id="reviewer">\n' + frame
    + '\n</teammate-message>\n\nThis came from another Claude session — fixture instructions.'
  fake.messages.push({ id: 'prior', sender: 'user', text, context: { cliUuid: uuid, claudeTerminalMessage: { uuid, sessionId } } })
  const row = { sessionId, uuid, type: 'user', entrypoint: 'cli', message: { content: text } }
  const owner = {
    state: { sessionId, cwd: directory, status: 'live', busy: false, tasks: [], ownerId: 'owner' },
    readJournal: async () => ({ entries: [{ sessionId, row }], pending: false, problems: [] }),
    beforeRelease: vi.fn(), refreshMcpInput: async () => {}, refreshNotice: async () => {},
    getGenericToolPermissionDialogs: async () => [], getToolPermissionDialogs: async () => [],
    getWorkflowDialogs: async () => [], getFileDialogs: async () => [], getBashDialogs: async () => [],
    getQuestionDialogs: async () => [], getPlanDialogs: async () => [],
  } as unknown as ClaudeNativeTerminalOwner
  const { disposeClaudeTerminalHistory, syncClaudeTerminalThread } = await import('#features/threads/be/claude-terminal-sync.ts')
  syncClaudeTerminalThread('thread' as EntityId, owner, () => true, readLaunch)
  try {
    await vi.waitFor(() => {
      expect(fake.messages).toHaveLength(1)
      expect(fake.messages[0]).toMatchObject({ id: 'prior', sender: 'system', text: 'Teammate @reviewer finished\n' + body })
    })
  } finally { disposeClaudeTerminalHistory() }
})
