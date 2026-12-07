import { claudeProfileOptions, sameClaudeProfile } from '../../../features/code/common/native-profile.ts';
import { replayQueuedMessage } from './_helpers/stream-consumer.ts';
/**
 * CC: Run Command — dispatcher for lightweight cc- commands (info, config, passthrough).
 *
 * Heavy operations are routed by the flow to separate actions:
 * - CC: Session Ops (cc-session-ops.ts) — resume, import
 * - CC: Thread Ops (cc-thread-ops.ts) — compact, fork, add-dir, set-dir
 */

import type { ActionMeta } from '@apackdev/sdk/build';
import type { Services, EntityId } from '#generated/services.ts';
import { getClaudeState, persistClaudeState, updateChatState, dequeueMessage } from './_helpers/thread-context.ts';
import { DONT_BYPASS } from './_helpers/auto-approve.ts';
import { parseCommandArguments } from '../../../features/code/common/command-arguments.ts';

export const meta: ActionMeta = {
  label: 'CC: Run Command',
  description: 'Unified dispatcher for cc- prefixed chat commands',
  category: 'claude-code',
  input: {
    command: { type: 'string', description: 'Full command name (e.g. cc-sessions)', required: true },
    text: { type: 'string', description: 'Arguments after the command', required: false },
    threadId: { type: 'string', description: 'Thread ID for response', required: false },
    references: { type: 'object', description: 'Attached references (images, files, context)', required: false },
  },
};

type Handler = (
  args: string[],
  services: Services,
  threadId?: string,
  rawText?: string,
) => Promise<{ text: string; data?: any }>;

// ── Passthrough commands ─────────────────────────────────────────────
// Commands that map directly to `claude <subcommand> [...args]` and
// relay stdout. Only commands registered as top-level CLI subcommands
// (via Commander.js in main.tsx) work here — REPL-only slash commands
// need dedicated handlers instead.

const PASSTHROUGH: Record<string, { cmd: string; defaultArgs?: string[] }> = {
  doctor: { cmd: 'doctor' },
  agents: { cmd: 'agents' },
};

function makePassthroughHandler(spec: { cmd: string; defaultArgs?: string[] }): Handler {
  return async (args, services) => {
    const fullArgs = [spec.cmd, ...(args.length > 0 ? args : spec.defaultArgs ?? [])];
    const result = await services.cli.claudeCode.exec(fullArgs);
    const output = (result.stdout + result.stderr).trim();
    return { text: output || `(no output from cc-${spec.cmd})` };
  };
}

// ── Handler registry ────────────────────────────────────────────────

const handlers: Record<string, Handler> = {
  mcp: handleMcp,
  sessions: handleSessions,
  config: handleConfig,
  status: handleStats,
  model: handleModel,
  models: handleModels,
  memory: handleMemory,
  skills: handleSkills,
  stats: handleStats,
  rename: handleRename,
  bypass: handleBypass,
  // Passthrough commands — exec and relay stdout
  ...Object.fromEntries(
    Object.entries(PASSTHROUGH).map(([name, spec]) => [name, makePassthroughHandler(spec)]),
  ),
};

// ── Dispatcher ──────────────────────────────────────────────────────

export async function action(
  params: Record<string, any>,
  services: Services,
) {
  const { command, text, threadId } = params;
  const name = (command as string).replace(/^cc-/, '');
  const input = typeof text === 'string' ? text.trim() : '';
  const args = input ? input.split(/\s+/) : [];

  const handler = handlers[name];

  let result: { text: string; data?: any; blocks?: any[]; skipMessage?: boolean };

  if (handler) {
    try {
      result = await handler(args, services, threadId, input);
    } catch (error: any) {
      result = { text: `cc-${name} failed: ${error?.message || 'Unknown error'}` };
    }
  } else {
    const available = Object.keys(handlers).map(k => `cc-${k}`).join(', ');
    result = { text: `Unknown command: cc-${name}\nAvailable: ${available}` };
  }

  if (threadId && !result.skipMessage) {
    services.chat.sendBlockMessage({
      threadId,
      text: result.text,
      blocks: result.blocks ?? [],
    });
  }

  return { success: !!handler, command: `cc-${name}`, text: result.text, data: result.data };
}

