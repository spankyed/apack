import { createActor, fromCallback, type ActorRefFrom } from 'xstate'
import { startFeTestRuntime } from '@apackdev/sdk/testing'
import { repository } from '#generated/repository.ts'
import { readClaudeComposerPhase, commitClaudeComposerPhase } from '#features/threads/fe/chat/native-composer-phase.ts'
import threadsState from '#features/threads/fe/state.ts'
import { queueClaudeUiRetirement, takeClaudeUiRetirements } from '#features/threads/fe/chat/native-ui-retirement.ts'
vi.hoisted(() => { (globalThis as { addEventListener?: unknown }).addEventListener ??= () => {} })
const silentView = <Input extends object | undefined>() => fromCallback<{ type: string }, Input>(() => {})
type RecentOrder = Parameters<typeof repository.threadQueries.archivedThreads>[0]
const nativeState = threadsState.provide({ actors: {
  listView: silentView<undefined>(), archivedView: silentView<{ sortOrder: RecentOrder }>(),
  recentView: silentView<{ limit: number; sortOrder: RecentOrder }>(), detailView: silentView<{ id: string }>(),
  chatView: silentView<{ threadId: string; limit: number }>(), messageView: silentView<{ id: string }>(),
  tabView: silentView<{ threadId: string }>(),
} })
function loadChat(actor: ActorRefFrom<typeof threadsState>, threadId: Parameters<typeof repository.chatQueries.chatPage>[0], overrides: { forcedMode?: string } = {}) {
  actor.send({ type: 'OPEN_THREAD_CHAT', threadId, restore: true })
  actor.send({ type: 'CHAT.READ', threadId, chat: { ...repository.chatQueries.chatPage(threadId,50)!, ...overrides } })
}
const sent = vi.fn()
const resumeKey = '11111111-1111-4111-8111-111111111111'
afterAll(startFeTestRuntime({ client: { send: sent } }))

it('ignores another view/thread and late replies after unmount without reviving a closed slot', () => {
  const actor = createActor(nativeState).start()
  actor.send({ type: 'CLAUDE_UI_MOUNT', promptFocused: true, mountId: 'mounted', threadId: 'thread-one' })
  const state = { status: 'live' as const, tree: { kind: 'button' as const, label: 'Run', actionId: 'opaque' } }
  actor.send({ type: 'CLAUDE_UI_STATE', resumeKey, mountId: 'other', threadId: 'thread-one', state })
  actor.send({ type: 'CLAUDE_UI_STATE', resumeKey, mountId: 'mounted', threadId: 'thread-two', state })
  expect(actor.getSnapshot().context.nativeUiViews).toEqual({ mounted: { threadId: 'thread-one', state: { status: 'connecting' }, mountRequest: { type: 'CLAUDE_UI_MOUNT', promptFocused: true, mountId: 'mounted', threadId: 'thread-one' } } })
  actor.send({ type: 'CLAUDE_UI_STATE', resumeKey, mountId: 'mounted', threadId: 'thread-one', state })
  expect(actor.getSnapshot().context.nativeUiViews.mounted?.state).toEqual(state)
  actor.send({ type: 'CLAUDE_UI_UNMOUNT', mountId: 'mounted', threadId: 'thread-one' })
  actor.send({ type: 'CLAUDE_UI_STATE', resumeKey, mountId: 'mounted', threadId: 'thread-one', state })
  expect(actor.getSnapshot().context.nativeUiViews).toEqual({})
  actor.stop()
})


it('correlates native draft replies with the latest edit in the mounted thread slot', () => {
  const actor = createActor(nativeState).start()
  const attachmentId = 'current-attachment'
  actor.send({ type: 'CLAUDE_UI_MOUNT', promptFocused: true, mountId: 'mounted', threadId: 'thread-one' })
  actor.send({ type: 'CLAUDE_UI_STATE', resumeKey, attachmentId, mountId: 'mounted', threadId: 'thread-one', state: { status: 'rendering' } })
  const edit = { type: 'CLAUDE_PROMPT_EDIT' as const, mountId: 'mounted', threadId: 'thread-one', attachmentId, by: 'person' as const, text: 'draft', cursor: 5 }
  actor.send({ ...edit, revision: 1 }); actor.send({ ...edit, revision: 2 })
  const reply = { type: 'CLAUDE_PROMPT_STATE' as const, mountId: 'mounted', threadId: 'thread-one', attachmentId, result: { revision: 1, status: 'applied' as const, frame: { text: 'OLD', cursor: 3 } } }
  actor.send(reply)
  expect(actor.getSnapshot().context.nativeUiViews.mounted?.prompt).toBeUndefined()
  actor.send({ ...reply, threadId: 'foreign', result: { ...reply.result, revision: 2 } })
  expect(actor.getSnapshot().context.nativeUiViews.mounted?.prompt).toBeUndefined()
  actor.send({ ...reply, result: { ...reply.result, revision: 2 } })
  expect(actor.getSnapshot().context.nativeUiViews.mounted?.prompt?.revision).toBe(2)
  actor.send({ type: 'CLAUDE_UI_STATE', resumeKey, attachmentId, mountId: 'mounted', threadId: 'thread-one', state: { status: 'live', tree: { kind: 'text', text: 'controls' } } })
  expect(actor.getSnapshot().context.nativeUiViews.mounted?.prompt?.revision).toBe(2)
  actor.send({ type: 'CLAUDE_UI_UNMOUNT', mountId: 'mounted', threadId: 'thread-one' }); actor.send({ ...reply, result: { ...reply.result, revision: 2 } })
  expect(actor.getSnapshot().context.nativeUiViews).toEqual({}); actor.stop()
})


