import { action as welcome } from '../../../../src/content/actions/onboarding/steps/handle-welcome-step.ts'
import { action as onboardImport } from '../../../../src/content/actions/onboarding/steps/handle-cc-import-threads-step.ts'
import { chatService } from '#features/threads/be/services/chat.ts'
import { importedSessionMetadata } from '../../../../src/content/actions/claude-code/_helpers/session-import.ts'
import { expect, it, vi } from 'vitest'
import { mockService } from '@apackdev/testing/harness'
import { services, type Services } from '#generated/services.ts'
import { repository } from '#generated/repository.ts'
import { action } from '../../../../src/content/actions/claude-code/cc-session-ops.ts'

for (const live of [false, true]) it(`reopens the represented session without duplicating history or its owner (live: ${live})`, async () => {
 const source=repository.threadCommands.create({topic:'Source',instructions:''})
 const caller=repository.threadCommands.create({topic:'Caller',instructions:''})
 repository.threadCommands.update(source.id,{context:{claudeCode:{sessionId:'native-session',cwd:'/fixture'}}})
 const original=repository.chatCommands.addMessage({threadId:source.id,sender:'assistant',text:'Native answer',context:{cliUuid:'native-uuid'}})
 const read=vi.fn(),create=vi.fn(),open=vi.fn()
 mockService<Services,'cli'>('cli',{claudeCode:{ profile: () => ({configDir:'/fixture/claude-profile'}),listSessions:vi.fn(async()=>[{id:'native-session',cwd:'/fixture'}]),viewSession:read,getNativeTerminal:vi.fn((id:string)=>live&&id===source.id?{state:{sessionId:'native-session'}}:undefined),getConversation:vi.fn()} as never})
 mockService<Services,'chat'>('chat',{createThread:create,sendBlockMessage:vi.fn(),showThread:open})
 await action({command:'cc-resume',text:'native-session',threadId:caller.id},services)
 expect(open).toHaveBeenCalledWith(source.id);expect(create).not.toHaveBeenCalled();expect(read).not.toHaveBeenCalled()
 expect(repository.chatQueries.threadData(source.id)?.messages?.map(m=>m.id)).toEqual([original.id])
})
it('does not reopen a staged fork as the original saved session', async () => {
 const fork=repository.threadCommands.create({topic:'Pending fork',instructions:''})
 repository.threadCommands.update(fork.id,{context:{claudeCode:{sessionId:'native-session',cwd:'/fixture',forkFrom:{sessionId:'native-session'}}}})
 const transcript=vi.fn(async()=>[{type:'cost-state',totalCostUSD:1.25}]),open=vi.fn(),create=vi.fn((opts:{topic:string;instructions:string})=>repository.threadCommands.create(opts))
 mockService<Services,'cli'>('cli',{claudeCode:{ profile: () => ({configDir:'/fixture/claude-profile'}),listSessions:vi.fn(async()=>[{id:'native-session',cwd:'/fixture'}]),viewSession:transcript,getNativeTerminal:vi.fn(),getConversation:vi.fn()} as never})
 mockService<Services,'threads'>('threads',{updateChatState:vi.fn()})
 mockService<Services,'chat'>('chat',{...chatService,sendBlockMessage:vi.fn(),showThread:open,createThread:create})
 await action({command:'cc-resume',text:'native-session',threadId:fork.id},services)
 expect(transcript).toHaveBeenCalledWith('native-session',{cwd:'/fixture',env:{CLAUDE_CONFIG_DIR:'/fixture/claude-profile'}})
 expect(create).toHaveBeenCalledOnce();const imported=create.mock.results[0]!.value.id
 expect(open).toHaveBeenCalledWith(imported)
 expect(repository.threadQueries.byId(fork.id)?.context?.claudeCode?.forkFrom).toBeDefined()
 expect(repository.threadQueries.byId(imported)?.context?.claudeCode?.forkFrom).toBeUndefined()
 expect(repository.threadQueries.byId(imported)?.context?.claudeCode?.totalCostUsd).toBe(1.25)
})

