import {getClaudeState} from '../../../../src/content/actions/claude-code/_helpers/thread-context.ts';
import { PassThrough } from 'node:stream';
import { mockService, startApp, importFlows, type TestApp } from '@apackdev/testing/harness';
import { actionLabel } from '../../../_support/flows.ts';
import { importCompiledContent } from '@apackdev/sdk/utils';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { services, type Services } from '#generated/services.ts';
import { repository } from '#generated/repository.ts';
import { chatService } from '#features/threads/be/services/chat.ts';
import * as store from '#features/code/be/services/claude-code/handle-store.ts';
import type { QueryHandle } from '#features/code/be/services/claude-code/query.ts';
import type { StreamLine } from '#features/code/be/services/claude-code/types.ts';
import { action as modelCommand } from '../../../../src/content/actions/claude-code/cc-command.ts';
import { action as chat } from '../../../../src/content/actions/claude-code/chat.ts';
import { action as updateMode } from '../../../../src/content/actions/claude-code/update-permission-mode.ts';
import { action as complete } from '../../../../src/content/actions/claude-code/turn-completed.ts';
vi.mock('../../../../src/content/actions/claude-code/_helpers/context-usage.ts', () => ({ refreshThreadContextUsage: vi.fn(async () => {}) }));

afterEach(() => store.killAllHandles());

