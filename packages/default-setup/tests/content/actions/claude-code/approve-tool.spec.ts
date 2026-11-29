import { action as routeResponse } from '../../../../src/content/actions/claude-code/route-response.ts';
import { describe, expect, it, vi } from 'vitest';
import { mockService } from '@apackdev/testing/harness';
import { services, type Services } from '#generated/services.ts';
import { repository } from '#generated/repository.ts';
import { action } from '../../../../src/content/actions/claude-code/approve-tool.ts';
import { CLAUDE_NATIVE_UI_TIMEOUT } from '../../../../src/features/code/common/native-ui-problem.ts';

function setup(requestId?: string) {
  const { id } = repository.threadCommands.create({ topic: 'Approval', instructions: '', tags: [] });
  repository.threadCommands.update(id, { context: { claudeCode: requestId ? { pendingControlRequest: { requestId, toolName: 'Bash', approvalMessageId: 'approval' } } : {} } });
  const respond = vi.fn();
  mockService<Services, 'cli'>('cli', { claudeCode: { getHandle: vi.fn(() => ({ respond })) } as never });
  mockService<Services, 'threads'>('threads', { updateChatState: vi.fn() });
  return { id, respond };
}

describe('CC: Approve Tool', () => {
  it.each([undefined, 'replacement'])('rejects cancelled or replaced approvals (%s)', async pending => {
    const { id, respond } = setup(pending);
    await expect(action({ threadId: id, requestId: 'old', toolName: 'ExitPlanMode' }, services))
      .resolves.toEqual({ success: false, reason: 'approval is no longer pending' });
    expect(respond).not.toHaveBeenCalled();
    expect(repository.threadQueries.byId(id)?.context?.claudeCode?.pendingControlRequest)
      .toEqual(pending ? { requestId: pending, toolName: 'Bash', approvalMessageId: 'approval' } : undefined);
  });
  it('approves only the current tool with its original input', async () => {
    const { id, respond } = setup('current');
    const originalInput = { command: 'synthetic fixture' };
    await expect(action({ threadId: id, requestId: 'current', toolName: 'Bash', originalInput }, services))
      .resolves.toEqual({ success: true });
    expect(respond).toHaveBeenCalledWith('current', { behavior: 'allow', updatedInput: originalInput });
  });
  it.each(['missing', 'closed'])('retires an expired request without starting a model turn (%s process)', async state => {
    const { id } = setup('current');
    const update = vi.fn(), send = vi.fn(), execute = vi.fn();
    const respond = vi.fn(() => { throw new Error('stdin closed'); });
    mockService<Services, 'cli'>('cli', { claudeCode: { getHandle: vi.fn(() => state === 'missing' ? undefined : { respond }) } as never });
    mockService<Services, 'chat'>('chat', { updateMessageState: update, sendBlockMessage: send });
    mockService<Services, 'action'>('action', { executeIfFound: execute });
    await expect(action({ threadId: id, requestId: 'current', response: 'Alpha' }, services))
      .resolves.toMatchObject({ success: false });
    expect(execute).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith('approval', expect.objectContaining({ blockResponse: { cancelled: true } }));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ threadId: id, text: expect.stringContaining('request expired') }));
    expect(repository.threadQueries.byId(id)?.context?.claudeCode).toMatchObject({ isRunning: false, chatState: 'error' });
    expect(repository.threadQueries.byId(id)?.context?.claudeCode?.pendingControlRequest).toBeUndefined();
  });

  it('rejects the old plan draft rather than approving it when its process has gone', async () => {
    const { id } = setup('current');
    repository.threadCommands.update(id, { context: { claudeCode: { pendingControlRequest: {
      requestId: 'current', toolName: 'ExitPlanMode', approvalMessageId: 'approval',
    } } } });
    const { artifactId } = repository.chatCommands.createArtifact({ threadId: id, artifactType: 'plan', title: 'Expired plan',
      content: { status: 'draft', notes: '# Native plan', steps: [] } });
    const execute = vi.fn();
    mockService<Services, 'cli'>('cli', { claudeCode: { getHandle: vi.fn(() => undefined) } as never });
    mockService<Services, 'chat'>('chat', { updateMessageState: vi.fn(), sendBlockMessage: vi.fn() });
    mockService<Services, 'action'>('action', { executeIfFound: execute });
    mockService<Services, 'artifact'>('artifact', { update: vi.fn((artifact, options) => {
      repository.chatCommands.updateArtifact(artifact, { content: options.content });
    }) });
    await expect(action({ threadId: id, requestId: 'current', toolName: 'ExitPlanMode' }, services)).resolves.toMatchObject({ success: false });
    expect(repository.chatQueries.threadArtifacts(id).find(value => value.id === artifactId)?.content).toMatchObject({ status: 'rejected', notes: '# Native plan' });
    expect(execute).not.toHaveBeenCalled();
  });

});

