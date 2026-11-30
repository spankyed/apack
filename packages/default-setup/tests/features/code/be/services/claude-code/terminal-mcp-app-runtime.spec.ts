import vm from 'node:vm'
import { randomUUID } from 'node:crypto'
import { claudeTerminalMcpAppRuntime } from '#features/code/be/services/claude-code/terminal-mcp-app-runtime.ts'

it('binds the private call to the claimed native peer and refuses a replacement or managed policy', async () => {
  const sessionId = randomUUID()
  let restricted = false
  const original = { name: 'release', type: 'connected', client: {}, config: { type: 'stdio' } }
  const state = { mcp: {
    clients: [original],
    tools: [{ name: 'mcp__release__review',
      mcpInfo: { serverName: 'release', toolName: 'review', uiMeta: { ui: { resourceUri: 'ui://review' } } },
      call: vi.fn(async (..._args: unknown[]) => ({})),
    }],
  } }
  const context = { session: {}, getAppState: () => state }
  const binding = { surface: 'terminal', toolContext: () => context }
  const call = vi.fn(async (_options: unknown) => ({ structuredContent: { completed: true } }))
  const read = vi.fn(async () => ({ subtype: 'success', response: { contents: [] } }))
  const use = { type: 'tool_use', id: 'exact-use', input: { document: 'release.md' } }
  const linked = {
    props: { tool: 'mcp__release__review', isErrored: false },
    messages: [{ uuid: 'assistant', message: { content: [use] } }],
    block: { content: 'Redisplayed by Claude' },
    message: { mcpMeta: { structuredContent: { reviewId: 1 }, _meta: { fixture: true } } },
  }
  const gate = { questionOptions: { q: () => sessionId },
    runtime: { ey: () => binding, Mc: () => restricted ? 'managed-policy' : null, Io: () => false,
      DS: (_session: unknown, action: () => unknown) => action() },
    referenceSearch: { Sne: () => false },
    referenceTransport: { mcpClientModule: () => ({ callMCPToolWithUrlElicitationRetry: call }) },
    mcp: { Q_n: () => [{ name: 'release', tools: [{ name: 'review', _meta: { ui: { visibility: ['app'], resourceUri: 'ui://review' } } }] }], hZn: read },
  }
  const modules: Record<string, unknown> = {
    'chunk-bx7jbfqx.js': { qp: () => false },
    'chunk-gmjteq1y.js': { Bvn: () => true },
    'chunk-mjk0wq49.js': { co: () => ({ serverName: 'release', toolName: 'review' }) },
    'chunk-sp5b4hyj.js': { cD: {} },
    'chunk-052h2mzv.js': { z$: (meta: unknown) => meta },
  }
  const { nativeMcpAppControl: run, observeNativeMcpToolCalls } = vm.runInNewContext(claudeTerminalMcpAppRuntime.replaceAll(
    /import\('\/\$bunfs\/root\/(.+?)'\)/g, "load('$1')") + ';({ nativeMcpAppControl, observeNativeMcpToolCalls })', {
    load: (file: string) => modules[file], randomUUID, originalContext: binding,
    toolResultFacts: (_n: unknown, id: string, result: string, assistant: string) =>
      id === 'exact-use' && result === 'result' && assistant === 'assistant' ? linked : undefined,
    nativeViewFacts: () => ({ view: { kind: 'main' }, sessionId, sequence: 1 }),
    readFileSync: () => JSON.stringify({ sessionId }), configUrl: '/fixture',
    process: { env: { CLAUDE_CODE_MCP_APPS_HOST: '1' } },
  })
  const abort = new AbortController()
  const request = { session_id: sessionId, server_name: 'release' }
  const { connectionId } = await run(gate, { ...request, operation: 'claim' }, abort)
  const bound = { ...request, connection_id: connectionId }
  const action = { ...bound, operation: 'call', tool: 'mcp__release__review', args: { choice: true } }

  await expect(run(gate, { ...bound, operation: 'read', uri: 'ui://review' }, abort)).resolves.toEqual({ contents: [] })
  await expect(run(gate, action, abort)).resolves.toMatchObject({ structuredContent: { completed: true } })
  expect(call).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    client: original, clientConnection: original, tool: 'review', resultNotForModel: true,
    signal: abort.signal, disallowTasks: true,
  }))
  const source = { toolUseId: 'exact-use', resultUuid: 'result', assistantUuid: 'assistant', toolName: 'review' }
  const openTranscript = (value = source) => run(gate, { ...request, operation: 'claim', source: value }, abort)
  await expect(openTranscript()).rejects.toThrow('no longer belongs')
  observeNativeMcpToolCalls(gate, context)
  await state.mcp.tools[0]!.call({}, { toolUseId: 'exact-use', getAppState: () => state })
  await expect(openTranscript()).resolves.toMatchObject({ connectionId, initial: {
    arguments: { document: 'release.md' },
    result: { content: [{ type: 'text', text: 'Redisplayed by Claude' }],
      structuredContent: { reviewId: 1 }, _meta: { fixture: true } },
  } })
  await expect(openTranscript({ ...source, resultUuid: 'tampered' })).rejects.toThrow('no longer belongs')
  restricted = true
  await expect(run(gate, action, abort)).rejects.toThrow('unavailable')
  restricted = false
  state.mcp.clients = [{ ...original, client: {} }]
  await expect(run(gate, action, abort)).rejects.toThrow('connection changed')
  await expect(openTranscript()).rejects.toThrow('no longer belongs')
  expect(call).toHaveBeenCalledOnce()
})