it('bulk import retains native cumulative cost without charging a new turn', async () => {
 const caller=repository.threadCommands.create({topic:'Import',instructions:''})
 const transcript=[{type:'cost-state',totalCostUSD:0.5},{type:'cost-state',totalCostUSD:1.25},{type:'cost-state',totalCostUSD:-1},{type:'cost-state',totalCostUSD:Number.NaN}]
 mockService<Services,'cli'>('cli',{claudeCode:{ profile: () => ({configDir:'/fixture/claude-profile'}),listSessions:vi.fn(async()=>[{id:'saved-native',cwd:'/fixture'}]),viewSession:vi.fn(async()=>transcript),getNativeTerminal:vi.fn(),getConversation:vi.fn()} as never})
 mockService<Services,'chat'>('chat',{...chatService,sendBlockMessage:vi.fn(()=>({messageId:'Message-progress' as const})),updateMessageState:vi.fn()})
 await action({command:'cc-import',threadId:caller.id},services)
 const imported=repository.threadQueries.all().find(t=>t.context?.claudeCode?.sessionId==='saved-native')
 expect(imported?.context?.claudeCode).toMatchObject({cwd:'/fixture',totalCostUsd:1.25})
});

it('projects native model, turn UUIDs, tools and timestamps without counting tool-result or meta inputs', () => {
 const user={type:'user',uuid:'human',timestamp:'2026-10-18T01:00:00Z',message:{content:'Hello'}}
 expect(importedSessionMetadata([user,user,{type:'user',uuid:'tool',message:{content:[{type:'tool_result'}]}},{type:'user',isMeta:true,message:{content:'Meta'}},{type:'assistant',timestamp:'2026-10-18T01:00:02Z',message:{model:'native-model',content:[{type:'tool_use',id:'tool-id'}]}},{type:'assistant',message:{model:'<synthetic>',content:[{type:'tool_use',id:'tool-id'}]}},{type:'cost-state',totalCostUSD:1.25}], 'native-session', '/fixture')).toEqual({nativeLaunch:{sessionId:'native-session',cwd:'/fixture'},model:'native-model',turns:1,toolCallCount:1,startedAt:Date.parse('2026-10-18T01:00:00Z'),lastTurnAt:Date.parse('2026-10-18T01:00:02Z'),totalCostUsd:1.25,useWorktree:false,sessionWorktree:false})
});

it('keeps saved compaction out of the turn count and last-turn timestamp', () => {
 const transcript=[
  {type:'user',uuid:'human',timestamp:'2026-10-18T01:00:00Z',message:{content:'Review the release'}},
  {type:'assistant',timestamp:'2026-10-18T01:00:02Z',message:{model:'native-model',content:[{type:'text',text:'Ready'}]}},
  {type:'system',subtype:'compact_boundary',timestamp:'2026-10-18T01:30:00Z',content:'Conversation compacted'},
  {type:'user',uuid:'summary',isCompactSummary:true,isVisibleInTranscriptOnly:true,timestamp:'2026-10-18T01:30:00Z',message:{content:'Recovered release context'}},
 ];
 expect(importedSessionMetadata(transcript,'native-session')).toMatchObject({
  turns:1,model:'native-model',lastTurnAt:Date.parse('2026-10-18T01:00:02Z'),
 });
});

