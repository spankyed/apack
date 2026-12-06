import { PassThrough } from 'node:stream';
import { mockService, startApp } from '@apackdev/testing/harness';
import { services, type Services } from '#generated/services.ts';
import { repository } from '#generated/repository.ts';
import { chatService } from '#features/threads/be/services/chat.ts';
import * as store from '#features/code/be/services/claude-code/handle-store.ts';
import type { QueryHandle } from '#features/code/be/services/claude-code/query.ts';
import type { StreamLine } from '#features/code/be/services/claude-code/types.ts';
import { action as chat } from '../../../../src/content/actions/claude-code/chat.ts';
import { action as pauseTurn } from '../../../../src/content/actions/claude-code/pause-turn.ts';
import { action as selectDirectory } from '../../../../src/content/actions/claude-code/handle-directory-select.ts';
import { getClaudeState } from '../../../../src/content/actions/claude-code/_helpers/thread-context.ts';
import { replayQueuedMessage } from '../../../../src/content/actions/claude-code/_helpers/stream-consumer.ts';
import { actionLabel, writeDefaultFlows } from '../../../_support/flows.ts';

vi.mock('../../../../src/content/actions/claude-code/_helpers/context-usage.ts', () => ({
  refreshThreadContextUsage: vi.fn(async () => {}),
}));
afterEach(() => store.killAllHandles());

const schema = { type: 'object', properties: { answer: { type: 'integer' } }, required: ['answer'] };
const changed = { ...schema, required: [] };

function setup(context: Record<string, unknown> = { cwd: '/fixture' }, compiled = false) {
  const { id } = repository.threadCommands.create({ topic: 'Structured Chat', instructions: '', tags: [] });
  repository.threadCommands.update(id, { context: { claudeCode: context } });
  const writers: { events: PassThrough; handle: QueryHandle; input: string }[] = [];
  let sequence = 0;
  const opened = vi.fn(async (key, launchKey, _options, consume) => {
    const events = new PassThrough({ objectMode: true });
    const writer = { events, handle: undefined as unknown as QueryHandle, input: '' };
    writer.handle = {
      events: events as AsyncIterable<StreamLine>,
      send: vi.fn(() => writer.input = 'schema-input-' + ++sequence),
      hasPendingBackgroundTasks: () => false,
      close: vi.fn(async () => { events.end(); }),
      kill: vi.fn(() => events.end()),
      getPermissionMode: vi.fn(async () => 'acceptEdits'),
      setPermissionMode: vi.fn(async mode => mode),
    } as unknown as QueryHandle;
    writers.push(writer);
    return store.openConversation(key, launchKey, async () => writer.handle, consume);
  });
  mockService<Services, 'cli'>('cli', {
    git: { checkpoint: vi.fn(async () => undefined) } as never,
    claudeCode: {
      profile: () => ({}), openConversation: opened, getConversation: store.getConversation,
      getNativeTerminal: store.getNativeTerminal, getNativeLaunch: store.getNativeLaunch,
      isConversationBusy: store.isConversationBusy, closeIdleConversation: store.closeIdleConversation,
      getHandle: store.getHandle, isCurrentTurn: store.isCurrentTurn, clearHandle: store.clearHandle,
      storeHandle: store.storeHandle, sessionExists: vi.fn(async () => true),
    } as never,
  });
  mockService<Services, 'chat'>('chat', {
    ...chatService, resolveReferences: vi.fn(async () => ({ textPrefix: '', imageBlocks: [] })),
  } as never);
  mockService<Services, 'threads'>('threads', { updateChatState: vi.fn() });
  mockService<Services, 'logger'>('logger', { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });
  const execute = vi.fn(async (_label: string, _params: Record<string, unknown>) => ({}));
  if (!compiled) {
    mockService<Services, 'emitter'>('emitter', { tell: vi.fn(), broadcast: vi.fn() });
    mockService<Services, 'action'>('action', { executeIfFound: execute });
  }

  const invoke = (jsonSchema?: unknown) => chat({ threadId: id, text: 'Review the fixture', jsonSchema }, services);
  const result = (subtype: 'success' | 'error_max_structured_output_retries' = 'success') => {
    const writer = writers.at(-1)!;
    writer.events.write({ type: 'command_lifecycle', state: 'started', command_uuid: writer.input });
    writer.events.write({ type: 'system', subtype: 'init', session_id: 'fixture-session', cwd: '/fixture' });
    writer.events.write({ type: 'result', subtype, session_id: 'fixture-session',
      user_message_uuid: writer.input, ...(subtype === 'success'
        ? { result: '{"answer":42}', structured_output: { answer: 42 } }
        : { is_error: true, errors: ['Schema validation exhausted the retry limit'] }) });
  };
  const idle = () => vi.waitFor(() => expect(store.isConversationBusy(id)).toBe(false));
  return { id, opened, writers, invoke, result, idle, execute };
}