it('rejects completion replies from another view or an older edit and retires rows on edit/unmount', () => {
  const actor = createActor(nativeState).start()
  const identity = { mountId: 'view', threadId: 'thread' }
  actor.send({ type: 'CLAUDE_UI_MOUNT', promptFocused: true, ...identity })
  const attachmentId = 'current-attachment'
  actor.send({ type: 'CLAUDE_UI_STATE', resumeKey, attachmentId, ...identity, state: { status: 'rendering' } })
  actor.send({ type: 'CLAUDE_PROMPT_EDIT', ...identity, attachmentId, revision: 1, by: 'app', text: 'tok', cursor: 3 })
  actor.send({ type: 'CLAUDE_PROMPT_AUTOCOMPLETE', ...identity, attachmentId, revision: 1, text: 'tok', cursor: 3 })
  const result = { revision: 1, status: 'ready' as const, result: { start: 0, suggestions: [{ text: 'token' }] } }
  actor.send({ type: 'CLAUDE_PROMPT_COMPLETIONS', ...identity, attachmentId, mountId: 'foreign', result })
  expect(actor.getSnapshot().context.nativeUiViews.view?.completions).toBeUndefined()
  actor.send({ type: 'CLAUDE_PROMPT_COMPLETIONS', ...identity, attachmentId, result })
  expect(actor.getSnapshot().context.nativeUiViews.view?.completions).toEqual(result)
  actor.send({ type: 'CLAUDE_PROMPT_EDIT', ...identity, attachmentId, revision: 2, by: 'person', text: 'toke', cursor: 4 })
  actor.send({ type: 'CLAUDE_PROMPT_COMPLETIONS', ...identity, attachmentId, result })
  expect(actor.getSnapshot().context.nativeUiViews.view?.completions).toBeUndefined()
  actor.send({ type: 'CLAUDE_UI_UNMOUNT', ...identity })
  actor.send({ type: 'CLAUDE_PROMPT_COMPLETIONS', ...identity, attachmentId, result })
  expect(actor.getSnapshot().context.nativeUiViews.view).toBeUndefined()
  actor.stop()
})


it('clears retired attachment results and ignores late edits and completions after rebinding', () => {
  const actor = createActor(nativeState).start()
  const identity = { mountId: 'view', threadId: 'thread' }
  const attachmentId = 'original-attachment'
  actor.send({ type: 'CLAUDE_UI_MOUNT', promptFocused: true, ...identity })
  const frame = { type: 'CLAUDE_UI_STATE' as const, resumeKey, ...identity, attachmentId, state: { status: 'rendering' as const } }
  actor.send(frame)
  const edit = { type: 'CLAUDE_PROMPT_EDIT' as const, ...identity, attachmentId, revision: 1, by: 'person' as const, text: 'tok', cursor: 3 }
  const query = { type: 'CLAUDE_PROMPT_AUTOCOMPLETE' as const, ...identity, attachmentId, revision: 1, text: 'tok', cursor: 3 }
  const prompt = { type: 'CLAUDE_PROMPT_STATE' as const, ...identity, attachmentId, result: { revision: 1, status: 'applied' as const, frame: { text: 'tok', cursor: 3 } } }
  const offer = { type: 'CLAUDE_PROMPT_COMPLETIONS' as const, ...identity, attachmentId, result: { revision: 1, status: 'ready' as const, result: { start: 0, suggestions: [{ text: 'token' }] } } }
  actor.send(edit); actor.send(query); actor.send(prompt); actor.send(offer)
  const view = () => actor.getSnapshot().context.nativeUiViews.view
  expect(view()?.prompt).toEqual(prompt.result)
  expect(view()?.completions).toEqual(offer.result)

  actor.send({ ...frame, attachmentId: 'replacement-attachment' })
  sent.mockClear()
  actor.send({ ...edit, revision: 2 }); actor.send({ ...query, revision: 2 })
  actor.send(prompt); actor.send(offer)
  expect(sent).not.toHaveBeenCalled()
  expect(view()?.prompt).toBeUndefined()
  expect(view()?.completions).toBeUndefined()
  expect(view()?.promptRevision).toBe(1)
  expect(view()?.completionRevision).toBe(1)
  actor.stop()
})