it.each(['Read', 'Write', 'Edit'].flatMap(toolName => [true, false].map(matching => ({ toolName, matching }))))('answers native $toolName only for the matching owner: $matching', async ({ toolName, matching }) => {
  const { id } = setup('current');
  repository.threadCommands.update(id, { context: { claudeCode: { pendingControlRequest: {
    requestId: 'current', toolName, approvalMessageId: 'approval', originalInput: { file_path: '/original' },
    nativeTerminal: { ownerId: 'owner', sessionId: 'session', dialogId: 'dialog-1', revision: 'revision' },
  } } } });
  const answerFileDialog = vi.fn(async () => {}), respond = vi.fn();
  mockService<Services, 'cli'>('cli', { claudeCode: { getNativeTerminal: vi.fn(() => ({ state: { ownerId: matching ? 'owner' : 'replacement', sessionId: 'session' }, answerFileDialog })), getHandle: vi.fn(() => ({ respond })) } as never });
  mockService<Services, 'chat'>('chat', { updateMessageState: vi.fn(), sendBlockMessage: vi.fn() });
  const result = await action({ threadId: id, requestId: 'current', originalInput: { file_path: '/tampered' }, response: { autoAccept: true, reason: 'No thanks' } }, services);
  expect(result.success).toBe(matching);
  expect(respond).not.toHaveBeenCalled();
  if (matching) expect(answerFileDialog).toHaveBeenCalledWith({ id: 'dialog-1', revision: 'revision', sessionId: 'session', decision: 'allow' });
  else expect(answerFileDialog).not.toHaveBeenCalled();
  expect(repository.threadQueries.byId(id)?.context?.claudeCode?.autoAcceptEdits).toBeUndefined();
});

it.each([true, false])('routes a native Bash decision only to its owning process: %s', async matching => {
  const { id } = setup('current');
  repository.threadCommands.update(id, { context: { claudeCode: { pendingControlRequest: { requestId: 'current', toolName: 'Bash', approvalMessageId: 'approval', originalInput: { command: 'original' }, nativeTerminal: { ownerId: 'owner', sessionId: 'session', dialogId: 'bash', revision: 'revision' } } } } });
  const answerBashDialog = vi.fn(async () => {}), answerFileDialog = vi.fn(), respond = vi.fn();
  mockService<Services, 'cli'>('cli', { claudeCode: { getNativeTerminal: vi.fn(() => ({ state: { ownerId: matching ? 'owner' : 'replacement', sessionId: 'session' }, answerBashDialog, answerFileDialog })), getHandle: vi.fn(() => ({ respond })) } as never });
  mockService<Services, 'chat'>('chat', { updateMessageState: vi.fn(), sendBlockMessage: vi.fn() });
  const result = await action({ threadId: id, requestId: 'current', originalInput: { command: 'tampered' }, response: { autoAccept: true } }, services);
  expect(result.success).toBe(matching); expect(answerFileDialog).not.toHaveBeenCalled(); expect(respond).not.toHaveBeenCalled();
  if (matching) expect(answerBashDialog).toHaveBeenCalledWith({ id: 'bash', revision: 'revision', sessionId: 'session', decision: 'allow' });
  else expect(answerBashDialog).not.toHaveBeenCalled();
  expect(repository.threadQueries.byId(id)?.context?.claudeCode?.autoAcceptEdits).toBeUndefined();
});