it.each([['source', false, false], ['compiled flow', false, false], ['source', true, false], ['compiled flow', true, false], ['source', false, true], ['source', true, true]] as const)('%s reuses a process across host/autonomous work (worktree: %s)', async (mode, worktree, stagedModel) => {
  let defaultConfigDir: string | undefined = stagedModel ? '/fixture/claude-profile' : undefined;
  const initialProfile = defaultConfigDir ? {configDir: defaultConfigDir} : {};
  const { id } = repository.threadCommands.create({ topic: 'Persistent Claude', instructions: '', tags: [] });
  repository.threadCommands.update(id, { context: { claudeCode: { cwd: '/fixture', useWorktree: worktree, ...(stagedModel ? { modelOverride: 'sonnet' } : {}) } } });
  const events = new PassThrough({ objectMode: true });
  let sequence = 0;
  const native = { events: events as AsyncIterable<StreamLine>, send: vi.fn(() => `input-${++sequence}`),
    hasPendingBackgroundTasks: () => false, getPermissionMode: vi.fn(async () => 'acceptEdits'), close: vi.fn(async () => { events.end(); }), kill: vi.fn(() => events.end()),
    setPermissionMode: vi.fn(async mode => mode),
    setModel: vi.fn(async () => {}),
  } as unknown as QueryHandle;
  const opened = vi.fn(async (key, launchKey, _options, consume) => store.openConversation(key, launchKey, async () => native, consume));
  let checkpointNumber = 0;
  const checkpoint = vi.fn(async () => `checkpoint-${++checkpointNumber}`);
  mockService<Services, 'cli'>('cli', { git: { checkpoint, changedSince: vi.fn(async () => []) } as never, claudeCode: { profile: () => defaultConfigDir ? {configDir:defaultConfigDir} : {}, openConversation: opened, getNativeTerminal: store.getNativeTerminal, getConversation: store.getConversation, getNativeLaunch: store.getNativeLaunch,
    isConversationBusy: store.isConversationBusy, closeIdleConversation: store.closeIdleConversation,
    getHandle: store.getHandle, isCurrentTurn: store.isCurrentTurn, clearHandle: store.clearHandle, storeHandle: store.storeHandle,
    sessionExists: vi.fn(async () => true),
  } as never });
  mockService<Services, 'chat'>('chat', { ...chatService, resolveReferences: vi.fn(async () => ({ textPrefix: '', imageBlocks: [] })) } as never);
  mockService<Services, 'threads'>('threads', { updateChatState: vi.fn() });
  mockService<Services, 'logger'>('logger', { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });
  const emit = vi.fn();
  // Compiled flows consume the real completion bus; direct source runs record it.
  if (mode === 'source') mockService<Services, 'emitter'>('emitter', { tell: emit, broadcast: vi.fn() });
  const completions = () => emit.mock.calls.map(([, event]) => event).filter(event => event.eventType === 'cc.stream.completed');
  const finish = async (number: number) => {
    events.write({ type: 'command_lifecycle', state: 'started', command_uuid: `input-${number}` });
    events.write({ type: 'system', subtype: 'init', session_id: 'fixture-session', cwd: worktree ? '/fixture/native-worktree' : '/fixture' });
    if (mode === 'source') events.write({ type: 'user', isReplay: true, uuid: 'foreign-input', message: { content: 'foreign rewrite' } });
    events.write({ type: 'user', isReplay: true, uuid: `input-${number}`, message: { content: `input ${number}` } });
    events.write({ type: 'assistant', uuid: `assistant-${number}`, message: { content: [{ type: 'text', text: `reply ${number}` }] } });
    events.write({ type: 'result', subtype: 'success', session_id: 'fixture-session', user_message_uuid: `input-${number}`, total_cost_usd: number, result: `reply ${number}` });
    if (app) await vi.waitFor(() => expect(repository.threadQueries.byId(id)?.context?.claudeCode?.turns).toBe(number));
    else {
      await vi.waitFor(() => expect(completions()).toHaveLength(number));
      await complete(completions()[number - 1].payload, services);
    }
    await vi.waitFor(() => expect(store.isConversationBusy(id)).toBe(false));
  };
  let app: TestApp | undefined;
  if (mode === 'compiled flow') {
    const compiledDir = resolve(import.meta.dirname, '../../../../dist/runtime/content');
    importCompiledContent({ compiledDir,
      include: { flows: new Set(), library: new Set(), notes: new Set(), settings: new Set() } });
    const flows = JSON.parse(readFileSync(resolve(compiledDir, 'flows.content.json'), 'utf8'));
    importFlows({ 'Claude Code': { ...flows['Claude Code'], root: true } });
    app = await startApp({ systems: ['brain'] });
    await app.runFlow('Claude Code');
  }
  const invoke = async (text: string, messageId: string) => {
    if (!app) return chat({ threadId: id, text, messageId }, services);
    const run = await app.runFlow('Claude Code', { event: 'user.message', data: { threadId: id, text, messageId, mode: 'Claude Code' } });
    expect(run.steps.map(actionLabel)).toContain('Claude Code Chat');
    return { streaming: store.isConversationBusy(id) };
  };
  const user1 = repository.chatCommands.addMessage({ threadId: id, sender: 'user', text: 'first' });
  expect(await invoke('first', user1.id)).toMatchObject({ streaming: true });
  if (mode === 'source') expect(opened.mock.calls[0]![2].model).toBe(stagedModel ? 'sonnet' : undefined);
  await finish(1);
  expect(getClaudeState(services, id)?.turnCheckpoint).toBe('checkpoint-1');
  expect(getClaudeState(services, id)?.profile).toEqual(initialProfile);
  expect(opened.mock.calls[0]![2].env).toEqual({CLAUDE_CONFIG_DIR: initialProfile.configDir,CLAUDE_SECURESTORAGE_CONFIG_DIR:undefined});
  defaultConfigDir = '/fixture/other-profile';
  expect(store.getHandle(id)).toBe(store.getConversation(id)?.owner.handle);
  expect(native.close).not.toHaveBeenCalled();
  if (mode === 'source') {
    expect((await modelCommand({ command: 'cc-model', threadId: id, text: 'haiku' }, services)).text).toContain('selection accepted');
    expect(native.setModel).toHaveBeenCalledWith('haiku');
    expect(repository.threadQueries.byId(id)?.context?.claudeCode?.modelOverride).toBe('haiku');
  }
  const user2 = repository.chatCommands.addMessage({ threadId: id, sender: 'user', text: 'second' });
  expect(await invoke('second', user2.id)).toMatchObject({ streaming: true });
  await finish(2);
  expect(getClaudeState(services, id)?.turnCheckpoint).toBe('checkpoint-2');
  expect(opened).toHaveBeenCalledOnce();
  expect(getClaudeState(services, id)?.profile).toEqual(initialProfile);
  expect(native.send).toHaveBeenCalledTimes(2);
  const beforeUi = repository.chatQueries.threadData(id)?.messages?.length;
  const observed = vi.fn();
  const unsubscribe = store.getConversation(id)!.owner.subscribe(observed);
  events.write({ type: 'system', subtype: 'ui_invalidate', event: 'ui.render' });
  await vi.waitFor(() => expect(observed).toHaveBeenCalled());
  expect(repository.chatQueries.threadData(id)?.messages).toHaveLength(beforeUi!);
  unsubscribe();
  let modeReady!: () => void;
  vi.mocked(native.setPermissionMode).mockImplementationOnce(() => new Promise<'default'>(resolve => { modeReady = () => resolve('default'); }));
  const changingMode = updateMode({ threadId: id, mode: 'default' }, services);
  events.write({ type: 'assistant', uuid: 'autonomous-assistant', message: { content: [{ type: 'text', text: 'native autonomous work' }] } });
  await vi.waitFor(() => expect(store.getConversation(id)?.owner.busy).toBe(true));
  expect(store.getHandle(id)).toBe(store.getConversation(id)?.owner.handle);
  modeReady();
  expect(await changingMode).toMatchObject({ success: true });
  events.write({ type: 'result', subtype: 'success', session_id: 'fixture-session', total_cost_usd: 3, result: 'native autonomous work' });
  if (app) await vi.waitFor(() => expect(repository.threadQueries.byId(id)?.context?.claudeCode?.turns).toBe(3));
  else {
    await vi.waitFor(() => expect(completions()).toHaveLength(3));
    await complete(completions()[2].payload, services);
    expect(completions().map(event => event.payload.costUsd)).toEqual([1, 1, 1]);
  }
  await vi.waitFor(() => expect(store.isConversationBusy(id)).toBe(false));
  expect(repository.threadQueries.byId(id)?.context?.claudeCode).toMatchObject({ totalCostUsd: 3, turns: 3, isRunning: false });
  const messages = repository.chatQueries.threadData(id)?.messages ?? [];
  expect(messages.find(message => message.id === user1.id)?.context?.cliUuid).toBe('input-1');
  expect(messages.find(message => message.id === user2.id)?.context?.cliUuid).toBe('input-2');
  if (mode === 'source') {
    expect(messages.find(message => message.id === user1.id)?.text).toBe('input 1');
    expect(messages.find(message => message.id === user2.id)?.text).toBe('input 2');
    expect(messages.find(message => message.id === user1.id)?.context?.claudeNativeUserMessage).toEqual({ uuid: 'input-1', sessionId: 'fixture-session', text: 'input 1', origin: { kind: 'unclassified' } });
    expect(messages.find(message => message.id === user2.id)?.context?.claudeNativeUserMessage).toEqual({ uuid: 'input-2', sessionId: 'fixture-session', text: 'input 2', origin: { kind: 'unclassified' } });
  }
  expect(checkpoint).toHaveBeenCalledTimes(2);
  expect(messages.filter(message => message.sender === 'assistant').map(message => message.text)).toEqual(['reply 1', ...(mode === 'source' ? ['Model selection accepted: haiku. The next turn will report the effective model.'] : []), 'reply 2', 'native autonomous work']);
  expect(await store.closeIdleConversation(id)).toBe(true);
  expect(store.getHandle(id)).toBeUndefined();
  expect(native.close).toHaveBeenCalledOnce();
});