it('rejects foreign and superseded focus and clears a pending redirect when the person moves again', () => {
  const actor = createActor(nativeState).start(), identity = { mountId: 'view', threadId: 'thread' }
  actor.send({ type: 'CLAUDE_UI_MOUNT', promptFocused: true, ...identity })
  const attachmentId = 'current-attachment'
  const frame = { type: 'CLAUDE_UI_STATE' as const, ...identity, resumeKey, attachmentId, state: { status: 'rendering' as const } }
  actor.send(frame)
  const focus = { type: 'CLAUDE_UI_FOCUS' as const, ...identity, attachmentId, revision: 1, isHeld: true, focusId: 'one', by: 'person' as const }
  actor.send(focus); actor.send({ ...focus, revision: 2, focusId: 'two' })
  const reply = { type: 'CLAUDE_UI_FOCUS_STATE' as const, ...identity, attachmentId, result: { revision: 1, moved: true, focusId: 'old' } }
  actor.send(reply); expect(actor.getSnapshot().context.nativeUiViews.view?.focus).toBeUndefined()
  actor.send({ ...reply, threadId: 'foreign', result: { ...reply.result, revision: 2 } }); expect(actor.getSnapshot().context.nativeUiViews.view?.focus).toBeUndefined()
  actor.send({ ...reply, result: { revision: 2, moved: true, focusId: 'redirect' } }); expect(actor.getSnapshot().context.nativeUiViews.view?.focus?.focusId).toBe('redirect')
  const current = 'replacement-attachment'
  actor.send({ ...frame, attachmentId: current })
  expect(actor.getSnapshot().context.nativeUiViews.view?.focus).toBeUndefined()
  sent.mockClear()
  actor.send({ ...focus, revision: 3, isHeld: false })
  actor.send({ ...reply, result: { ...reply.result, revision: 2 } })
  expect(sent).not.toHaveBeenCalled()
  expect(actor.getSnapshot().context.nativeUiViews.view?.focus).toBeUndefined()
  actor.send({ ...focus, revision: 3, attachmentId: current })
  actor.send({ ...reply, attachmentId: current, result: { ...reply.result, revision: 3 } })
  expect(actor.getSnapshot().context.nativeUiViews.view?.focus?.focusId).toBe('old')
  actor.send({ type: 'CLAUDE_UI_UNMOUNT', ...identity }); actor.send(reply); expect(actor.getSnapshot().context.nativeUiViews).toEqual({})
  actor.stop()
})


it('routes only the current prompt host response and retires requests when the owner disconnects', () => {
  const actor = createActor(nativeState).start(), identity = { mountId: 'view', threadId: 'thread' }
  actor.send({ type: 'CLAUDE_UI_MOUNT', promptFocused: true, ...identity })
  const request = { requestId: 'request', revision: 1, expiresAt: Date.now() + 3000, kind: 'read' as const }
  actor.send({ type: 'CLAUDE_PROMPT_HOST_REQUEST', ...identity, threadId: 'foreign', request })
  expect(actor.getSnapshot().context.nativeUiViews.view?.promptHostRequest).toBeUndefined()
  actor.send({ type: 'CLAUDE_PROMPT_HOST_REQUEST', ...identity, request })
  actor.send({ type: 'CLAUDE_PROMPT_HOST_RESPONSE', ...identity, requestId: 'foreign', kind: 'read', box: { text: 'wrong', cursor: 0 } })
  expect(actor.getSnapshot().context.nativeUiViews.view?.promptHostRequest).toEqual(request)
  actor.send({ type: 'CLAUDE_PROMPT_HOST_RESPONSE', ...identity, requestId: request.requestId, kind: 'fill', filled: true })
  expect(actor.getSnapshot().context.nativeUiViews.view?.promptHostRequest).toEqual(request)
  actor.send({ type: 'CLAUDE_UI_STATE', resumeKey, ...identity, state: { status: 'disconnected' } })
  expect(actor.getSnapshot().context.nativeUiViews.view?.promptHostRequest).toBeUndefined()
  actor.stop()
})