// ── Handlers ────────────────────────────────────────────────────────

async function handleSessions(
  args: string[],
  services: Services,
  threadId?: string,
): Promise<{ text: string; data?: any; blocks?: any[] }> {
  // Resolve effective cwd from thread context so sessions are scoped to the
  // correct project directory (e.g. thread created via "+ new thread" menu).
  const prior = threadId ? getClaudeState(services, threadId) : undefined;
  const codeSettings = services.settings.get({ kind: 'feature', featureRef: 'default-setup/code' }) as any;
  const effectiveCwd = prior?.cwdOverride
    || prior?.cwd
    || codeSettings?.defaultBaseDirectory
    || codeSettings?.baseDirectory
    || undefined;
  const cwdOpts = { ...(effectiveCwd ? { cwd: effectiveCwd } : {}), ...claudeProfileOptions(prior) };

  const [sessionId] = args;

  if (sessionId) {
    const entries = await services.cli.claudeCode.viewSession(sessionId, cwdOpts);
    const summary = entries
      .filter(e => e.type === 'user' || e.type === 'assistant')
      .slice(0, 10)
      .map(e => `[${e.type}] ${typeof e.message === 'string' ? e.message : JSON.stringify(e.message)}`)
      .join('\n');
    return {
      text: summary || `Session ${sessionId}: no messages found`,
      data: entries,
    };
  }

  const sessions = await services.cli.claudeCode.listSessions(cwdOpts);
  if (!sessions.length) return { text: 'No sessions found.' };

  const items = sessions.map(s => ({
    id: s.id,
    title: s.title || '(untitled)',
    modifiedAt: s.modifiedAt ? new Date(s.modifiedAt).toISOString() : '',
    size: s.size ?? 0,
  }));

  return {
    text: `${sessions.length} sessions`,
    blocks: [{ type: 'session-list', props: { sessions: items } }],
    data: sessions,
  };
}

async function handleConfig(
  args: string[],
  services: Services,
  threadId?: string,
): Promise<{ text: string; data?: any }> {
  const [subcommand, key, ...rest] = args;

  if (!subcommand) {
    return { text: 'Usage: /cc-config get <key> | set <key> <value>' };
  }

  const settings = await services.cli.claudeCode.readSettings(claudeProfileOptions(threadId ? getClaudeState(services, threadId) : undefined));

  switch (subcommand) {
    case 'get': {
      if (!key) return { text: 'Usage: /cc-config get <key>' };
      const value = settings[key];
      if (value === undefined) return { text: `(no value for "${key}")` };
      const display = typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);
      return { text: display, data: value };
    }
    case 'set': {
      if (!key || !rest.length) return { text: 'Usage: /cc-config set <key> <value>' };
      const raw = rest.join(' ');
      let parsed: any = raw;
      try { parsed = JSON.parse(raw); } catch { /* keep as string */ }
      settings[key] = parsed;
      await services.cli.claudeCode.writeSettings(settings, claudeProfileOptions(threadId ? getClaudeState(services, threadId) : undefined));
      return { text: `Set ${key} = ${raw}` };
    }
    default:
      return { text: `Unknown config subcommand: ${subcommand}\nUsage: /cc-config get <key> | set <key> <value>` };
  }
}