it('reuses an identical schema and restarts the saved session when it changes or is omitted', async () => {
  const fixture = setup();
  for (const requested of [schema, structuredClone(schema), changed, undefined]) {
    expect(await fixture.invoke(requested)).toMatchObject({ streaming: true });
    fixture.result();
    await fixture.idle();
  }
  expect(fixture.opened.mock.calls.map(([, , options]) => options.jsonSchema)).toEqual([schema, changed, undefined]);
  expect(fixture.opened.mock.calls.slice(1).map(([, , options]) => options.resume)).toEqual(['fixture-session', 'fixture-session']);
  expect(fixture.writers[0].handle.close).toHaveBeenCalledOnce();
  expect(fixture.writers[1].handle.close).toHaveBeenCalledOnce();
});

it('keeps the saved snapshot choice and changes it in the same conversation when queued', async () => {
  const fixture = setup();
  fixture.execute.mockImplementation((_label, params) => chat(params, services));
  const input = {threadId: fixture.id, text: 'Review the fixture'};
  expect(await chat({...input, systemPromptSnapshot: false}, services)).toMatchObject({streaming: true});
  fixture.result();
  await fixture.idle();
  expect(getClaudeState(services, fixture.id)?.nativeLaunch?.systemPromptSnapshot).toBe(false);
  expect(await chat(input, services)).toMatchObject({streaming: true});
  expect(fixture.opened).toHaveBeenCalledOnce();
  expect(await chat({...input, systemPromptSnapshot: true}, services)).toMatchObject({queued: true});
  fixture.result();
  await vi.waitFor(() => expect(fixture.opened).toHaveBeenCalledTimes(2));
  expect(fixture.opened.mock.calls[1][2]).toMatchObject({resume:'fixture-session',systemPromptSnapshot:true});
  fixture.result();
  await fixture.idle();
});

it('applies an auto-compact window only to the explicitly requested process', async () => {
  const fixture = setup();
  fixture.execute.mockImplementation((_label, params) => chat(params, services));
  const input = {threadId: fixture.id, text: 'Review the fixture'};
  expect(await chat({...input, autoCompactWindow: '99k'}, services)).toMatchObject({success: false});
  expect(fixture.opened).not.toHaveBeenCalled();

  expect(await chat({...input, autoCompactWindow: '180k'}, services)).toMatchObject({streaming: true});
  expect(fixture.opened.mock.calls[0][2].autoCompactWindow).toBe(180000);
  fixture.result();
  await fixture.idle();
  expect(getClaudeState(services, fixture.id)?.nativeLaunch).not.toHaveProperty('autoCompactWindow');

  expect(await chat(input, services)).toMatchObject({streaming: true});
  expect(fixture.opened).toHaveBeenCalledOnce();
  expect(await chat({...input, autoCompactWindow: 'auto'}, services)).toMatchObject({queued: true});
  fixture.result();
  await vi.waitFor(() => expect(fixture.opened).toHaveBeenCalledTimes(2));
  expect(fixture.opened.mock.calls[1][2]).toMatchObject({resume: 'fixture-session', autoCompactWindow: 'auto'});
  fixture.result();
  await fixture.idle();

  await store.closeIdleConversation(fixture.id);
  expect(await chat(input, services)).toMatchObject({streaming: true});
  expect(fixture.opened.mock.calls[2][2].resume).toBe('fixture-session');
  expect(fixture.opened.mock.calls[2][2].autoCompactWindow).toBeUndefined();
  fixture.result();
  await fixture.idle();
});

