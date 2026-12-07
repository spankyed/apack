import { mockService } from '@apackdev/testing/harness';
import { services, type Services } from '#generated/services.ts';
import { repository } from '#generated/repository.ts';
import { action } from '../../../../src/content/actions/claude-code/reconcile-state.ts';

it.each([false, true])('reconciles MCP input only when its original owner is absent: live=%s', async live => {
  const { id } = repository.threadCommands.create({ topic: 'MCP input', instructions: '', tags: [] });
  const pending = { requestId: 'original-mcp', approvalMessageId: 'input-message', ownerPid: 123, mode: 'url', serverName: 'research', message: 'Confirm release' };
  repository.threadCommands.update(id, { chatState: 'paused', context: { claudeCode: { pendingElicitation: pending, isRunning: false } } });
  const update = vi.fn();
  mockService<Services, 'chat'>('chat', { updateMessageState: update });
  mockService<Services, 'cli'>('cli', { claudeCode: { getConversation: () => live ? { owner: { handle: { pid: 123 }, hasPendingElicitation: () => true } } : undefined } as never });
  await action({}, services);
  const thread = repository.threadQueries.byId(id);
  expect(thread?.context?.claudeCode?.pendingElicitation).toEqual(live ? pending : undefined);
  expect(thread?.chatState).toBe(live ? 'paused' : 'idle');
  expect(update).toHaveBeenCalledTimes(live ? 0 : 1);
});

it.each([
  { status: 'live', ownerId: 'incumbent', sessionId: 'native-session' },
  { status: 'live', ownerId: 'replacement', sessionId: 'native-session' },
  { status: 'live', ownerId: 'incumbent', sessionId: 'different-session' },
  { status: 'exited', ownerId: 'incumbent', sessionId: 'native-session' },
  undefined,
])('reconciles a paused native question against the exact active owner: %j', async nativeState => {
  const { id } = repository.threadCommands.create({ topic: 'Restore Pack question', instructions: '', tags: [] });
  const pending = {
    requestId: 'question-revision', approvalMessageId: 'question-message', toolName: 'AskUserQuestion',
    nativeTerminal: { ownerId: 'incumbent', sessionId: 'native-session', dialogId: 'question-id', revision: 'question-revision' },
  };
  const saved = { sessionId: 'native-session', turns: 2, totalCostUsd: 0.04, pendingControlRequest: pending };
  repository.threadCommands.update(id, { chatState: 'paused', context: { claudeCode: saved } });
  const update = vi.fn();
  mockService<Services, 'chat'>('chat', { updateMessageState: update });
  mockService<Services, 'cli'>('cli', { claudeCode: { getNativeTerminal: () => nativeState && { state: nativeState } } as never });

  await action({}, services);
  await action({}, services);

  const live = nativeState?.status === 'live' && nativeState.ownerId === 'incumbent' && nativeState.sessionId === 'native-session';
  const thread = repository.threadQueries.byId(id);
  expect(thread?.context?.claudeCode).toMatchObject({ sessionId: 'native-session', turns: 2, totalCostUsd: 0.04 });
  expect(thread?.context?.claudeCode?.pendingControlRequest).toEqual(live ? pending : undefined);
  expect(thread?.chatState).toBe(live ? 'paused' : 'idle');
  expect(update).toHaveBeenCalledTimes(live ? 0 : 1);
  if (!live) expect(update).toHaveBeenCalledWith('question-message', {
    responseTimestamp: expect.any(Number), blockResponse: { cancelled: true },
  });
});