async function handleModels(args: string[], services: Services, threadId?: string): Promise<{ text: string }> {
  const includeUnsupportedModels = args.length === 2 && args[0] === 'start' && args[1] === '--include-unsupported-models';
  if (!includeUnsupportedModels && (args.length > 1 || (args.length === 1 && args[0] !== 'start'))) return { text: 'Usage: cc-models [start [--include-unsupported-models]]' };
  const prior = threadId ? getClaudeState(services, threadId) : undefined;
  const cwd = prior?.cwdOverride || prior?.cwd || services.cli.claudeCode.getWorkingDir();
  const conversation = threadId ? services.cli.claudeCode.getConversation(threadId) : undefined;
  const native = threadId ? services.cli.claudeCode.getNativeTerminal(threadId) : undefined;
  const matchingNative = native?.state.cwd === cwd ? native : undefined;
  const handle = conversation?.owner.sessionCwd === cwd ? conversation.owner.handle : undefined;
  if (!matchingNative && !handle && args[0] !== 'start') return { text: 'No matching native conversation is running. Use cc-models start to read with a temporary native process. Starting and closing it can run configured session hooks.' };
  const nativeSessionId = matchingNative?.state.sessionId;
  const catalog = matchingNative ? await matchingNative.getModels({ includeUnsupportedModels }) : handle && !includeUnsupportedModels ? await handle.getModels() : await services.cli.claudeCode.getModels({ cwd, ...claudeProfileOptions(prior), ...(includeUnsupportedModels ? { includeUnsupportedModels: true } : {}) });
  if (matchingNative && (services.cli.claudeCode.getNativeTerminal(threadId!) !== matchingNative || matchingNative.state.sessionId !== nativeSessionId)) return { text: 'Claude conversation changed while reading its model catalog.' };
  const rows = catalog.models.map(model => {
    const capabilities = [
      ['Effort', model.supportsEffort], ['Adaptive thinking', model.supportsAdaptiveThinking],
      ['Fast mode', model.supportsFastMode], ['Auto mode', model.supportsAutoMode], ['Thinking off', model.supportsThinkingOff],
    ].filter(([, value]) => typeof value === 'boolean').map(([label, value]) => `${label}: ${value ? 'yes' : 'no'}`);
    const details = [model.description, model.supportedEffortLevels ? `Effort levels: ${model.supportedEffortLevels.join(', ') || '(none)'}` : undefined, ...capabilities];
    return `${model.value}: ${model.displayName}${model.disabled === true ? ' [unavailable]' : ''}${model.resolvedModel ? ` (${model.resolvedModel})` : ''}${details.filter(Boolean).map(detail => `\n  ${detail}`).join('')}`;
  });
  return { text: `${rows.join('\n') || 'Native catalog is empty.'}\n\nUse cc-model <alias or model id> for this thread; acknowledged selection and last reported model are separate. This catalog is not an exhaustive list of custom model IDs and does not identify the active selection.` };
}

async function handleModel(
  args: string[],
  services: Services,
  threadId?: string,
): Promise<{ text: string; data?: any }> {
  if (!threadId) return { text: 'Select a thread before choosing its Claude model.' };
  const prior = getClaudeState(services, threadId);
  if (args.length === 0) return { text: `Selected: ${prior?.modelOverride || 'default'}\nLast reported: ${prior?.model || '(not yet reported)'}` };
  if (args.length !== 1) return { text: 'Usage: cc-model <alias or model id>' };
  const selection = args[0]!;
  const native = services.cli.claudeCode.getNativeTerminal(threadId);
  if (native) {
    if (native.busy) return { text: 'Wait for the Claude conversation to become idle before changing model.' };
    const cwd = prior?.cwdOverride || prior?.cwd || services.cli.claudeCode.getWorkingDir();
    if (native.state.cwd !== cwd) return { text: 'The native conversation directory does not match this project.' };
    const sessionId = native.state.sessionId;
    const accepted = await native.setModel(selection);
    if (services.cli.claudeCode.getNativeTerminal(threadId) !== native || native.state.sessionId !== sessionId) return { text: 'Claude conversation changed while choosing the model.' };
    persistClaudeState(services, threadId, { modelOverride: accepted.selection });
    return { text: `${accepted.notice}\n\nModel selection accepted: ${accepted.selection}. The next turn will report the effective model.` };
  }
  const conversation = services.cli.claudeCode.getConversation(threadId);
  if (conversation) {
    if (conversation.owner.busy) return { text: 'Wait for the Claude conversation to become idle before changing model.' };
    const cwd = prior?.cwdOverride || prior?.cwd || services.cli.claudeCode.getWorkingDir();
    if (conversation.owner.sessionCwd !== cwd) return { text: 'The native conversation directory does not match this project. Start a conversation in this project before changing its model.' };
    try {
      await conversation.owner.handle.setModel(selection);
      persistClaudeState(services, threadId, { modelOverride: selection });
      return { text: `Model selection accepted: ${selection}. The next turn will report the effective model.` };
    } finally {
      if (!conversation.owner.busy && !conversation.owner.closing) {
        const queued = dequeueMessage(services, threadId);
        if (queued) await replayQueuedMessage(services, threadId as EntityId, queued, services.logger);
      }
    }
  }
  persistClaudeState(services, threadId, { modelOverride: selection });
  return { text: `Model selected for the next launch: ${selection}. Claude will validate it when starting.` };
}