it('preserves native assistant rows when one provider reply becomes several transcript rows', async () => {
  const { id } = repository.threadCommands.create({ topic: 'Native row identity', instructions: '', tags: [] });
  repository.threadCommands.update(id, { context: { claudeCode: { cwd: '/fixture' } } });
  const events = new PassThrough({ objectMode: true });
  const native = { events: events as AsyncIterable<StreamLine>, send: vi.fn(() => 'input-paired'),
    hasPendingBackgroundTasks: () => false, getPermissionMode: vi.fn(async () => 'acceptEdits'), close: vi.fn(async () => events.end()), kill: vi.fn(() => events.end()),
  } as unknown as QueryHandle;
  mockService<Services, 'cli'>('cli', { git: { checkpoint: vi.fn(async () => undefined) } as never, claudeCode: { profile: () => ({configDir:'/fixture/claude-profile'}),
    openConversation: (key, launchKey, _options, consume) => store.openConversation(key, launchKey, async () => native, consume),
    getNativeTerminal: store.getNativeTerminal, getConversation: store.getConversation, getNativeLaunch: store.getNativeLaunch, isConversationBusy: store.isConversationBusy,
    getHandle: store.getHandle, isCurrentTurn: store.isCurrentTurn, clearHandle: store.clearHandle, storeHandle: store.storeHandle,
    sessionExists: vi.fn(async () => true),
  } as never });
  mockService<Services, 'chat'>('chat', { ...chatService, resolveReferences: vi.fn(async () => ({ textPrefix: '', imageBlocks: [] })) } as never);
  mockService<Services, 'threads'>('threads', { updateChatState: vi.fn() });
  const errors = vi.fn();
  mockService<Services, 'logger'>('logger', { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: errors });
  const emitted = vi.fn();
  mockService<Services, 'emitter'>('emitter', { tell: emitted, broadcast: vi.fn() });
  const user = repository.chatCommands.addMessage({ threadId: id, sender: 'user', text: 'paired reply' });
  expect(await chat({ threadId: id, text: 'paired reply', messageId: user.id }, services)).toMatchObject({ streaming: true });
  events.write({ type: 'command_lifecycle', state: 'started', command_uuid: 'input-paired' });
  events.write({ type: 'system', subtype: 'init', session_id: 'paired-session', cwd: '/fixture' });
  events.write({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'First' } } });
  events.write({ type: 'assistant', uuid: 'native-summary', session_id: 'paired-session', message: { id: 'same-provider-id', content: [{ type: 'thinking', thinking: 'First summary.', signature: 'Eg0KC0IJbmFycmF0aW9u' }] } });
  events.write({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
  events.write({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Repeated text' } } });
  events.write({ type: 'assistant', uuid: 'native-row-a', session_id: 'paired-session', message: { id: 'same-provider-id', content: [{ type: 'text', text: 'Repeated text' }] } });
  // The second row deliberately has no text deltas; it must still be retained.
  events.write({ type: 'assistant', uuid: 'native-row-b', session_id: 'paired-session', message: { id: 'same-provider-id', content: [{ type: 'text', text: 'Repeated text' }] } });
  events.write({ type: 'result', subtype: 'success', session_id: 'paired-session', total_cost_usd: 0, result: 'Repeated text\nRepeated text' });
  await vi.waitFor(() => expect({ emitted: emitted.mock.calls, errors: errors.mock.calls }).toMatchObject({ emitted: expect.arrayContaining([[expect.anything(), expect.objectContaining({ eventType: 'cc.stream.completed' })]]) }));
  await vi.waitFor(() => expect(store.isConversationBusy(id)).toBe(false));
  const replies = repository.chatQueries.threadData(id)?.messages?.filter(message => message.sender === 'assistant') ?? [];
  expect(replies.map(message => message.text)).toEqual(['Repeated text\nRepeated text']);
  expect(replies[0]?.text).toBe('Repeated text\nRepeated text');
  expect(replies[0]?.blocks?.find(block => block.type === 'thinking')?.props).toMatchObject({ content: 'First summary.', state: 'done', nativeMessages: [
    { uuid: 'native-summary', sessionId: 'paired-session', apiMessageId: 'same-provider-id', text: 'First summary.', start: 0, end: 14, isSummary: true },
  ] });
  expect(replies[0]?.context).toMatchObject({ cliUuid: 'native-row-b', claudeNativeMessages: [
    { uuid: 'native-row-a', sessionId: 'paired-session', apiMessageId: 'same-provider-id', text: 'Repeated text', start: 0, end: 13 },
    { uuid: 'native-row-b', sessionId: 'paired-session', apiMessageId: 'same-provider-id', text: 'Repeated text', start: 14, end: 27 },
  ] });
});


it.each([
 ['Plan','acceptEdits',undefined,'plan','acceptEdits','acceptEdits'],
 ['Edit','plan','acceptEdits','acceptEdits',undefined,'acceptEdits'],
 [undefined,'plan','acceptEdits','plan','acceptEdits','acceptEdits'],
 ['Claude default','acceptEdits',undefined,'acceptEdits',undefined,'acceptEdits'],
 ['Claude default',undefined,undefined,'plan',undefined,undefined],
 ['Claude default',undefined,undefined,'default',undefined,undefined],
 ['Claude default',undefined,undefined,'bypassPermissions',undefined,undefined],
 ['Claude default',undefined,undefined,undefined,undefined,undefined],
] as const)('applies print phase %s with stored mode %s, mode acknowledgement %s/%s',async(phase,priorMode,priorPrePlan,target,expectedPrePlan,startup)=>{
 const {id}=repository.threadCommands.create({topic:'Print phase transition',instructions:'',tags:[]})
 repository.threadCommands.update(id,{context:{claudeCode:{cwd:'/fixture',permissionMode:priorMode,prePlanMode:priorPrePlan}}})
 const events=new PassThrough({objectMode:true})
 const native={events:events as AsyncIterable<StreamLine>,send:vi.fn(()=>'phase-input'),hasPendingBackgroundTasks:()=>false,getPermissionMode:vi.fn(async()=>target),setPermissionMode:vi.fn(async mode=>mode),close:vi.fn(async()=>events.end()),kill:vi.fn(()=>events.end())} as unknown as QueryHandle
 const opened=vi.fn(async(key,launchKey,_options,consume)=>store.openConversation(key,launchKey,async()=>native,consume))
 mockService<Services,'cli'>('cli',{git:{checkpoint:vi.fn(async()=>undefined)} as never,claudeCode:{ profile: () => ({configDir:'/fixture/claude-profile'}),openConversation:opened,getNativeTerminal:store.getNativeTerminal,getConversation:store.getConversation,getNativeLaunch:store.getNativeLaunch,isConversationBusy:store.isConversationBusy,closeIdleConversation:store.closeIdleConversation,getHandle:store.getHandle,isCurrentTurn:store.isCurrentTurn,clearHandle:store.clearHandle,storeHandle:store.storeHandle,sessionExists:vi.fn(async()=>true)} as never})
 mockService<Services,'chat'>('chat',{...chatService,resolveReferences:vi.fn(async()=>({textPrefix:'',imageBlocks:[]}))} as never)
 mockService<Services,'threads'>('threads',{updateChatState:vi.fn()})
 mockService<Services,'logger'>('logger',{debug:vi.fn(),info:vi.fn(),warn:vi.fn(),error:vi.fn()})
 mockService<Services,'emitter'>('emitter',{tell:vi.fn(),broadcast:vi.fn()})
 const user=repository.chatCommands.addMessage({threadId:id,sender:'user',text:'Phase review'})
 const result=await chat({threadId:id,text:'Phase review',messageId:user.id,phase},services)
 const options=opened.mock.calls[0]![2]
 if(startup===undefined){
   expect(options).not.toHaveProperty('permissionMode')
   expect(options).not.toHaveProperty('allowDangerouslySkipPermissions')
   expect(native.getPermissionMode).toHaveBeenCalledOnce()
   expect(native.setPermissionMode).not.toHaveBeenCalled()
 } else {
   expect(options.permissionMode).toBe(startup)
   if(target==='plan')expect(native.setPermissionMode).toHaveBeenCalledWith('plan')
 }
 if(target===undefined||target==='bypassPermissions'){
   expect(result).toMatchObject({success:false})
   expect(store.getConversation(id)).toBeUndefined()
   expect(native.send).not.toHaveBeenCalled()
   return
 }
 expect(result).toMatchObject({streaming:true})
 expect(repository.threadQueries.byId(id)?.context?.claudeCode).toMatchObject({permissionMode:target})
 expect(repository.threadQueries.byId(id)?.context?.claudeCode?.prePlanMode).toBe(expectedPrePlan)
 expect(native.send).toHaveBeenCalledOnce()
})

it('retains explicit channel intent while a fork queues input and refuses live native changes',async()=>{
 const {id}=repository.threadCommands.create({topic:'Channel ownership',instructions:'',tags:[]})
 repository.threadCommands.update(id,{context:{claudeCode:{cwd:'/fixture',forkPending:true}}})
 const getNativeTerminal=vi.fn(()=>undefined as unknown)
 mockService<Services,'cli'>('cli',{claudeCode:{ profile: () => ({configDir:'/fixture/claude-profile'}),getNativeTerminal} as never})
 mockService<Services,'logger'>('logger',{debug:vi.fn(),info:vi.fn(),warn:vi.fn(),error:vi.fn()})
 const channels=['plugin:review@owned']
 expect(await chat({threadId:id,text:'Review',channels},services)).toMatchObject({queued:true})
 channels.push('plugin:other@owned')
 expect(getClaudeState(services,id)?.queuedMessage?.channels).toEqual(['plugin:review@owned'])
 getNativeTerminal.mockReturnValue({})
 expect(await chat({threadId:id,text:'Replace',channels:[]},services)).toMatchObject({success:false,error:'Stop the native session before changing channel selection'})
 expect(getClaudeState(services,id)?.queuedMessage?.text).toBe('Review')
 expect(await chat({threadId:id,text:'Invalid',channels:['--dangerously-load-development-channels']},services)).toMatchObject({success:false})
})

it('applies an idle native charge once across completion order and rejects retired sessions', async () => {
  const sessionId = 'native-session';
  const { id } = repository.threadCommands.create({ topic: 'Native accounting', instructions: '', tags: [] });
  repository.threadCommands.update(id, { context: { claudeCode: { sessionId, totalCostUsd: 1 } } });
  const events = new PassThrough({ objectMode: true });
  const native = { events, close: async () => { events.end(); }, kill: () => events.end() } as unknown as QueryHandle;
  const report = vi.fn((observedSession: string, totalCostUsd: number) => {
    const current = getClaudeState(services, id);
    if (current?.sessionId === observedSession && totalCostUsd > (current.totalCostUsd ?? 0)) {
      repository.threadCommands.update(id, { context: { claudeCode: { ...current, totalCostUsd } } });
    }
  });
  const owner = await store.openConversation(id, 'fixture', async () => native, async () => {}, 1, report);
  const charge = (session_id: string, total_cost_usd: number) => events.write({
    type: 'system', subtype: 'apack_print_session_cost', session_id, total_cost_usd,
  });
  events.write({ type: 'system', subtype: 'init', session_id: sessionId });
  charge(sessionId, 1.25);
  charge('foreign', 8);
  charge(sessionId, 1.25);
  await vi.waitFor(() => expect(getClaudeState(services, id)?.totalCostUsd).toBe(1.25));
  expect(getClaudeState(services, id)?.turns).toBeUndefined();
  await complete({ threadId: id, sessionId, costUsd: 1, sessionCostUsd: 1 }, services);
  expect(getClaudeState(services, id)).toMatchObject({ totalCostUsd: 1.25, turns: 1 });
  await complete({ threadId: id, sessionId, costUsd: .75, sessionCostUsd: 1.75 }, services);
  expect(getClaudeState(services, id)).toMatchObject({ totalCostUsd: 1.75, turns: 2 });
  events.write({ type: 'conversation_reset', new_conversation_id: 'replacement' });
  charge(sessionId, 20);
  await owner.close();
  expect(report).toHaveBeenCalledExactlyOnceWith(sessionId, 1.25);
  expect(getClaudeState(services, id)?.totalCostUsd).toBe(1.75);
});