it('forwards an Agent input once for its mounted thread and refuses foreign or retired slots', () => {
  const actor = createActor(nativeState).start(), identity = { mountId: 'agent-view', threadId: 'thread' }
  actor.send({ type: 'CLAUDE_UI_MOUNT', promptFocused: true, ...identity, nativeView: { ownerId: 'owner', sessionId: 'session', revision: 2, taskId: 'agent' } })
  const attachmentId = 'current-attachment'
  actor.send({ type: 'CLAUDE_UI_STATE', ...identity, resumeKey, attachmentId, state: { status: 'rendering' } })
  sent.mockClear()
  const input = { type: 'CLAUDE_UI_AGENT_INPUT' as const, ...identity, attachmentId, revision: 1, text: 'User reply' }
  actor.send({ ...input, threadId: 'foreign' })
  actor.send({ ...input, attachmentId: 'retired-attachment' })
  actor.send(input)
  actor.send({ type: 'CLAUDE_UI_UNMOUNT', ...identity }); actor.send({ ...input, revision: 2 })
  const inputs = sent.mock.calls.filter(call => JSON.stringify(call).includes('CLAUDE_UI_AGENT_INPUT'))
  expect(inputs).toHaveLength(1); expect(JSON.stringify(inputs)).toContain('User reply')
  actor.stop()
})

it('renews a native view using its issued credential and ignores an obsolete lease-expiry answer', () => {
  const actor = createActor(nativeState).start(), identity = { mountId: 'view', threadId: 'thread' }
  actor.send({ type: 'CLAUDE_UI_MOUNT', promptFocused: true, ...identity })
  actor.send({ type: 'CLAUDE_UI_STATE', ...identity, resumeKey, attachmentId: 'native-attachment', state: { status: 'live', tree: { kind: 'text', text: 'native' } } })
  sent.mockClear(); actor.send({ type: 'CLAUDE_UI_MOUNT', promptFocused: true, ...identity })
  expect(sent).toHaveBeenCalledWith(expect.objectContaining({ event: expect.objectContaining({ type: 'CLAUDE_UI_MOUNT', promptFocused: true, resumeKey }) }))
  sent.mockClear(); actor.send({ type: 'CLAUDE_UI_LEASE_EXPIRED', ...identity, resumeKey: 'old-key' })
  expect(sent).not.toHaveBeenCalled(); expect(actor.getSnapshot().context.nativeUiViews.view?.resumeKey).toBe(resumeKey)
  actor.send({ type: 'CLAUDE_UI_LEASE_EXPIRED', ...identity, resumeKey })
  expect(actor.getSnapshot().context.nativeUiViews.view?.resumeKey).toBeUndefined()
  expect(sent).toHaveBeenLastCalledWith(expect.objectContaining({ event: expect.objectContaining({ type: 'CLAUDE_UI_MOUNT', promptFocused: true, resumeKey: undefined }) }))
  actor.stop()
})
it('resumes active native UI and terminal views on subscription startup without losing mount context', () => {
  const actor = createActor(nativeState).start(), mount = { type: 'CLAUDE_UI_MOUNT' as const, promptFocused: true, mountId: 'view', threadId: 'thread', messageIds: ['message'], userExpansion: { message: true } }
  actor.send(mount); actor.send({ type: 'CLAUDE_TERMINAL_MOUNT', threadId: 'thread', mountId: 'terminal' })
  actor.send({ type: 'CLAUDE_UI_STATE', mountId: 'view', threadId: 'thread', resumeKey, attachmentId: 'native', state: { status: 'live', tree: { kind: 'text', text: 'current' } } })
  sent.mockClear()
  actor.send({ type: 'SURFACE_STARTED', ownsAppLayout: true })
  expect(sent).toHaveBeenCalledWith(expect.objectContaining({ event: { ...mount, resumeKey } }))
  expect(sent).toHaveBeenCalledWith(expect.objectContaining({ event: { type: 'CLAUDE_TERMINAL_MOUNT', threadId: 'thread', mountId: 'terminal' } }))
  expect(actor.getSnapshot().context.nativeUiViews.view?.attachmentId).toBe('native')
  actor.stop()
})
it('carries the issued lease when a native view closes after its connection changes', () => {
  const actor = createActor(nativeState).start(), identity = { mountId: 'view', threadId: 'thread' }
  actor.send({ type: 'CLAUDE_UI_MOUNT', promptFocused: true, ...identity })
  actor.send({ type: 'CLAUDE_UI_STATE', ...identity, resumeKey, attachmentId: 'native', state: { status: 'live', tree: { kind: 'text', text: 'current' } } })
  sent.mockClear(); actor.send({ type: 'CLAUDE_UI_UNMOUNT', ...identity })
  expect(sent).toHaveBeenLastCalledWith(expect.objectContaining({ event: { type: 'CLAUDE_UI_UNMOUNT', ...identity, resumeKey } }))
  expect(actor.getSnapshot().context.nativeUiViews.view).toBeUndefined(); actor.stop()
})