async function handleMemory(
  args: string[],
  services: Services,
  threadId?: string,
): Promise<{ text: string }> {
  const editing = args.length > 0;
  const dream = args[0] === 'dream';
  if (editing && (args.length !== 2 || (!dream && args[0] !== 'auto') || !['on', 'off'].includes(args[1]!))) {
    return { text: 'Use /cc-memory to list instructions, /cc-memory auto on|off for Auto-memory, or /cc-memory dream on|off for Auto-dream.' };
  }
  const label = dream ? 'Auto-dream' : 'Auto-memory';
  const claude = services.cli.claudeCode;
  const state = () => threadId ? getClaudeState(services, threadId) : undefined;
  const prior = state();
  const directory = (current: typeof prior) => current?.cwdOverride || current?.cwd || claude.getWorkingDir();
  const cwd = directory(prior);
  const profile = prior?.profile ?? claude.profile();
  const opts = { cwd, ...claudeProfileOptions({profile}) };
  const native = threadId ? claude.getNativeTerminal(threadId) : undefined;
  const owner = threadId && !native ? claude.getConversation(threadId)?.owner : undefined;
  const session = () => native?.state.sessionId ?? owner?.sessionId;
  const sessionId = session();
  const current = () => {
    const next = state();
    return directory(next) === cwd && sameClaudeProfile(next?.profile ?? claude.profile(), profile)
      && (!threadId || (claude.getNativeTerminal(threadId) === native
        && (native || claude.getConversation(threadId)?.owner === owner) && session() === sessionId));
  };
  const busy = () => threadId ? claude.isConversationBusy(threadId) : false;
  if ((native || owner) && (native?.state.cwd ?? owner?.sessionCwd) !== cwd) {
    return { text: 'The active Claude conversation is in a different directory. Stop it before reading or changing memory for this project.' };
  }
  if (busy() && (editing || (!owner && !native))) {
    return { text: 'Wait for the Claude conversation to become idle before using memory controls.' };
  }
  const temporary = native || owner ? undefined : await claude.query({
    ...opts, strictMcpConfig: true, keepStdinOpen: true, noSessionPersistence: true,
  });
  const handle = native ?? owner?.handle ?? temporary!;
  try {
    let memory = await handle.getMemoryDialog();
    if (!current()) return { text: 'Claude conversation or profile changed while reading memory.' };
    let notice = '';
    if (editing) {
      if (busy()) return { text: `Wait for the Claude conversation to become idle before changing ${label}.` };
      const preference = dream ? memory.auto_dream : memory.auto_memory;
      if (dream && !memory.auto_dream.shown) return { text: 'Auto-dream is unavailable in this Claude session.' };
      if (!preference.toggleable) return { text: `${label} cannot be changed in this session: ${preference.status}` };
      const enabled = args[1] === 'on';
      if (native) {
        if (dream) await native.setAutoDream(enabled);
        else await native.setAutoMemory(enabled);
      } else if (dream) {
        await claude.setAutoDream(enabled, opts);
      } else {
        await claude.setAutoMemory(enabled, opts);
      }
      notice = `Saved user ${label} preference: ${enabled ? 'on' : 'off'}.\n`;
      try {
        memory = await handle.getMemoryDialog();
      } catch {
        return { text: notice + 'Claude did not return the effective memory status. Run /cc-memory to refresh.' };
      }
      if (!current()) return { text: notice + 'The conversation changed. Run /cc-memory to read the current status.' };
    }
    const lines = memory.files.map(file => `${file.label} [${file.kind}]${file.exists ? '' : ' (missing)'}  ${file.path}`);
    for (const folder of memory.folders) lines.push(`${folder.label}  ${folder.path}`);
    for (const saved of memory.memories ?? []) lines.push(`${saved.name}${saved.type ? ` [${saved.type}]` : ''}  ${saved.path}`);
    lines.push(`Auto-memory: ${memory.auto_memory.status}`);
    if (memory.auto_dream.shown) lines.push(`Auto-dream: ${memory.auto_dream.status}${memory.auto_dream.detail ? ` · ${memory.auto_dream.detail}` : ''}`);
    return { text: notice + lines.join('\n') };
  } finally {
    await temporary?.close();
  }
}