it('onboarding imports the same native metadata into thread context and remains idempotent', async () => {
 const caller=repository.threadCommands.create({topic:'Onboarding',instructions:''})
 repository.threadCommands.update(caller.id,{context:{onboarding:{step:'import-threads',threadId:caller.id,pendingMessageId:'Message-choice',data:{ccSessionCount:1}}}})
 const transcript=[{type:'user',sessionId:'11111111-1111-1111-1111-111111111111',uuid:'22222222-2222-2222-2222-222222222222',timestamp:'2026-10-18T01:00:00Z',message:{role:'user',content:'Hello'}},{type:'assistant',sessionId:'11111111-1111-1111-1111-111111111111',uuid:'33333333-3333-3333-3333-333333333333',timestamp:'2026-10-18T01:00:02Z',message:{model:'native-model',content:[{type:'text',text:'Answer'}]}},{type:'cost-state',totalCostUSD:1.25}]
 mockService<Services,'cli'>('cli',{claudeCode:{ profile: () => ({configDir:'/fixture/claude-profile'}),listAllSessions:vi.fn(async()=>[{id:'11111111-1111-1111-1111-111111111111',cwd:'/fixture'}]),viewSession:vi.fn(async()=>transcript),getNativeTerminal:vi.fn(),getConversation:vi.fn()} as never})
 mockService<Services,'threads'>('threads',{updateChatState:vi.fn()})
 mockService<Services,'chat'>('chat',{...chatService,sendChoiceBlock:vi.fn(()=>({messageId:'Message-choice' as const}))})
 await onboardImport({threadId:caller.id,response:['cc']},services)
 const imported=repository.threadQueries.all().find(t=>t.context?.claudeCode?.sessionId==='11111111-1111-1111-1111-111111111111')
 expect(imported?.context?.claudeCode).toMatchObject({cwd:'/fixture',model:'native-model',turns:1,totalCostUsd:1.25,startedAt:Date.parse('2026-10-18T01:00:00Z'),lastTurnAt:Date.parse('2026-10-18T01:00:02Z')})
 expect(repository.chatQueries.threadData(imported!.id)?.messages?.map(m=>m.context?.cliUuid)).toEqual(['22222222-2222-2222-2222-222222222222','33333333-3333-3333-3333-333333333333'])
 await onboardImport({threadId:caller.id,response:['cc']},services)
 expect(repository.threadQueries.all().filter(t=>t.context?.claudeCode?.sessionId==='11111111-1111-1111-1111-111111111111')).toHaveLength(1)
});

it('offers saved local Claude sessions during onboarding even when authentication is unavailable', async () => {
 const caller=repository.threadCommands.create({topic:'Onboarding',instructions:''})
 repository.threadCommands.update(caller.id,{context:{onboarding:{step:'welcome',threadId:caller.id,pendingMessageId:'Message-choice',data:{}}}})
 const list=vi.fn(async()=>[{id:'local-session',cwd:'/fixture'}]),choice=vi.fn(()=>({messageId:'Message-choice' as const}))
 mockService<Services,'cli'>('cli',{testCli:vi.fn(async(provider:string)=>(provider==='claude-code'?{success:true as const,resolvedPath:'/fixture/claude'}:{success:false as const,error:'Not installed'})),claudeCode:{authStatus:vi.fn(async()=>({authenticated:false})),listAllSessions:list} as never})
 mockService<Services,'threads'>('threads',{updateChatState:vi.fn()})
 mockService<Services,'chat'>('chat',{sendBlockMessage:vi.fn(),sendChoiceBlock:choice})
 await welcome({threadId:caller.id},services)
 expect(list).toHaveBeenCalled();expect(choice).toHaveBeenCalledWith(expect.objectContaining({choices:[{id:'/fixture',label:'fixture',description:'/fixture'}]}))
 expect(repository.threadQueries.byId(caller.id)?.context?.onboarding).toMatchObject({step:'projects',data:{authenticated:false,ccSessionCount:1}})
});

