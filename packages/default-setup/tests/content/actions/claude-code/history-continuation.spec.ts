import { chatService } from '#features/threads/be/services/chat.ts';
import { expect,it,vi } from 'vitest';
import { mockService } from '@apackdev/testing/harness';
import { services,type Services } from '#generated/services.ts';
import { repository } from '#generated/repository.ts';
import { action as chat } from '../../../../src/content/actions/claude-code/chat.ts';
import { finalizeSessionError } from '../../../../src/content/actions/claude-code/_helpers/stream-consumer.ts';
import { action as reset } from '../../../../src/content/actions/claude-code/reset-session.ts';
import { action as updateWorktree } from '../../../../src/content/actions/claude-code/update-worktree.ts';
for(const state of [{sessionId:'native-session',historyError:'boundary unavailable'},{revertTo:{cliUuid:'native-assistant'}}]){
 it(`blocks continuation of unresolved history ${JSON.stringify(state)}`,async()=>{
  const{id}=repository.threadCommands.create({topic:'Blocked history',instructions:''});
  repository.threadCommands.update(id,{context:{claudeCode:state}});
  const query=vi.fn(),notify=vi.fn();
  mockService<Services,'cli'>('cli',{claudeCode:{ profile: () => ({configDir:'/fixture/claude-profile'}),query} as never});
  mockService<Services,'chat'>('chat',{sendBlockMessage:notify});
  expect((await chat({threadId:id,text:'Continue'},services)).success).toBe(false);
  expect(query).not.toHaveBeenCalled();expect(notify).toHaveBeenCalled();
  expect(repository.threadQueries.byId(id)?.context?.claudeCode).toMatchObject(state);
 });
}
it('marks a native history error as blocked without discarding its session, and explicit reset clears the block',async()=>{
 const{id}=repository.threadCommands.create({topic:'History failure',instructions:''});
 repository.threadCommands.update(id,{context:{claudeCode:{sessionId:'native-session'}}});
 mockService<Services,'threads'>('threads',{updateChatState:vi.fn()});
 mockService<Services,'chat'>('chat',{sendBlockMessage:vi.fn()});
 mockService<Services,'cli'>('cli',{claudeCode:{ profile: () => ({configDir:'/fixture/claude-profile'}),closeIdleConversation:vi.fn(async()=>true)} as never});
 const writer={finalize:vi.fn()};
 finalizeSessionError(services,id,writer as never,'No message found with message.uuid of: native-assistant',undefined,{isHistoryChange:true});
 expect(repository.threadQueries.byId(id)?.context?.claudeCode).toMatchObject({sessionId:'native-session',historyError:expect.stringContaining('No message found')});
 await reset({threadId:id},services);
 expect(repository.threadQueries.byId(id)?.context?.claudeCode).toBeUndefined();
});

for(const worktreeMismatch of [false,true]) {
 it(`blocks a failed history startup without retrying different native history (worktree mismatch: ${worktreeMismatch})`,async()=>{
  const{id}=repository.threadCommands.create({topic:'History startup',instructions:''});
  repository.threadCommands.update(id,{context:{claudeCode:{sessionId:'native-session',cwd:'/fixture',revertTo:{cliUuid:'native-assistant'},useWorktree:worktreeMismatch,sessionWorktree:false}}});
  const query=vi.fn(async()=>{throw Error('Fixture executable unavailable');});
  mockService<Services,'cli'>('cli',{claudeCode:{ profile: () => ({configDir:'/fixture/claude-profile'}),openConversation:query,isConversationBusy:vi.fn(()=>false),getConversation:vi.fn(),getHandle:vi.fn(),sessionExists:vi.fn(async()=>true)} as never});
  mockService<Services,'chat'>('chat',{...chatService,resolveReferences:vi.fn(async()=>({textPrefix:'',imageBlocks:[]}))} as never);
  mockService<Services,'threads'>('threads',{updateChatState:vi.fn()});
  const result=await chat({threadId:id,text:'Continue'},services);
  expect(result.success).toBe(false);
  expect(repository.threadQueries.byId(id)?.context?.claudeCode?.historyError).toBeDefined();
  await chat({threadId:id,text:'Another message'},services);
  expect(query).toHaveBeenCalledTimes(worktreeMismatch?0:1);
 });
}