it.each(['EnterPlanMode', 'ExitPlanMode'].flatMap(toolName => [true, false].map(matching => ({ toolName, matching }))))('routes native $toolName only to its current owner: $matching', async ({ toolName, matching }) => {
  const { id } = setup('current')
  repository.threadCommands.update(id, { context: { claudeCode: { pendingControlRequest: { requestId: 'current', toolName, approvalMessageId: 'approval', originalInput: {}, nativeTerminal: { ownerId: 'owner', sessionId: 'session', dialogId: 'plan', revision: 'revision' } } } } })
  const answerPlanDialog = vi.fn(async () => {}), respond = vi.fn()
  mockService<Services, 'cli'>('cli', { claudeCode: { getNativeTerminal: vi.fn(() => ({ state: { ownerId: matching ? 'owner' : 'replacement', sessionId: 'session' }, answerPlanDialog })), getHandle: vi.fn(() => ({ respond })) } as never })
  mockService<Services, 'chat'>('chat', { updateMessageState: vi.fn(), sendBlockMessage: vi.fn() })
  const result = await action({ threadId: id, requestId: 'current', response: { choice: 'yes-default-keep-context', reason: 'Keep tests', plan: '# Reviewed', clearContext: true } }, services)
  expect(result.success).toBe(matching); expect(respond).not.toHaveBeenCalled()
  if (matching) expect(answerPlanDialog).toHaveBeenCalledWith({ id: 'plan', revision: 'revision', sessionId: 'session', choice: 'yes-default-keep-context', feedback: 'Keep tests', plan: '# Reviewed' })
  else expect(answerPlanDialog).not.toHaveBeenCalled()
})

it.each(['current', 'replacement'] as const)('reopens a timed-out edited plan only for the %s revision', async disposition => {
  const { id } = setup('current');
  const choice = { value: 'yes-accept-edits', label: 'Clear context and auto-accept edits', mode: 'acceptEdits', clearContext: true };
  const plan = { plan: '# Initial', planFilePath: '/owned/plan.md', choices: [choice], initialChoice: choice.value, empty: false, withheld: false };
  const native = { ownerId: 'owner', sessionId: 'session', dialogId: 'dialog', revision: 'current', plan };
  const pending = { requestId: 'current', approvalMessageId: 'approval', toolName: 'ExitPlanMode', nativeTerminal: native };
  const replacement = { ...pending, approvalMessageId: 'replacement', nativeTerminal: { ...native, revision: 'replacement' } };
  const setPending = (value: typeof pending) => repository.threadCommands.update(id, {
    context: { claudeCode: { pendingControlRequest: value, chatState: 'paused' } },
  });
  setPending(pending);
  const answerPlanDialog = vi.fn().mockImplementationOnce(async () => {
    if (disposition === 'replacement') setPending(replacement);
    throw new Error(CLAUDE_NATIVE_UI_TIMEOUT);
  }).mockResolvedValue(undefined);
  const owner = { state: { ...native, status: 'live' }, answerPlanDialog };
  mockService<Services, 'cli'>('cli', { claudeCode: { getNativeTerminal: () => owner } as never });
  const update = vi.fn(), send = vi.fn();
  mockService<Services, 'chat'>('chat', { updateMessageState: update, sendBlockMessage: send });
  const submit = () => action({ threadId: id, requestId: 'current', response: { choice: choice.value, plan: '# Edited' } }, services);
  const current = () => repository.threadQueries.byId(id)?.context?.claudeCode;
  await expect(submit()).resolves.toMatchObject({ success: false });
  expect(send).not.toHaveBeenCalled();
  expect(current()?.chatState).toBe('paused');
  if (disposition === 'replacement') {
    expect(update).not.toHaveBeenCalled();
    expect(current()?.pendingControlRequest).toEqual(replacement);
    return;
  }
  expect(update).toHaveBeenCalledExactlyOnceWith('approval', { responseTimestamp: undefined, blockResponse: undefined });
  expect(current()?.pendingControlRequest).toEqual({ ...pending, nativeTerminal: { ...native, problem: CLAUDE_NATIVE_UI_TIMEOUT } });
  await expect(submit()).resolves.toEqual({ success: true });
  expect(answerPlanDialog).toHaveBeenCalledTimes(2);
  expect(current()?.pendingControlRequest).toBeUndefined();
});