it('renders the exact print compaction summary before the next reply and ignores duplicate or unrelated rows', async () => {
  const fixture = setup();
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const boundaryId = '22222222-2222-4222-8222-222222222222';
  const summaryId = '33333333-3333-4333-8333-333333333333';
  const boundary = {type: 'system', subtype: 'compact_boundary', uuid: boundaryId, session_id: sessionId,
    compact_metadata: {trigger: 'auto', preserved_segment: {anchor_uuid: summaryId}, preserved_messages: {anchor_uuid: summaryId}}};
  const summary = {type: 'user', isSynthetic: true, uuid: summaryId, session_id: sessionId,
    message: {role: 'user', content: [{type: 'text', text: 'Exact native compact summary'}]}};
  for (const prompt of ['Review the release', 'Continue the review']) {
    const {id: messageId} = repository.chatCommands.addMessage({threadId: fixture.id, sender: 'user', text: prompt});
    expect(await chat({threadId: fixture.id, text: prompt, messageId}, services)).toMatchObject({streaming: true});
    const active = fixture.writers.at(-1)!;
    active.events.write({type: 'command_lifecycle', state: 'started', command_uuid: active.input});
    active.events.write({type: 'system', subtype: 'init', session_id: sessionId, cwd: '/fixture'});
    active.events.write(boundary);
    active.events.write({...summary, session_id: '44444444-4444-4444-8444-444444444444'});
    active.events.write({...summary, isSynthetic: false});
    active.events.write(summary);
    active.events.write(boundary);
    active.events.write(summary);
    active.events.write({type: 'result', subtype: 'success', session_id: sessionId, user_message_uuid: active.input, result: 'Reviewed'});
    await fixture.idle();
  }
  const rows = repository.chatQueries.threadData(fixture.id)!.messages!;
  expect(rows.map(row => [row.sender, row.text])).toEqual([
    ['user', 'Review the release'],
    ['system', 'Conversation compacted'],
    ['system', 'Exact native compact summary'],
    ['assistant', 'Reviewed'],
    ['user', 'Continue the review'],
    ['assistant', 'Reviewed'],
  ]);
  expect(rows[2].context).toMatchObject({cliUuid: summaryId, claudeNativeCompactionAnchor: boundaryId});
});

it.each([false, true])('finishes a paused print response without leaving a Thinking placeholder (partial: %s)', async partial => {
  const fixture = setup();
  const human = repository.chatCommands.addMessage({threadId: fixture.id, sender: 'user', text: 'Review the release'});
  expect(await chat({threadId: fixture.id, text: human.text, messageId: human.id}, services)).toMatchObject({streaming: true});
  const active = fixture.writers.at(-1)!;
  active.events.write({type: 'command_lifecycle', state: 'started', command_uuid: active.input});
  active.events.write({type: 'system', subtype: 'init', session_id: 'fixture-session', cwd: '/fixture'});
  const rows = () => repository.chatQueries.threadData(fixture.id)!.messages!;
  await vi.waitFor(() => expect(getClaudeState(services, fixture.id)?.sessionId).toBe('fixture-session'));
  if (partial) {
    const uuid = '22222222-2222-4222-8222-222222222222';
    active.events.write({type: 'assistant', uuid, session_id: 'fixture-session',
      message: {role: 'assistant', content: [{type: 'text', text: 'Partial answer'}]}});
    await vi.waitFor(() => expect(rows().some(row => row.context?.cliUuid === uuid)).toBe(true));
  }
  expect(await pauseTurn({threadId: fixture.id}, services)).toMatchObject({success: true});
  await vi.waitFor(() => {
    const reply = rows().find(row => row.sender === 'assistant');
    expect(reply?.text).toBe(partial ? 'Partial answer' : 'Claude Code stopped.');
    expect(reply?.responseTimestamp).toBeDefined();
  });
  expect(rows().some(row => row.text === 'Thinking…')).toBe(false);
  const retained = rows().find(row => row.id === human.id);
  expect(retained?.context).toMatchObject({claudeNativePendingPrintInput: {uuid: active.input, sessionId: 'fixture-session'}});
  expect(retained?.context?.cliUuid).toBeUndefined();
});