async function handleSkills(
  _args: string[],
  services: Services,
  threadId?: string,
): Promise<{ text: string; data?: any }> {
  const skills = await services.cli.claudeCode.listSkills(claudeProfileOptions(threadId ? getClaudeState(services, threadId) : undefined));
  if (!skills.length) return { text: 'No skills installed.' };
  const lines = skills.map((s: any) => {
    const scope = s.scope ? ` [${s.scope}]` : '';
    return `${s.name}${scope}`;
  });
  return { text: lines.join('\n'), data: skills };
}

async function handleStats(
  _args: string[],
  services: Services,
  threadId?: string,
): Promise<{ text: string; data?: any }> {
  const [version, auth, settings] = await Promise.all([
    services.cli.claudeCode.version(),
    services.cli.claudeCode.authStatus(claudeProfileOptions(threadId ? getClaudeState(services, threadId) : undefined)),
    services.cli.claudeCode.readSettings(claudeProfileOptions(threadId ? getClaudeState(services, threadId) : undefined)),
  ]);
  const lines = [
    `Version: ${version.trim()}`,
    `Auth: ${(auth.authenticated ?? auth.loggedIn) ? 'authenticated' : 'not authenticated'}`,
  ];
  if (settings.model) lines.push(`Model: ${settings.model}`);
  return { text: lines.join('\n'), data: { version, auth, settings } };
}