it('resumes identical native IDs only within the caller profile', async () => {
 const source=repository.threadCommands.create({topic:'Shared session',instructions:''})
 const caller=repository.threadCommands.create({topic:'Owned profile',instructions:''})
 repository.threadCommands.update(source.id,{context:{claudeCode:{sessionId:'native-session',cwd:'/fixture',profile:{configDir:'/shared'}}}})
 repository.threadCommands.update(caller.id,{context:{claudeCode:{profile:{configDir:'/owned'}}}})
 const read=vi.fn(async()=>[]),open=vi.fn()
 mockService<Services,'cli'>('cli',{claudeCode:{profile:()=>({configDir:'/new-default'}),listSessions:vi.fn(async()=>[{id:'native-session',cwd:'/fixture'}]),viewSession:read,getNativeTerminal:vi.fn(),getConversation:vi.fn()} as never})
 mockService<Services,'threads'>('threads',{updateChatState:vi.fn()})
 mockService<Services,'chat'>('chat',{...chatService,sendBlockMessage:vi.fn(),showThread:open})
 const result=await action({command:'cc-resume',text:'native-session',threadId:caller.id},services)
 expect(result.text).toContain('Session resumed:')
 expect(open).not.toHaveBeenCalled()
 expect(read).toHaveBeenCalledWith('native-session',{cwd:'/fixture',env:{CLAUDE_CONFIG_DIR:'/owned'}})
 expect(repository.threadQueries.byId(caller.id)?.context?.claudeCode).toMatchObject({sessionId:'native-session',profile:{configDir:'/owned'}})
 expect(repository.threadQueries.byId(source.id)?.context?.claudeCode?.profile?.configDir).toBe('/shared')
})

it('excludes native legacy command records from imported human turns without excluding real user literals or media', () => {
 const sessionId='11111111-1111-1111-1111-111111111111';
 const user=(uuid:string,content:unknown,extra={})=>({type:'user',sessionId,uuid,message:{content},...extra});
 const command='<command-name>/background</command-name><command-message>background</command-message><command-args>Review</command-args>';
 const stdout='<local-command-stdout>(no content)</local-command-stdout>';
 const rows=[user('human','Review the release'),user('command',command,{entrypoint:'cli'}),user('stdout',stdout,{entrypoint:'cli'})];
 expect(importedSessionMetadata(rows,sessionId).turns).toBe(1);
 expect(importedSessionMetadata([user('literal',stdout,{entrypoint:'cli',origin:{kind:'human'}}),user('quoted','Explain '+stdout,{entrypoint:'cli'}),user('media',[{type:'text',text:stdout},{type:'image',source:{type:'base64',data:'YWJj',media_type:'image/png'}}],{entrypoint:'cli'})],sessionId).turns).toBe(3);
});

it.each(['cc-resume','cc-import','onboarding'])('reuses a conversation published by %s while Resume reads the journal', async winner => {
 const sessionId='11111111-1111-4111-8111-111111111111'
 const uuid='22222222-2222-4222-8222-222222222222'
 const caller=repository.threadCommands.create({topic:'Resume window',instructions:''})
 const other=repository.threadCommands.create({topic:'Other window',instructions:''})
 if (winner==='onboarding') repository.threadCommands.update(other.id,{
  context:{onboarding:{step:'import-threads',threadId:other.id,pendingMessageId:'Message-choice',data:{ccSessionCount:1}}},
 })
 const session={id:sessionId,cwd:'/fixture'}
 const transcript=[{sessionId,uuid,type:'user',message:{role:'user',content:'Original saved prompt'}}]
 const started=Promise.withResolvers<void>()
 const held=Promise.withResolvers<typeof transcript>()
 const read=vi.fn(async()=>transcript).mockImplementationOnce(()=>{
  started.resolve()
  return held.promise
 })
 const open=vi.fn()
 mockService<Services,'cli'>('cli',{claudeCode:{
  profile:()=>({configDir:'/fixture/profile'}),listSessions:vi.fn(async()=>[session]),listAllSessions:vi.fn(async()=>[session]),
  viewSession:read,getNativeTerminal:vi.fn(),getConversation:vi.fn(),
 } as never})
 mockService<Services,'threads'>('threads',{updateChatState:vi.fn()})
 mockService<Services,'chat'>('chat',{...chatService,showThread:open,sendBlockMessage:vi.fn(()=>({messageId:'Message-progress' as const})),
  updateMessageState:vi.fn(),sendChoiceBlock:vi.fn(()=>({messageId:'Message-choice' as const})),
 })

 const resume=action({command:'cc-resume',text:sessionId,threadId:caller.id},services)
 await started.promise
 try {
  if(winner==='onboarding') await onboardImport({threadId:other.id,response:['cc']},services)
  else await action({command:winner,text:sessionId,threadId:other.id},services)
 } finally {
  held.resolve(transcript)
 }

 const result=await resume
 expect(result.text).toContain('Continuing the existing app conversation')
 const represented=repository.threadQueries.all().filter(thread=>thread.context?.claudeCode?.sessionId===sessionId)
 expect(represented).toHaveLength(1)
 expect(open).toHaveBeenLastCalledWith(represented[0]!.id)
 expect(repository.chatQueries.threadData(represented[0]!.id)?.messages?.map(message=>message.context?.cliUuid)).toEqual([uuid])
 expect(repository.threadQueries.byId(caller.id)?.context?.claudeCode?.sessionId).toBeUndefined()
})