it('snapshots a queued schema and forwards it when replayed', async () => {
  const fixture = setup({ cwd: '/fixture', forkPending: true });
  const requested = structuredClone(schema);
  expect(await fixture.invoke(requested)).toMatchObject({ queued: true });
  requested.required.push('mutated');
  const queued = getClaudeState(services, fixture.id)?.queuedMessage;
  expect(queued?.jsonSchema).toEqual(schema);
  await replayQueuedMessage(services, fixture.id, queued!, services.logger);
  expect(fixture.execute).toHaveBeenCalledWith('Claude Code Chat', expect.objectContaining({ jsonSchema: schema }));
  expect(fixture.opened).not.toHaveBeenCalled();
});

it('forwards the exact schema when resuming after directory selection', async () => {
  const fixture = setup({});
  mockService<Services, 'settings'>('settings', {
    get: vi.fn(({ kind }) => kind === 'app' ? { projects: [] } : {}), update: vi.fn(),
  } as never);
  expect(await fixture.invoke(schema)).toMatchObject({ awaitingDirectory: true });
  const pending = getClaudeState(services, fixture.id)?.pendingDirectorySelect;
  expect(pending?.jsonSchema).toEqual(schema);
  await selectDirectory({ threadId: fixture.id, response: { path: '/fixture' }, pendingDirectorySelect: pending }, services);
  expect(fixture.execute).toHaveBeenCalledWith('Claude Code Chat', expect.objectContaining({ jsonSchema: schema }));
});

it('rejects cyclic schema input before queueing or starting a process', async () => {
  const fixture = setup({ cwd: '/fixture', forkPending: true });
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  expect(await fixture.invoke(cyclic)).toEqual({ success: false, error: 'jsonSchema must be JSON serializable' });
  expect(getClaudeState(services, fixture.id)?.queuedMessage).toBeUndefined();
  expect(fixture.opened).not.toHaveBeenCalled();
});

it('drains a changed schema through the Chat action after the original turn retires', async () => {
  const fixture = setup();
  fixture.execute.mockImplementation((_label, params) => chat(params, services));
  expect(await fixture.invoke(schema)).toMatchObject({ streaming: true });
  expect(await fixture.invoke(changed)).toMatchObject({ queued: true });
  fixture.result();
  await vi.waitFor(() => expect(fixture.opened).toHaveBeenCalledTimes(2));
  expect(fixture.opened.mock.calls[1][2]).toMatchObject({ jsonSchema: changed, resume: 'fixture-session' });
  fixture.result();
  await fixture.idle();
});

it('keeps the native session after schema retry exhaustion', async () => {
  const fixture = setup();
  expect(await fixture.invoke(schema)).toMatchObject({ streaming: true });
  fixture.result('error_max_structured_output_retries');
  await fixture.idle();
  expect(getClaudeState(services, fixture.id)).toMatchObject({
    sessionId: 'fixture-session', sessionError: 'Schema validation exhausted the retry limit',
  });
  expect(await fixture.invoke()).toMatchObject({ streaming: true });
  expect(fixture.opened.mock.calls[1][2]).toMatchObject({ resume: 'fixture-session' });
  expect(getClaudeState(services, fixture.id)?.sessionError).toBeUndefined();
  fixture.result();
  await fixture.idle();
});

it('drains a changed schema through the compiled flow and pack-bound action service', async () => {
  writeDefaultFlows();
  const fixture = setup({ cwd: '/fixture' }, true);
  const app = await startApp({ systems: ['brain'] });
  await app.runFlow('Claude Code');
  for (const jsonSchema of [schema, changed]) {
    const run = await app.runFlow('Claude Code', {
      event: 'user.message',
      data: { threadId: fixture.id, text: 'Review the fixture', mode: 'Claude Code', jsonSchema },
    });
    expect(run.steps.map(actionLabel)).toContain('Claude Code Chat');
  }
  expect(fixture.opened).toHaveBeenCalledOnce();
  expect(fixture.opened.mock.calls[0][2].jsonSchema).toEqual(schema);
  expect(getClaudeState(services, fixture.id)?.queuedMessage?.jsonSchema).toEqual(changed);
  fixture.result();
  await vi.waitFor(() => expect(fixture.opened).toHaveBeenCalledTimes(2));
  expect(fixture.opened.mock.calls[1][2]).toMatchObject({ jsonSchema: changed, resume: 'fixture-session' });
  fixture.result();
  await fixture.idle();
  expect(fixture.writers[0].handle.close).toHaveBeenCalledOnce();
});