async function handleMcp(args: string[], services: Services, threadId?: string, rawText = '') {
  const status = args.length === 0 || args[0] === 'list' || args[0] === 'status';
  const operation = args[0] === 'reconnect' || args[0] === 'enable' || args[0] === 'disable' ? args[0] : undefined;
  if (operation && (args.length !== 2 || !args[1]?.trim())) return { text: 'Usage: cc-mcp reconnect|enable|disable <server-name>' };
  if (status && args.length > 1) return { text: 'Usage: cc-mcp [status|list]' };
  if ((status || operation) && threadId) {
    const native = services.cli.claudeCode.getNativeTerminal(threadId);
    const conversation = native ? undefined : services.cli.claudeCode.getConversation(threadId);
    const owner = native ?? conversation?.owner.handle;
    if (owner) {
      const sessionId = native?.state.sessionId ?? conversation?.owner.sessionId;
      const result = operation ? await owner.controlMcpServer(args[1]!, operation) : await owner.getMcpStatus();
      if (native ? services.cli.claudeCode.getNativeTerminal(threadId) !== native || native.state.sessionId !== sessionId
        : services.cli.claudeCode.getConversation(threadId) !== conversation || conversation?.owner.sessionId !== sessionId)
        return { text: 'The Claude conversation changed while reading MCP status.' };
      const rows = result.mcpServers.map(server => `${server.name}: ${server.status}${server.serverInfo ? ` — ${server.serverInfo.name} ${server.serverInfo.version}` : ''}${server.tools?.length ? `\n  Tools: ${server.tools.map(tool => tool.name).join(', ')}` : ''}`);
      return { text: `Live MCP connections:\n${rows.join('\n') || 'No MCP servers in this conversation.'}`, data: result };
    }
  }
  if (operation) return { text: 'No live Claude conversation. Start a conversation before controlling its MCP connections.' };
  if (args[0] === 'status') return { text: 'No live Claude conversation. Use cc-mcp list to inspect saved configuration.' };
  const prior = threadId ? getClaudeState(services, threadId) : undefined;
  const cwd = prior?.cwdOverride || prior?.cwd;
  // Keep a bare JSON object as one argument. Quoted input uses the shared literal argv parser.
  const config = args[0] === 'add-json' ? /^(.*?)\s+(\{.*\})(?:\s+(.*))?$/s.exec(rawText) : null;
  const argv = config
    ? [...parseCommandArguments(config[1]!), config[2]!, ...parseCommandArguments(config[3] ?? '')]
    : parseCommandArguments(rawText);
  if (argv[0] === 'add-from-claude-desktop') {
    const options = argv.slice(1, argv.includes('--') ? argv.indexOf('--') : undefined);
    if (!options.some(option => option === '--help' || option === '-h')) {
      return { text: 'Claude Desktop import opens an interactive picker on macOS or WSL. To import, run `claude mcp add-from-claude-desktop` in a terminal set to the intended project and Claude profile.' };
    }
  }
  const result = await services.cli.claudeCode.exec(['mcp', ...(argv.length ? argv : ['list'])], {
    ...(cwd && { cwd }), ...claudeProfileOptions(prior),
  });
  const output = (result.stdout + result.stderr).trim() || '(no output from cc-mcp)';
  return { text: status ? `Saved MCP configuration:\n${output}` : output };
}

async function handleRename(
  args: string[],
  services: Services,
  threadId?: string,
): Promise<{ text: string; data?: any }> {
  if (!threadId) return { text: 'No active thread — run a Claude Code turn first.' };

  const ccState = getClaudeState(services, threadId);
  const sessionId = ccState?.sessionId;
  if (!sessionId) return { text: 'No active session — run a Claude Code turn first.' };

  let newTitle: string, nativeNotice: string | undefined;
  const native = services.cli.claudeCode.getNativeTerminal(threadId);
  if (native) {
    if (native.state.sessionId !== sessionId) return { text: 'The native conversation changed. Retry rename on the current session.' };
    const result = await native.renameSession(args.join(' '));
    if (services.cli.claudeCode.getNativeTerminal(threadId) !== native || native.state.sessionId !== sessionId)
      return { text: 'The native conversation changed before rename could be reflected in this thread.' };
    newTitle = result.title; nativeNotice = result.message;
  } else {
    if (!args.length) return await renameFromClaudeSuggestion(services, threadId as EntityId, sessionId);
    newTitle = args.join(' ');
    const conversation = services.cli.claudeCode.getConversation(threadId);
    if (conversation) {
      await conversation.owner.handle.renameSession(newTitle, sessionId);
      if (services.cli.claudeCode.getConversation(threadId) !== conversation || getClaudeState(services, threadId)?.sessionId !== sessionId)
        return { text: 'The Claude conversation changed before rename could be reflected in this thread.' };
    }
    else await services.cli.claudeCode.renameSession(sessionId, newTitle, {
      ...(ccState.cwd && { cwd: ccState.cwd }), ...claudeProfileOptions(ccState),
    });
  }

  services.repository.threadCommands.update(threadId as any, { topic: newTitle });

  return { text: nativeNotice ?? `Renamed to: ${newTitle}` };
}