it('defers replaced-actor cleanup to accepted startup data and drains it once', () => {
  takeClaudeUiRetirements(); sent.mockClear()
  const release = { threadId: 'thread-old', mountId: 'old-view', resumeKey }
  queueClaudeUiRetirement(release); queueClaudeUiRetirement(release)
  const actor = createActor(nativeState).start()
  expect(sent.mock.calls.filter(([message]) => message.event.type === 'CLAUDE_UI_UNMOUNT')).toHaveLength(0)
  const startup = { type: 'SURFACE_STARTED' as const, ownsAppLayout: true }
  actor.send(startup)
  expect(sent.mock.calls.filter(([message]) => message.event.type === 'CLAUDE_UI_UNMOUNT').map(([message]) => message.event)).toEqual([{ type: 'CLAUDE_UI_UNMOUNT', ...release }])
  actor.send(startup)
  expect(sent.mock.calls.filter(([message]) => message.event.type === 'CLAUDE_UI_UNMOUNT')).toHaveLength(1)
  queueClaudeUiRetirement({ ...release, mountId: 'late-old-view' })
  actor.send({ type: 'CLAUDE_UI_MOUNT', promptFocused: true, threadId: 'current-thread', mountId: 'new-view' })
  actor.send({ type: 'CLAUDE_UI_STATE', threadId: 'current-thread', mountId: 'new-view', resumeKey, state: { status: 'live', tree: { kind: 'text', text: 'ready' } } })
  expect(sent.mock.calls.filter(([message]) => message.event.type === 'CLAUDE_UI_UNMOUNT').map(([message]) => message.event.mountId)).toEqual(['old-view', 'late-old-view'])
  expect(takeClaudeUiRetirements()).toEqual([])
  actor.stop()
})


it('loads native permission phase on cold thread selection without overwriting a staged phase on refresh', () => {
  const edit = repository.threadCommands.create({topic:'Saved native edit',instructions:''})
  repository.threadCommands.update(edit.id,{context:{claudeCode:{sessionId:'saved-edit',permissionMode:'acceptEdits'}}})
  const plan = repository.threadCommands.create({topic:'Saved native plan',instructions:''})
  repository.threadCommands.update(plan.id,{context:{claudeCode:{sessionId:'saved-plan',permissionMode:'plan'}}})
  const actor = createActor(nativeState).start()
  loadChat(actor,edit.id)
  expect(actor.getSnapshot().context.phase).toBe('Edit')
  actor.send({type:'STAGE_CLAUDE_PHASE',phase:'Plan'})
  loadChat(actor,edit.id)
  expect(actor.getSnapshot().context.phase).toBe('Plan')
  loadChat(actor,plan.id)
  expect(actor.getSnapshot().context.phase).toBe('Plan')
  loadChat(actor,edit.id,{forcedMode:'Claude Code'})
  expect(actor.getSnapshot().context.phase).toBe('Plan')
  expect(actor.getSnapshot().context.phase).toBe('Plan')
  actor.send({type:'SET_PHASE',source:'native',threadId:edit.id,phase:'Edit'})
  expect(actor.getSnapshot().context.phase).toBe('Plan')
  const first = readClaudeComposerPhase(edit.id)!
  actor.send({type:'STAGE_CLAUDE_PHASE',phase:'Edit'})
  commitClaudeComposerPhase(edit.id,first.revision)
  expect(readClaudeComposerPhase(edit.id)?.phase).toBe('Edit')
  commitClaudeComposerPhase(edit.id,readClaudeComposerPhase(edit.id)!.revision)
  actor.send({type:'STAGE_CLAUDE_PHASE',phase:'Edit'})
  actor.send({type:'SET_PHASE',threadId:edit.id,phase:'Plan'})
  expect(actor.getSnapshot().context.phase).toBe('Plan')
  expect(readClaudeComposerPhase(edit.id)).toBeUndefined()
  actor.stop()
})