it.each([
  { ownerState: 'original', body: 'Thinking…', remainingText: 'Thinking…', saveActivityId: true },
  { ownerState: 'replacement', body: 'Thinking…', remainingText: '', saveActivityId: true },
  { ownerState: 'closed', body: 'Thinking…', remainingText: '', saveActivityId: false },
  { ownerState: 'closed', body: 'Thinking…', segment: 'I found the existing release notes.', remainingText: 'I found the existing release notes.', saveActivityId: true },
  { ownerState: 'closed', body: 'Thinking…', context: { claudeNativeMessages: [{ uuid: 'assistant-reply' }] }, remainingText: 'Thinking…', saveActivityId: true },
])('reconciles print activity for $ownerState with retained text "$remainingText"',
  async ({ ownerState, body, segment, context, remainingText, saveActivityId }) => {
    const { id } = repository.threadCommands.create({ topic: 'Print Write approval', instructions: '', tags: [] });
    const activity = repository.chatCommands.addMessage({ threadId: id, sender: 'assistant', text: body, context });
    if (segment) repository.chatCommands.appendMessageText({ messageId: activity.id, at: 0, text: segment });
    const activityBlock = repository.chatCommands.writeMessageBlock({
      messageId: activity.id, block: { type: 'tool-activity', props: { state: 'awaiting-response' } },
    });
    repository.chatCommands.writeToolEntry({ blockId: activityBlock, entry: {
      id: 'write', tool: 'Write', summary: 'release.md', status: 'running', details: { input: { file_path: 'release.md' } },
    } });
    const approval = repository.chatCommands.addMessage({ threadId: id, sender: 'assistant', text: 'Approve Write?' });
    const pending = { requestId: 'print-write', approvalMessageId: approval.id, toolName: 'Write',
      ...(saveActivityId && { activityMessageId: activity.id }) };
    repository.threadCommands.update(id, { chatState: 'paused', context: { claudeCode: { sessionId: 'saved', chatState: 'paused', pendingControlRequest: pending } } });
    repository.chatCommands.createArtifact({ threadId: id, artifactType: 'claude-session', title: 'Claude Code session',
      content: { sessionId: 'saved', turns: 2, chatState: 'paused' } });
    const update = vi.fn();
    const live = ownerState === 'original';
    mockService<Services, 'chat'>('chat', {
      updateMessageState: (messageId, updates) => {
        update(messageId, updates);
        repository.chatCommands.updateMessageState({ messageId, updates });
      },
      updateMessageBlock: (messageId, block, blockId) => repository.chatCommands.writeMessageBlock({ messageId, block, blockId }),
      updateMessageToolEntry: (blockId, entry, entryRowId) => repository.chatCommands.writeToolEntry({ blockId, entry, entryRowId }),
      compactMessageBlock: blockId => repository.chatCommands.compactMessageBlock({ blockId }),
    });
    mockService<Services, 'cli'>('cli', { claudeCode: { getConversation: () => ownerState === 'closed' ? undefined : { owner: {
      hasPendingToolApproval: (requestId: string) => live && requestId === 'print-write',
    } } } as never });

    await action({}, services);
    await action({}, services);

    const thread = repository.threadQueries.byId(id);
    expect(thread?.context?.claudeCode?.sessionId).toBe('saved');
    expect(thread?.context?.claudeCode?.pendingControlRequest).toEqual(live ? pending : undefined);
    expect(thread?.chatState).toBe(live ? 'paused' : 'idle');
    expect(thread?.context?.claudeCode?.chatState).toBe(live ? 'paused' : 'idle');
    expect(repository.chatCommands.findArtifactByType(id, 'claude-session')?.content).toEqual({
      sessionId: 'saved', turns: 2, chatState: live ? 'paused' : 'idle',
    });
    expect(update).toHaveBeenCalledTimes(live ? 0 : remainingText === '' ? 2 : 1);
    expect(repository.chatQueries.messageById(activity.id)?.text).toBe(remainingText);
    expect(repository.chatQueries.blocksOf(activity.id)[0]?.props).toMatchObject({
      state: live ? 'awaiting-response' : 'done',
      entries: [expect.objectContaining({ id: 'write', status: live ? 'running' : 'interrupted' })],
    });
    expect(repository.chatQueries.entryDetails(activityBlock)).toMatchObject({ write: { input: { file_path: 'release.md' } } });
  },
);

it.each(['idle', 'paused'] as const)('keeps the saved session card consistent with a %s thread', async chatState => {
  const { id } = repository.threadCommands.create({ topic: 'Restored Claude session', instructions: '', tags: [] });
  repository.threadCommands.update(id, { chatState, context: { claudeCode: { sessionId: 'saved', chatState: 'paused' } } });
  repository.chatCommands.createArtifact({ threadId: id, artifactType: 'claude-session', title: 'Claude Code session',
    content: { sessionId: 'saved', turns: 2, chatState: 'paused' } });

  await action({}, services);

  expect(repository.threadQueries.byId(id)?.context?.claudeCode?.chatState).toBe(chatState);
  expect(repository.chatCommands.findArtifactByType(id, 'claude-session')?.content).toEqual({
    sessionId: 'saved', turns: 2, chatState,
  });
});