it('keeps native clear-context choices out of the print-session reset branch', async () => {
  const { id } = setup('current')
  const pending = { requestId: 'current', toolName: 'ExitPlanMode', approvalMessageId: 'approval', originalInput: {} }
  repository.threadCommands.update(id, { context: { claudeCode: { pendingControlRequest: { ...pending, nativeTerminal: { ownerId: 'owner', sessionId: 'session', dialogId: 'plan', revision: 'revision' } } } } })
  expect(await routeResponse({ threadId: id, messageId: 'approval', response: { approved: true, clearContext: true, choice: 'yes-auto-clear-context' } }, services)).toMatchObject({ success: true, toolName: 'ExitPlanMode', clearContext: false, denied: false })
  repository.threadCommands.update(id, { context: { claudeCode: { pendingControlRequest: pending } } })
  expect(await routeResponse({ threadId: id, messageId: 'approval', response: { approved: true, clearContext: true } }, services)).toMatchObject({ clearContext: true })
})

it.each(['WebFetch', 'Skill'] as const)('dispatches only the original %s choice token with exact feedback', async toolName => {
  const { id } = setup('current')
  const answerToolPermissionDialog = vi.fn(async () => {})
  const native = { ownerId: 'native-owner', sessionId: 'native-session', dialogId: 'native-dialog', revision: 'native-revision' }
  repository.threadCommands.update(id, { context: { claudeCode: { pendingControlRequest: { requestId: 'current', approvalMessageId: 'approval', toolName, nativeTerminal: native } } } })
  mockService<Services, 'cli'>('cli', { claudeCode: { getNativeTerminal: () => ({ state: native, answerToolPermissionDialog }) } as never })
  const response = { choice: 'yes', choiceToken: 'original-token', reason: '  Keep exact native feedback.  ' }
  await expect(action({ threadId: id, requestId: 'current', toolName, response }, services)).resolves.toEqual({ success: true })
  expect(answerToolPermissionDialog).toHaveBeenCalledExactlyOnceWith({ decision: 'allow', id: native.dialogId, revision: native.revision, sessionId: native.sessionId, toolName, choice: response.choice, choiceToken: response.choiceToken, feedback: response.reason })
  expect(repository.threadQueries.byId(id)?.context?.claudeCode?.pendingControlRequest).toBeUndefined()
})


it.each(['mcp__research__echo', 'Bash'])('keeps original generic %s decisions out of specialized and print routes', async toolName => {
  const { id } = setup('current')
  const answerGenericToolPermissionDialog = vi.fn(async () => {}), answerBashDialog = vi.fn(), respond = vi.fn()
  const native = { ownerId: 'native-owner', sessionId: 'native-session', dialogId: 'native-dialog', revision: 'native-revision', genericTool: { title: 'Tool use', ready: true, token: 'a'.repeat(64), details: [], choices: [], canCancel: true, defaultFocusValue: 'yes', choiceDescriptions: {} } }
  repository.threadCommands.update(id, { context: { claudeCode: { pendingControlRequest: { requestId: 'current', approvalMessageId: 'approval', toolName, nativeTerminal: native } } } })
  mockService<Services, 'cli'>('cli', { claudeCode: { getNativeTerminal: () => ({ state: native, answerGenericToolPermissionDialog, answerBashDialog }), getHandle: () => ({ respond }) } as never })
  const response = { choice: 'yes', choiceToken: 'original-token', reason: '  Preserve native feedback.  ' }
  await expect(action({ threadId: id, requestId: 'current', toolName, response }, services)).resolves.toEqual({ success: true })
  expect(answerGenericToolPermissionDialog).toHaveBeenCalledExactlyOnceWith({ decision: 'allow', id: native.dialogId, revision: native.revision, sessionId: native.sessionId, toolName, choice: response.choice, choiceToken: response.choiceToken, feedback: response.reason })
  expect(answerBashDialog).not.toHaveBeenCalled(); expect(respond).not.toHaveBeenCalled()
  expect(repository.threadQueries.byId(id)?.context?.claudeCode?.pendingControlRequest).toBeUndefined()
})