it('resumes an isolated session in its saved worktree without requesting another checkout', async () => {
  const { id } = repository.threadCommands.create({ topic: 'Resume worktree', instructions: '' });
  const cwd = '/fixture/.claude/worktrees/existing';
  repository.threadCommands.update(id, { context: { claudeCode: {
    sessionId: 'native-session', cwd, sessionWorktree: true, useWorktree: true,
  } } });
  const openConversation = vi.fn<Services['cli']['claudeCode']['openConversation']>(async () => {
    throw Error('Fixture stops after capturing the launch options');
  });
  mockService<Services, 'cli'>('cli', { claudeCode: {
    profile: () => ({ configDir: '/fixture/claude-profile' }),
    openConversation, getConversation: vi.fn(), isConversationBusy: vi.fn(() => false),
    getHandle: vi.fn(), sessionExists: vi.fn(async () => true),
  } as never });
  mockService<Services, 'chat'>('chat', { ...chatService,
    resolveReferences: vi.fn(async () => ({ textPrefix: '', imageBlocks: [] })),
  } as never);
  mockService<Services, 'threads'>('threads', { updateChatState: vi.fn() });

  await chat({ threadId: id, text: 'Continue the isolated session' }, services);

  expect(openConversation).toHaveBeenCalledOnce();
  const [, , options] = openConversation.mock.calls[0]!;
  expect(options).toMatchObject({ resume: 'native-session', cwd });
  expect(options).not.toHaveProperty('worktree');
});

it.each(['/fixture/project', 'relative-path', undefined])(
  'uses only the latest verified original worktree directory (%s)',
  async originalCwd => {
    const { id } = repository.threadCommands.create({ topic: 'Worktree mode', instructions: '' });
    const cwd = '/fixture/project/.claude/worktrees/existing';
    const sessionId = 'native-session';
    const profile = { configDir: '/fixture/saved-profile' };
    const prior = { cwd, sessionId, useWorktree: true, sessionWorktree: true, profile };
    repository.threadCommands.update(id, { context: { claudeCode: prior } });
    const viewSession = vi.fn(async () => [
      { type: 'worktree-state', sessionId, worktreeSession: { sessionId, worktreePath: cwd, originalCwd: '/old-root' } },
      { type: 'worktree-state', sessionId, worktreeSession: { sessionId, worktreePath: cwd, originalCwd } },
      { type: 'worktree-state', sessionId: 'other-session', worktreeSession: { originalCwd: '/foreign-root' } },
    ]);
    const sendBlockMessage = vi.fn();
    mockService<Services, 'cli'>('cli', { claudeCode: {
      viewSession, closeIdleConversation: vi.fn(async () => true), isConversationBusy: vi.fn(() => false),
    } as never });
    mockService<Services, 'chat'>('chat', { sendBlockMessage });

    const result = await updateWorktree({ threadId: id, useWorktree: false }, services);

    expect(viewSession).toHaveBeenCalledWith(sessionId, { cwd, env: expect.objectContaining({ CLAUDE_CONFIG_DIR: profile.configDir }) });
    const saved = repository.threadQueries.byId(id)?.context?.claudeCode;
    if (originalCwd === '/fixture/project') {
      expect(result.success).toBe(true);
      expect(saved).toMatchObject({ cwd: originalCwd, useWorktree: false, profile });
      expect(saved?.sessionId).toBeUndefined();
    } else {
      expect(result.success).toBe(false);
      expect(saved).toMatchObject(prior);
      expect(sendBlockMessage).toHaveBeenCalledOnce();
    }
  },
);

it('drains the idle owner before reset so its final journal cannot restore the old session',async()=>{
 const{id}=repository.threadCommands.create({topic:'Native reset',instructions:''});
 repository.threadCommands.update(id,{context:{claudeCode:{sessionId:'old-session'}}});
 let release!:()=>void;
 const closing=new Promise<void>(resolve=>{release=resolve});
 const closeIdleConversation=vi.fn(async()=>{await closing;repository.threadCommands.update(id,{context:{claudeCode:{sessionId:'old-session',turns:2}}});return true});
 mockService<Services,'cli'>('cli',{claudeCode:{ profile: () => ({configDir:'/fixture/claude-profile'}),closeIdleConversation} as never});
 mockService<Services,'chat'>('chat',{sendBlockMessage:vi.fn()});
 const resetting=reset({threadId:id},services);
 expect(repository.threadQueries.byId(id)?.context?.claudeCode?.sessionId).toBe('old-session');
 release();expect(await resetting).toMatchObject({success:true});
 expect(repository.threadQueries.byId(id)?.context?.claudeCode).toBeUndefined();
});
it('preserves the session when its owner is busy instead of reporting a completed reset',async()=>{
 const{id}=repository.threadCommands.create({topic:'Busy reset',instructions:''});
 repository.threadCommands.update(id,{context:{claudeCode:{sessionId:'busy-session'}}});
 mockService<Services,'cli'>('cli',{claudeCode:{ profile: () => ({configDir:'/fixture/claude-profile'}),closeIdleConversation:vi.fn(async()=>false)} as never});
 const notify=vi.fn();mockService<Services,'chat'>('chat',{sendBlockMessage:notify});
 expect(await reset({threadId:id},services)).toMatchObject({success:false,error:expect.stringContaining('Pause')});
 expect(repository.threadQueries.byId(id)?.context?.claudeCode?.sessionId).toBe('busy-session');expect(notify).toHaveBeenCalledWith(expect.objectContaining({text:expect.stringContaining('Pause')}));
});