it('restores each saved Claude phase across thread switches and sends in the restored phase', () => {
  const edit = repository.threadCommands.create({topic:'Previous Edit conversation',instructions:''})
  repository.threadCommands.update(edit.id,{context:{claudeCode:{sessionId:'saved-edit',permissionMode:'acceptEdits'}}})
  const plan = repository.threadCommands.create({topic:'Inherited Plan conversation',instructions:''})
  repository.threadCommands.update(plan.id,{context:{claudeCode:{sessionId:'saved-plan',permissionMode:'plan'}}})
  const actor=createActor(nativeState).start()
  try {
    loadChat(actor,edit.id,{forcedMode:'Claude Code'})
    actor.send({type:'SET_PHASE',phase:'Edit'})
    loadChat(actor,plan.id,{forcedMode:'Claude Code'})
    expect(actor.getSnapshot().context.phase).toBe('Plan')
    sent.mockClear()
    actor.send({type:'SEND_MESSAGE',text:'Continue the restored plan'})
    expect(sent).toHaveBeenCalledWith(expect.objectContaining({
      event:expect.objectContaining({type:'USER_MSG',threadId:plan.id,phase:'Plan'}),
    }),expect.any(Function))
    loadChat(actor,edit.id,{forcedMode:'Claude Code'})
    expect(actor.getSnapshot().context.phase).toBe('Edit')
    actor.send({type:'SET_MODE',mode:'Codex'})
    actor.send({type:'SET_PHASE',phase:'Default'})
    loadChat(actor,plan.id,{forcedMode:'Codex'})
    expect(actor.getSnapshot().context.phase).toBe('Default')
  } finally { actor.stop() }
})

it('keeps a loaded native phase when startup hydration arrives later', () => {
  const thread = repository.threadCommands.create({topic:'Cold native',instructions:''})
  repository.threadCommands.update(thread.id,{context:{claudeCode:{sessionId:'saved',permissionMode:'default'}}})
  const data={...repository.chatQueries.chatPage(thread.id,50)!,forcedMode:'Claude Code'}
  const actor=createActor(nativeState).start()
  loadChat(actor,thread.id,{forcedMode:data.forcedMode})
  expect(actor.getSnapshot().context.phase).toBe('Edit')
  actor.send({ type: 'made.chatStart', key: 'startup', outcome: { ok: true, value: { ...repository.chatQueries.chatStart(), currentThreadId: thread.id, tabs: [] } } })
  expect(actor.getSnapshot().context.phase).toBe('Edit')
  actor.stop()
})

it('passes the selected phase to an explicit print Send and retires leftover native staging',()=>{
 const thread=repository.threadCommands.create({topic:'Return to print',instructions:''})
 repository.threadCommands.update(thread.id,{context:{claudeCode:{sessionId:'saved-plan',permissionMode:'plan'}}})
 const actor=createActor(nativeState).start()
 loadChat(actor,thread.id)
 actor.send({type:'STAGE_CLAUDE_PHASE',phase:'Edit'})
 expect(readClaudeComposerPhase(thread.id)?.phase).toBe('Edit')
 actor.send({type:'SET_MODE',mode:'Birth'});actor.send({type:'SET_MODE',mode:'Claude Code'})
 expect(actor.getSnapshot().context.phase).toBe('Edit')
 sent.mockClear();actor.send({type:'SEND_MESSAGE',text:'Continue in print Edit'})
 expect(sent).toHaveBeenCalledWith(expect.objectContaining({
  event: expect.objectContaining({ type: 'USER_MSG', threadId: thread.id, phase: 'Edit', text: 'Continue in print Edit' }),
 }), expect.any(Function))
 expect(readClaudeComposerPhase(thread.id)).toBeUndefined();expect(actor.getSnapshot().context.phase).toBe('Edit');actor.stop()
})