async function renameFromClaudeSuggestion(services: Services, threadId: EntityId, sessionId: string): Promise<{ text: string }> {
  const thread = services.repository.chatQueries.threadData(threadId);
  const topic = services.repository.threadQueries.byId(threadId)?.topic;
  const description = (thread?.messages ?? [])
    .filter(m => !m.compacted && m.status !== 'cancelled' && m.text
      && !(m.sender === 'user' && /^\/\S+/.test(m.text)))
    .slice(-10)
    .map(m => `[${m.sender === 'user' ? 'User' : 'Assistant'}] ${m.text}`)
    .join('\n');
  if (!description) return { text: 'There is no conversation text to name. Enter a title after /cc-rename.' };

  const cli = services.cli.claudeCode;
  const conversation = cli.getConversation(threadId);
  const owner = conversation?.owner;
  const state = getClaudeState(services, threadId);
  const isCurrent = () => !cli.getNativeTerminal(threadId) && cli.getConversation(threadId) === conversation
    && (!conversation || conversation.owner === owner && owner?.sessionId === sessionId)
    && getClaudeState(services, threadId)?.sessionId === sessionId
    && services.repository.threadQueries.byId(threadId)?.topic === topic;
  const changed = { text: 'The conversation or thread name changed while Claude was suggesting a title. Retry rename if needed.' };
  if (!isCurrent()) return changed;
  const handle = owner?.handle ?? await cli.query({ ...claudeProfileOptions(state),
    ...(state?.cwd && { cwd: state.cwd }), resume: sessionId, keepStdinOpen: true,
  });
  try {
    if (!isCurrent()) return changed;
    const title = (await handle.suggestSessionTitle(description))?.trim();
    if (!isCurrent()) return changed;
    if (!title || title.length > 60 || /[\r\n]/.test(title)) {
      return { text: 'Claude did not suggest a usable title. Enter a title after /cc-rename.' };
    }
    await handle.renameSession(title, sessionId);
    if (!isCurrent()) return changed;
    services.repository.threadCommands.update(threadId, { topic: title });
    return { text: `Renamed to: ${title}` };
  } finally {
    if (!conversation) await handle.close();
  }
}

async function handleBypass(
  _args: string[],
  services: Services,
  threadId?: string,
): Promise<{ text: string; data?: any }> {
  if (!threadId) return { text: 'No active thread — run a Claude Code turn first.' };

  const prior = getClaudeState(services, threadId);
  if (!prior) return { text: 'No Claude Code state on this thread.' };

  const current = prior.permissionMode ?? 'default';
  const enabling = current !== 'bypassPermissions';
  const mode = enabling ? 'bypassPermissions' : 'default';
  const updates: Record<string, unknown> = { permissionMode: mode };

  // Auto-approve pending control request when enabling bypass
  if (enabling) {
    const pending = prior.pendingControlRequest;
    if (pending?.requestId && !DONT_BYPASS.has(pending.toolName)) {
      const handle = (services.cli as any).claudeCode.getHandle(threadId);
      if (handle) {
        handle.respond(pending.requestId, {
          behavior: 'allow',
          updatedInput: pending.originalInput ?? {},
        });
        services.chat.updateMessageState(pending.approvalMessageId as any, {
          responseTimestamp: Date.now(),
          blockResponse: { approved: true },
        } as any);
        updates.pendingControlRequest = undefined;
        updates.isRunning = true;
      }
    }
  }

  persistClaudeState(services, threadId, updates as any);

  if (updates.isRunning) {
    updateChatState(services, threadId as any, 'working');
  }

  return { text: enabling ? 'Bypass enabled' : 'Bypass disabled' };
}