it.each(['cc-resume', 'cc-import', 'onboarding'])('retains an original worktree on %s', async route => {
  const caller = repository.threadCommands.create({ topic: 'Import worktree', instructions: '' })
  const sessionId = '11111111-1111-4111-8111-111111111111'
  const originalCwd = '/fixture/project'
  const cwd = originalCwd + '/.claude/worktrees/release'
  const session = { id: sessionId, cwd }
  const transcript = [
    { type: 'worktree-state', sessionId, worktreeSession: { sessionId, originalCwd, worktreePath: cwd } },
    { type: 'user', sessionId, uuid: '22222222-2222-4222-8222-222222222222', cwd,
      message: { role: 'user', content: 'Check the release notes' } },
  ];
  if (route === 'onboarding') repository.threadCommands.update(caller.id, {
    context: { onboarding: { step: 'import-threads', threadId: caller.id, pendingMessageId: 'Message-choice', data: { ccSessionCount: 1 } } },
  })
  mockService<Services, 'cli'>('cli', { claudeCode: {
    profile: () => ({ configDir: '/fixture/profile' }),
    listSessions: vi.fn(async () => [session]), listAllSessions: vi.fn(async () => [session]),
    viewSession: vi.fn(async () => transcript), getNativeTerminal: vi.fn(), getConversation: vi.fn(),
  } as never })
  mockService<Services, 'threads'>('threads', { updateChatState: vi.fn() })
  mockService<Services, 'chat'>('chat', { ...chatService, showThread: vi.fn(),
    sendBlockMessage: vi.fn(() => ({ messageId: 'Message-progress' as const })),
    updateMessageState: vi.fn(), sendChoiceBlock: vi.fn(() => ({ messageId: 'Message-choice' as const })),
  })

  if (route === 'onboarding') await onboardImport({ threadId: caller.id, response: ['cc'] }, services)
  else await action({ command: route, text: route === 'cc-resume' ? sessionId : undefined, threadId: caller.id }, services)

  const represented = repository.threadQueries.all().filter(thread => thread.context?.claudeCode?.sessionId === sessionId)
  expect(represented).toHaveLength(1)
  expect(represented[0]?.context?.claudeCode).toMatchObject({
    cwd, useWorktree: true, sessionWorktree: true, nativeLaunch: { sessionId, cwd }, turns: 1,
  })
})

it.each([null, { sessionId: 'different', originalCwd: '/fixture', worktreePath: '/fixture/isolated' },
  { sessionId: 'current', originalCwd: '/fixture', worktreePath: '/other' }])(
  'uses the latest native Worktree state and ignores retired or mismatched records (%j)', worktreeSession => {
    const cwd = '/fixture/isolated'
    expect(importedSessionMetadata([
      { type: 'worktree-state', sessionId: 'current',
        worktreeSession: { sessionId: 'current', originalCwd: '/fixture', worktreePath: cwd } },
      { type: 'worktree-state', sessionId: 'current', worktreeSession },
    ], 'current', cwd)).toMatchObject({ useWorktree: false, sessionWorktree: false })
  },
)