it('keeps native key acknowledgements in their mounted thread and ignores older or retired replies', () => {
  const actor = createActor(nativeState).start(), identity = { mountId: 'key-view', threadId: 'thread' }
  actor.send({ type: 'CLAUDE_UI_MOUNT', promptFocused: true, ...identity })
  const attachmentId = 'first-attachment'
  const state = { type: 'CLAUDE_UI_STATE' as const, ...identity, attachmentId, resumeKey: 'resume', state: { status: 'connecting' as const } }
  actor.send(state)
  const result = { type: 'CLAUDE_UI_KEY_RESULT' as const, ...identity, attachmentId, sequence: 2, handled: true }
  actor.send({ ...result, threadId: 'foreign' })
  expect(actor.getSnapshot().context.nativeUiViews[identity.mountId]?.actionKeyResult).toBeUndefined()
  actor.send(result)
  expect(actor.getSnapshot().context.nativeUiViews[identity.mountId]?.actionKeyResult).toMatchObject({ sequence: 2, handled: true })
  actor.send({ ...result, sequence: 1, handled: false })
  expect(actor.getSnapshot().context.nativeUiViews[identity.mountId]?.actionKeyResult?.sequence).toBe(2)

  const replacementId = 'replacement-attachment'
  actor.send({ ...state, attachmentId: replacementId })
  actor.send({ ...result, sequence: 3 })
  expect(actor.getSnapshot().context.nativeUiViews[identity.mountId]?.actionKeyResult).toBeUndefined()
  actor.send({ ...result, sequence: 1, attachmentId: replacementId })
  expect(actor.getSnapshot().context.nativeUiViews[identity.mountId]?.actionKeyResult?.sequence).toBe(1)

  actor.send({ type: 'CLAUDE_UI_UNMOUNT', ...identity })
  actor.send({ ...result, sequence: 3 })
  expect(actor.getSnapshot().context.nativeUiViews[identity.mountId]).toBeUndefined()
  actor.stop()
})

it('retains native MCP form acknowledgments only in the live addressed terminal view', () => {
  const actor = createActor(nativeState).start(), identity = { mountId: 'mcp-view', threadId: 'thread' }
  actor.send({ type: 'CLAUDE_TERMINAL_MOUNT', ...identity })
  const reply = { type: 'CLAUDE_TERMINAL_STATE' as const, ...identity, opening: false, output: [], mcpOperation: { sequence: 1, status: 'done' as const } }
  actor.send({ ...reply, threadId: 'foreign' })
  expect(actor.getSnapshot().context.nativeTerminalViews[identity.mountId]?.mcpOperation).toBeUndefined()
  actor.send(reply)
  expect(actor.getSnapshot().context.nativeTerminalViews[identity.mountId]?.mcpOperation).toEqual(reply.mcpOperation)
  actor.send({ type: 'CLAUDE_TERMINAL_UNMOUNT', ...identity }); actor.send(reply)
  expect(actor.getSnapshot().context.nativeTerminalViews[identity.mountId]).toBeUndefined()
  actor.stop()
})


it('shows a teammate reconnect offers only in the addressed live window until the offer retires', () => {
  const actor = createActor(nativeState).start()
  const identity = {mountId:'teammate-view', threadId:'thread'}
  const teammateReconnects = [
    {ownerId:'owner', sessionId:'session', taskId:'worker', name:'Reviewer'},
    {ownerId:'owner', sessionId:'session', taskId:'other-worker', name:'Editor'},
  ]
  const reply = {type:'CLAUDE_TERMINAL_STATE' as const, ...identity, opening:false, output:[], teammateReconnects}
  const projected = () => actor.getSnapshot().context.nativeTerminalViews[identity.mountId]?.teammateReconnects
  actor.send({type:'CLAUDE_TERMINAL_MOUNT', ...identity})
  actor.send({...reply, threadId:'another-thread'})
  expect(projected()).toBeUndefined()
  actor.send(reply)
  expect(projected()).toEqual(teammateReconnects)
  actor.send({...reply, teammateReconnects:undefined})
  expect(projected()).toBeUndefined()
  actor.send({type:'CLAUDE_TERMINAL_UNMOUNT', ...identity})
  actor.send(reply)
  expect(projected()).toBeUndefined()
  actor.stop()
})

it('retains Stop acknowledgements only in the live addressed terminal view', () => {
  const actor = createActor(nativeState).start(), identity = { mountId: 'stop-view', threadId: 'thread' }
  actor.send({ type: 'CLAUDE_TERMINAL_MOUNT', ...identity })
  const reply = { type: 'CLAUDE_TERMINAL_STATE' as const, ...identity, opening: false, output: [], stop: { ownerId: 'owner', revision: 1, status: 'pending' as const } }
  actor.send({ ...reply, threadId: 'foreign' })
  expect(actor.getSnapshot().context.nativeTerminalViews[identity.mountId]?.stop).toBeUndefined()
  actor.send(reply)
  expect(actor.getSnapshot().context.nativeTerminalViews[identity.mountId]?.stop).toEqual(reply.stop)
  actor.send({ ...reply, stop: { ...reply.stop, status: 'done' } })
  expect(actor.getSnapshot().context.nativeTerminalViews[identity.mountId]?.stop?.status).toBe('done')
  actor.send({ type: 'CLAUDE_TERMINAL_UNMOUNT', ...identity }); actor.send(reply)
  expect(actor.getSnapshot().context.nativeTerminalViews[identity.mountId]).toBeUndefined()
  actor.stop()
})


it('projects notice pending and failure feedback only into the live addressed terminal view', () => {
  const actor = createActor(nativeState).start(), identity = { mountId: 'notice-view', threadId: 'thread' }
  actor.send({ type: 'CLAUDE_TERMINAL_MOUNT', ...identity })
  const reply = { type: 'CLAUDE_TERMINAL_STATE' as const, ...identity, opening: false, output: [], noticeAnswer: { id: 'notice', revision: 'revision', status: 'pending' as const } }
  actor.send({ ...reply, threadId: 'foreign' })
  expect(actor.getSnapshot().context.nativeTerminalViews[identity.mountId]?.noticeAnswer).toBeUndefined()
  actor.send(reply)
  expect(actor.getSnapshot().context.nativeTerminalViews[identity.mountId]?.noticeAnswer).toEqual(reply.noticeAnswer)
  actor.send({ ...reply, noticeAnswer: { ...reply.noticeAnswer, status: 'error', problem: 'Native notice changed' } })
  expect(actor.getSnapshot().context.nativeTerminalViews[identity.mountId]?.noticeAnswer).toEqual({ ...reply.noticeAnswer, status: 'error', problem: 'Native notice changed' })
  actor.send({ ...reply, noticeAnswer: undefined })
  expect(actor.getSnapshot().context.nativeTerminalViews[identity.mountId]?.noticeAnswer).toBeUndefined()
  actor.send({ type: 'CLAUDE_TERMINAL_UNMOUNT', ...identity }); actor.send(reply)
  expect(actor.getSnapshot().context.nativeTerminalViews[identity.mountId]).toBeUndefined()
  actor.stop()
})

it('keeps a replacement background process when the same mount receives an older reply receipt', () => {
  const actor = createActor(nativeState).start()
  const identity = { mountId: 'background-view', threadId: 'thread' }
  const base = { type: 'CLAUDE_TERMINAL_STATE' as const, ...identity, opening: false, output: [] }
  const job = { id: '11111111', sessionId: 'child', cwd: '/owned', state: 'working' as const, pid: 119 }
  const old = { sessionId: 'parent', continuedInSessionId: 'child', revision: 2, operation: 'reply' as const, status: 'done' as const, session: job }
  const fresh = { ...old, revision: 3, operation: 'refresh' as const, session: { ...job, pid: 120 } }
  const view = () => actor.getSnapshot().context.nativeTerminalViews[identity.mountId]
  try {
    actor.send({ type: 'CLAUDE_TERMINAL_MOUNT', ...identity })
    actor.send({ ...base, background: fresh, canReplyBackground: true })
    actor.send({ ...base, background: old, canReplyBackground: false })
    expect(view()?.background).toEqual(fresh)
    expect(view()?.canReplyBackground).toBe(true)
  } finally { actor.stop() }
})

it('forwards the mounted background Agent request and clears its selection when the worker is replaced', () => {
  const actor = createActor(nativeState).start()
  const identity = {mountId: 'background-agent-view', threadId: 'thread'}
  const worker = {ownerId: 'one', parentSessionId: 'parent', sessionId: 'active', jobSessionId: 'child', jobId: 'job', pid: 119, processStart: 'start'}
  const background = {sessionId: 'parent', continuedInSessionId: 'child', revision: 2, operation: 'refresh' as const, status: 'done' as const, desktop: worker}
  const backgroundAgent = {worker, selection: {taskId: 'agent', revision: 4, selectionId: resumeKey}, status: 'done' as const}
  const snapshot = {type: 'CLAUDE_TERMINAL_STATE' as const, ...identity, opening: false, output: []}
  const open = {type: 'CLAUDE_BACKGROUND_AGENT' as const, ...identity, operation: 'open' as const, taskId: 'agent', worker}
  try {
    actor.send({type: 'CLAUDE_TERMINAL_MOUNT', ...identity})
    sent.mockClear()
    actor.send({...open, threadId: 'foreign'})
    actor.send(open)
    expect(sent.mock.calls.filter(([message]) => message.event.type === open.type).map(([message]) => message.event)).toEqual([open])
    actor.send({...snapshot, background, backgroundAgent})
    const selected = () => actor.getSnapshot().context.nativeTerminalViews[identity.mountId]?.backgroundAgent
    expect(selected()).toEqual(backgroundAgent)
    actor.send({...snapshot, background: {...background, revision: 1}})
    expect(selected()).toEqual(backgroundAgent)
    actor.send({...snapshot, background: {...background, revision: 3, desktop: {...worker, ownerId: 'two'}}, backgroundAgent})
    expect(selected()).toBeUndefined()
  } finally { actor.stop() }
})
