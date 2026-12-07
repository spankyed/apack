import assert from 'node:assert/strict'
import { cpuBudget } from '@apackdev/testing/vitest'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { readFile, writeFile, readdir, stat } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createClaudeTerminalBridge } from '#features/code/be/services/claude-code/terminal-bridge.ts'
const session = '11111111-1111-4111-8111-111111111111'
let bridge: Awaited<ReturnType<typeof createClaudeTerminalBridge>> | undefined
async function config() { return JSON.parse(await readFile(bridge!.directory + '/observer.json', 'utf8')) }
/** Node-hosted helper fixtures supply policy reads; the real UI module requires the pinned Claude binary. */
async function standInHelperPolicy(policy?: string) {
  await writeFile(join(bridge!.directory, 'ui.mjs'), `let prepared=false;export function bindNativeHelperObservationReader(reader){if(typeof reader!=='function')throw Error('Invalid observation reader');}export function bindNativeMainStatusReconciliation(binding){if(typeof binding.startedAt!=='function'||typeof binding.reconcile!=='function')throw Error('Invalid main status reconciliation');}export async function prepareNativeHelperPolicy(){await Promise.resolve();prepared=true;}export function readNativeHelperCommands(){return {main:null,subagent:null,prefix:undefined}};export function readNativeHelperPolicy(){if(!prepared)throw Error('Policy was not prepared');return ${JSON.stringify(policy) ?? 'undefined'};}`)
}
async function request(path: string, body: unknown, token?: string) {
  const value = await config()
  return new Promise<{ status: number; value: Record<string, unknown> }>((resolve, reject) => {
    const req = http.request({ socketPath: value.socketPath, path, method: 'POST', agent: false, headers: { 'content-type': 'application/json', 'x-apack-native-token': token ?? value.token } }, response => {
      let bytes = ''; response.on('data', chunk => { bytes += chunk }); response.on('end', () => resolve({ status: response.statusCode!, value: JSON.parse(bytes) }))
    }); req.on('error', reject); req.end(JSON.stringify(body))
  })
}
async function observed(command = 'main') {
  return { sessionId: session, parentPid: process.pid, childPid: process.pid + 1, kind: 'main', command, generation: (await config()).generations.main, startedAt: '100', stdout: 'native output', code: 0, signal: null, truncated: false }
}
async function create(enter = () => {}, pasteImage?: (path: string) => void) {
  bridge = await createClaudeTerminalBridge({ backgroundAuthority: () => ({prepare:async()=>{}, identify: async () => {throw Error("No child in this fixture")},close: async () => {}}), sessionId: session, settings: { effective: { statusLine: { type: 'command', command: 'main' }, subagentStatusLine: { type: 'command', command: 'sub' } }, sources: [] }, ownsProcess: async pid => pid === process.pid, changed() {}, enter, pasteImage })
  await request('/observer-ready', { sessionId: session, pid: process.pid })
  await request('/poll', { sessionId: session, agents: [], statusCommand: 'main', subagentCommand: 'sub', shellPrefix: null })
}
afterEach(async () => { vi.useRealTimers(); await bridge?.close(); bridge = undefined })
it('admits one private permission writer across native owners until its socket closes', async () => {
  await create()
  const first = await config()
  const peerSession = randomUUID()
  const peerPid = process.pid + 1
  const peer = await createClaudeTerminalBridge({
    backgroundAuthority: () => ({ prepare: async () => {}, identify: async () => { throw new Error('No child in this fixture') }, close: async () => {} }),
    sessionId: peerSession, settings: { effective: {}, sources: [] },
    ownsProcess: async pid => pid === peerPid, changed() {}, enter() {},
  })
  const peerConfig = JSON.parse(await readFile(join(peer.directory, 'observer.json'), 'utf8'))
  const connect = (conf: { socketPath: string; token: string; sessionId: string; transportEpoch: string }, pid: number, path = '/permission-rule-write') => new Promise<{ status: number; close(): void }>((resolve, reject) => {
    const req = http.request({ socketPath: conf.socketPath, path, method: 'POST', agent: false, headers: { 'x-apack-native-token': conf.token } }, response => {
      response.resume()
      resolve({ status: response.statusCode!, close: () => req.destroy() })
    })
    req.on('error', reject)
    req.end(JSON.stringify({ sessionId: conf.sessionId, ownerEpoch: conf.transportEpoch, pid, source: 'userSettings' }))
  })
  try {
    expect((await connect(peerConfig, peerPid, '/observer-ready')).status).toBe(200)
    expect((await connect(first, process.pid, '/observer-ready')).status).toBe(200)
    expect((await connect(first, peerPid)).status).toBe(409)
    expect((await connect({ ...first, transportEpoch: 'old' }, process.pid)).status).toBe(409)
    const heartbeat = { sessionId: session, pid: process.pid, sequence: 1, view: {kind: 'main'}, heartbeat: true }
    expect((await request('/native-view', heartbeat)).value).not.toHaveProperty('permissionRuleRevisions')
    const held = await connect(first, process.pid)
    try {
      expect(held.status).toBe(200)
      expect((await connect(peerConfig, peerPid)).status).toBe(423)
      expect((await request('/native-view', heartbeat)).value).not.toHaveProperty('permissionRuleRevisions')
    } finally { held.close() }
    await vi.waitFor(async () => {
      const resumed = await connect(peerConfig, peerPid)
      resumed.close()
      expect(resumed.status).toBe(200)
    })
    expect((await request('/native-view', heartbeat)).value.permissionRuleRevisions).toEqual({
      userSettings: expect.any(Number), projectSettings: 0, localSettings: 0,
    })
  } finally { await peer.close() }
})

it('starts worker lookup after the original native background command is prepared', async () => {
  const prepare = vi.fn(async () => {})
  bridge = await createClaudeTerminalBridge({
    backgroundAuthority: () => ({prepare, identify: async () => { throw Error('No child in this fixture') }, close: async () => {}}),
    sessionId: session, settings: { effective: {}, sources: [] },
    ownsProcess: async pid => pid === process.pid, changed() {}, enter() {},
  })
  await request('/observer-ready', { sessionId: session, pid: process.pid })
  const conf = await config()
  const native = http.createServer(async (incoming, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of incoming) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    const result = body.request.text === '/background refused' ? {kind:'not_command'} : {kind:'prepared',id:randomUUID()}
    response.writeHead(200, {'content-type':'application/json'})
    response.end(JSON.stringify({id:body.id,pid:body.ownerPid,sessionId:body.sessionId,result}))
  })
  await new Promise<void>(resolve => native.listen(conf.uiSocketPath, resolve))
  try {
    const command = (text: string) => bridge!.uiTransport.request({subtype:'apack_ui_parent_command',operation:'prepare',text})
    await command('/config')
    await command('/background refused')
    expect(prepare).not.toHaveBeenCalled()
    await command('/background Review release notes')
    expect(prepare).toHaveBeenCalledOnce()
    await command('/background Review release notes')
    expect(prepare).toHaveBeenCalledOnce()
  } finally { native.closeAllConnections(); await new Promise<void>(resolve => native.close(() => resolve())) }
})

it('prepares the reader only for a background notification on the live owned session', async () => {
  const prepare = vi.fn(async () => {})
  bridge = await createClaudeTerminalBridge({
    backgroundAuthority: () => ({prepare, identify: async () => { throw Error('No child in this fixture') }, close: async () => {}}),
    sessionId: session, settings: { effective: {}, sources: [] },
    ownsProcess: async pid => pid === process.pid, changed() {}, enter() {},
  })
  expect((await request('/background-prepare', { sessionId: session })).status).toBe(409)
  await request('/observer-ready', { sessionId: session, pid: process.pid })
  expect((await request('/background-prepare', { sessionId: randomUUID() })).status).toBe(409)
  expect((await request('/background-prepare', { sessionId: session }, 'foreign')).status).toBe(403)
  expect(prepare).not.toHaveBeenCalled()
  expect((await request('/background-prepare', { sessionId: session })).status).toBe(200)
  expect((await request('/background-prepare', { sessionId: session })).status).toBe(200)
  expect(prepare).toHaveBeenCalledOnce()
})

it('reopens a parent bridge with fresh plugin bindings and preserves the prior worker files', async () => {
  await create()
  const previous = bridge!, observer = previous.backgroundObserver, pluginRoot = previous.pluginRoot
  const previousPlugin = await readFile(join(pluginRoot, 'hooks/register.ts'), 'utf8')
  const watchedFiles = ['.claude-plugin/plugin.json', 'hooks/hooks.json', 'hooks/register.ts'].map(file => join(pluginRoot, file))
  const previouslyWatched = await Promise.all(watchedFiles.map(file => stat(file, {bigint:true})))
  await previous.close(); bridge = undefined
  try {
    bridge = await createClaudeTerminalBridge({ backgroundObserver: observer, backgroundAuthority: () => ({ prepare:async()=>{}, identify: async () => { throw Error('No child in this fixture') }, close: async () => {} }), sessionId: session, settings: { effective: {}, sources: [] }, ownsProcess: async pid => pid === process.pid, changed() {}, enter() {} })
    expect(bridge.backgroundObserver).toBe(observer)
    expect(bridge.pluginRoot).not.toBe(pluginRoot)
    expect(await readFile(join(pluginRoot, 'hooks/register.ts'), 'utf8')).toBe(previousPlugin)
    expect(await readFile(join(bridge.pluginRoot, 'hooks/register.ts'), 'utf8')).not.toBe(previousPlugin)
    expect(JSON.parse(await readFile(join(bridge.pluginRoot, 'hooks/hooks.json'), 'utf8')).modules).toEqual(['./register.ts'])
    const watched = await Promise.all(watchedFiles.map(file => stat(file, {bigint:true})))
    expect(watched.map(({ino, mtimeNs}) => ({ino, mtimeNs}))).toEqual(previouslyWatched.map(({ino, mtimeNs}) => ({ino, mtimeNs})))
    expect((await request('/observer-ready', { sessionId: session, pid: process.pid })).status).toBe(200)
    expect((await request('/poll', { sessionId: session, agents: [] })).status).toBe(200)
  } finally { await bridge?.close(); bridge = undefined; await observer.close() }
  await expect(stat(pluginRoot)).rejects.toMatchObject({code:'ENOENT'})
})

it('fences prompt requests by session and nonce and never enters a rejected or repeated request', async () => {
  const enter = vi.fn()
  bridge = await createClaudeTerminalBridge({ backgroundAuthority: () => ({prepare:async()=>{}, identify: async () => {throw Error("No child in this fixture")},close: async () => {}}), sessionId: session, settings: { effective: { statusLine: { type: 'command', command: '/usr/bin/printf fixture' } }, sources: [] }, changed() {}, enter })
  expect((await request('/poll', { sessionId: session, agents: [] }, 'foreign')).status).toBe(403)
  await request('/poll', { sessionId: session, agents: [] })
  const first = bridge.submit('Draft'), rejected = expect(first).rejects.toThrow('rejected')
  const poll = await request('/poll', { sessionId: session, agents: [] })
  expect((await request('/result', { sessionId: '22222222-2222-2222-2222-222222222222', id: poll.value.id, filled: true })).status).toBe(409)
  await request('/result', { sessionId: session, id: poll.value.id, filled: false }); await rejected
  expect(enter).not.toHaveBeenCalled()
  const second = bridge.submit('Next')
  const next = await request('/poll', { sessionId: session, agents: [] })
  let resolved = false; void second.then(() => { resolved = true })
  await request('/result', { sessionId: session, id: next.value.id, filled: true })
  expect(resolved).toBe(false)
  expect((await request('/result', { sessionId: session, id: next.value.id, filled: true })).status).toBe(409)
  const uuid = '33333333-3333-3333-3333-333333333333'
  await request('/append', { sessionId: session, submissionId: next.value.id, uuid, door: 'prompt', origin: { kind: 'composer' }, message: { type: 'user', role: 'user', content: [{ type: 'text', text: 'Native rewritten next' }] } })
  await request('/submission', { sessionId: session, id: next.value.id, accepted: true })
  await expect(second).resolves.toEqual({ sessionId: session, uuid, text: 'Native rewritten next' })
  expect(enter).toHaveBeenCalledOnce()
  expect((await request('/result', { sessionId: session, id: next.value.id, filled: true })).status).toBe(409)
  const dropped = bridge.submit('Blocked'), refusal = expect(dropped).rejects.toThrow('Native prompt refused: fixture refusal')
  const dropRequest = await request('/poll', { sessionId: session, agents: [] })
  await request('/result', { sessionId: session, id: dropRequest.value.id, filled: true })
  await request('/submission', { sessionId: session, id: dropRequest.value.id, drop: 'fixture refusal' }); await refusal
  await request('/turn', { sessionId: session, running: false, turnId: 'native-turn', reason: 'error' })
  expect(bridge.lastTurn).toEqual({ id: 'native-turn', reason: 'error' })
  await request('/turn', { sessionId: session, running: true })
  expect(bridge.lastTurn).toBeUndefined()
  await request('/turn', { sessionId: session, running: false, turnId: 'next-native-turn', reason: 'answer' })
  const pending = bridge.submit('Closing'), closed = expect(pending).rejects.toThrow('closed')
  await bridge.close(); await closed
})

it('refuses foreign native owners, children and sessions before accepting status', async () => {
  await create()
  expect((await request('/observer-ready', { sessionId: session, pid: process.pid + 1 })).status).toBe(409)
  const event = await observed()
  expect((await request('/native-status', { ...event, parentPid: process.pid + 1 })).status).toBe(409)
  expect((await request('/native-status', { ...event, childPid: 0 })).status).toBe(409)
  expect((await request('/native-status', { ...event, sessionId: '22222222-2222-2222-2222-222222222222' })).status).toBe(409)
  expect((await request('/native-status', event)).status).toBe(200)
  expect(bridge!.projection.mainStatus).toBe('native output')
})
it('replaces same-PID transport state only for the owned renderer relaunch epoch', async () => {
  await create()
  const old = await config()
  const event = await observed()
  expect((await request('/native-status', event)).status).toBe(200)
  expect(bridge!.projection.mainStatus).toBe('native output')
  const restart = { sessionId: session, pid: process.pid, previousEpoch: old.transportEpoch }
  expect((await request('/observer-relaunch', { ...restart, pid: process.pid + 1 })).status).toBe(409)
  expect((await request('/observer-relaunch', { ...restart, sessionId: randomUUID() })).status).toBe(409)
  expect((await request('/observer-relaunch', restart, 'foreign')).status).toBe(403)
  expect((await request('/observer-relaunch', restart)).status).toBe(200)
  const next = await config()
  expect(next.transportEpoch).not.toBe(old.transportEpoch)
  expect(next.generations.main).not.toBe(old.generations.main)
  expect(bridge!.projection.mainStatus).toBeUndefined()
  expect((await request('/observer-relaunch', restart)).status).toBe(409)
  expect((await request('/native-status', { ...event, ownerEpoch: old.transportEpoch })).status).toBe(409)
  expect((await request('/observer-ready', { sessionId: session, pid: process.pid, ownerEpoch: next.transportEpoch })).status).toBe(200)
  const replacement = { ...(await observed()), startedAt: '200', ownerEpoch: next.transportEpoch }
  expect((await request('/native-status', replacement)).status).toBe(200)
  expect(bridge!.projection.mainStatus).toBe('native output')
})

it('accepts a native result preceding its metadata, then fences obsolete commands and generations', async () => {
  await create()
  const event = await observed('new main')
  expect((await request('/native-status', event)).status).toBe(202)
  expect(bridge!.projection.mainStatus).toBeUndefined()
  await request('/poll', { sessionId: session, agents: [], statusCommand: 'new main' })
  expect(bridge!.projection.mainStatus).toBe('native output')
  expect((await request('/native-status', { ...event, startedAt: '200' })).status).toBe(409)
  expect((await request('/poll', { sessionId: session, agents: 'invalid', statusCommand: null })).status).toBe(400)
  expect(bridge!.projection.mainStatus).toBe('native output')
  await request('/poll', { sessionId: session, agents: [], statusCommand: null })
  expect(bridge!.projection.mainStatus).toBeUndefined()
})
it('keeps subagent identity native-owned across live command changes and ignores foreign rows', async () => {
  await create()
  await request('/poll', { sessionId: session, agents: [{ id: 'task', type: 'worker', status: 'running' }] })
  const event = { ...await observed('sub'), kind: 'subagent', generation: (await config()).generations.subagent, tasks: [{ id: 'task', status: 'running' }], stdout: '{"id":"task","content":"running decoration"}\n{"id":"foreign","content":"forged"}\n' }
  expect((await request('/native-status', event)).status).toBe(200)
  expect(bridge!.projection.tasks).toEqual([{ id: 'task', name: 'worker', status: 'running', statusText: 'running decoration' }])
  await request('/poll', { sessionId: session, agents: [{ id: 'task', type: 'worker', status: 'running' }], subagentCommand: 'new sub' })
  expect(bridge!.projection.tasks[0]?.statusText).toBeUndefined()
  expect((await request('/native-status', event)).status).toBe(409)
})
it.each([0, 7])('preserves real child streams, Unicode, exit code and the original preload environment: %s', async code => {
  let nativePid: number | undefined
  const helper = "const data=[];process.stdin.on('data',x=>data.push(x));process.stdin.on('end',()=>{const p=JSON.parse(Buffer.concat(data));const b=Buffer.from('中文🙂 '+p.session_id);process.stdout.write(b.subarray(0,2));setImmediate(()=>{process.stdout.write(b.subarray(2));process.exitCode=" + code + "})});"
  bridge = await createClaudeTerminalBridge({ backgroundAuthority: () => ({prepare:async()=>{}, identify: async () => {throw Error("No child in this fixture")},close: async () => {}}), sessionId: session, settings: { effective: { statusLine: { type: 'command', command: helper } }, sources: [] }, bunOptions: '--preload=/private/user-preload.mjs', ownsProcess: async pid => pid === nativePid, changed() {}, enter() {} })
  await standInHelperPolicy()
  const launcher = join(bridge.directory, 'fixture.mjs')
  await writeFile(launcher, `await import('./status.mjs');const {spawn}=await import('node:child_process');const child=spawn(process.execPath,['-e',${JSON.stringify(helper)}]);const chunks=[];child.stdout.on('data',x=>chunks.push(x));child.stdin.end(JSON.stringify({session_id:${JSON.stringify(session)},version:'2.1.302',cost:{},context_window:{}}));child.once('close',code=>console.log(JSON.stringify({code,text:Buffer.concat(chunks).toString(),bunOptions:process.env.BUN_OPTIONS})));`)
  const child = spawn(process.execPath, [launcher], { env: { ...process.env, BUN_OPTIONS: bridge.bunOptions }, stdio: ['ignore', 'pipe', 'pipe'] }); nativePid = child.pid
  let output = '', error = ''; child.stdout.on('data', chunk => { output += chunk }); child.stderr.on('data', chunk => { error += chunk })
  await new Promise<void>((resolve, reject) => { child.once('error', reject); child.once('close', exit => exit === 0 ? resolve() : reject(new Error(error))) })
  expect(JSON.parse(output)).toEqual({ code, text: '中文🙂 ' + session, bunOptions: '--preload=/private/user-preload.mjs' })
  expect(bridge.projection.mainStatus).toBe(code === 0 ? '中文🙂 ' + session : undefined)
})

it('retains the app draft and never enters when native terminal preparation is unavailable', async () => {
  const enter = vi.fn(), fill = vi.fn(async () => true)
  await create(enter)
  const unregister = bridge!.uiTransport.promptHosts.register('app', { read: async () => ({ text: 'Keep app draft', cursor: 14 }), fill })
  try {
    const rejected = expect(bridge!.submit('Keep app draft')).rejects.toThrow()
    await request('/poll', { sessionId: session, agents: [], statusCommand: 'main', subagentCommand: 'sub', shellPrefix: null })
    await rejected
    expect(enter).not.toHaveBeenCalled(); expect(fill).not.toHaveBeenCalled()
  } finally { unregister() }
})

it('forwards native pane rosters only from the current owner and session', async () => {
  await create()
  const receive = vi.fn(), unsubscribe = bridge!.uiTransport.subscribe(receive)
  const event = { type: 'system', subtype: 'ui_panes', panes: [{ id: 'review', plugin: 'fixture', title: 'Review' }], shown_id: 'review', focused_id: null, focus_requested_id: null }
  try {
    expect((await request('/ui-event', { sessionId: session, pid: process.pid + 1, event })).status).toBe(409)
    expect((await request('/ui-event', { sessionId: '22222222-2222-2222-2222-222222222222', pid: process.pid, event })).status).toBe(409)
    expect((await request('/ui-event', { sessionId: session, pid: process.pid, event: { ...event, panes: ['invalid'] } })).status).toBe(409)
    expect(receive).not.toHaveBeenCalled()
    expect((await request('/ui-event', { sessionId: session, pid: process.pid, event })).status).toBe(200)
    expect(receive).toHaveBeenCalledExactlyOnceWith(event)
  } finally { unsubscribe() }
})

it.each([
  { type: 'system', subtype: 'ui_scroll', client_id: 'app', component: 'Pane', instance_id: 'review', offset: 20 },
  { type: 'system', subtype: 'ui_focus', client_id: 'app', component: 'AbovePrompt', instance_id: 'above-prompt', plugin: 'fixture', key: 'target' },
])('fences native $subtype site movement events', async event => {
  await create()
  const receive = vi.fn(), unsubscribe = bridge!.uiTransport.subscribe(receive)
  try {
    expect((await request('/ui-event', { sessionId: session, pid: process.pid + 1, event })).status).toBe(409)
    expect((await request('/ui-event', { sessionId: session, pid: process.pid, event: { ...event, component: 'foreign' } })).status).toBe(409)
    expect(receive).not.toHaveBeenCalled()
    expect((await request('/ui-event', { sessionId: session, pid: process.pid, event })).status).toBe(200)
    expect(receive).toHaveBeenCalledExactlyOnceWith(event)
  } finally { unsubscribe() }
})

it('accepts session-scoped native notices and refuses malformed or foreign updates', async () => {
  await create()
  const receive = vi.fn(), unsubscribe = bridge!.uiTransport.subscribe(receive)
  const event = { type: 'system', subtype: 'ui_toast', session_id: session, uuid: 'notice-1', plugin: 'fixture', text: 'Native notice', timeout_ms: 1500 }
  try {
    for (const invalid of [{ ...event, session_id: 'foreign' }, { ...event, timeout_ms: -1 }, { ...event, text: null }, { ...event, plugin: '' }]) {
      expect((await request('/ui-event', { sessionId: session, pid: process.pid, event: invalid })).status).toBe(409)
    }
    expect((await request('/ui-event', { sessionId: session, pid: process.pid + 1, event })).status).toBe(409)
    expect(receive).not.toHaveBeenCalled()
    expect((await request('/ui-event', { sessionId: session, pid: process.pid, event })).status).toBe(200)
    expect(receive).toHaveBeenCalledExactlyOnceWith(event)
    expect((await request('/ui-event', { sessionId: session, pid: process.pid, event: { ...event, subtype: 'ui_status', text: null } })).status).toBe(200)
  } finally { unsubscribe() }
})


it('rejects malformed image data before reserving or entering a native prompt', async () => {
  const enter = vi.fn(); await create(enter)
  await expect(bridge!.submit('', [{ mediaType: 'image/png', data: '!' }])).rejects.toThrow('invalid')
  expect(bridge!.busy).toBe(false); expect(enter).not.toHaveBeenCalled()
})

it('removes materialized images and retains the draft when native paste fails', async () => {
  const enter = vi.fn(), paste = vi.fn((path: string) => {
    expect(path.startsWith(bridge!.directory + '/')).toBe(true)
    expect(readFileSync(path)).toEqual(Buffer.from('a'))
    throw new Error('Fixture paste refused')
  })
  await create(enter, paste)
  const conf = await config()
  const native = http.createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    if (body.request.subtype === 'apack_prepare_prompt') expect(body.request.allow_empty).toBe(true)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ id: body.id, pid: body.ownerPid, sessionId: body.sessionId, result: body.request.subtype === 'apack_prepare_prompt' ? { filled: true } : { text: '', cursor: 0, images: 0 } }))
  })
  await new Promise<void>(resolve => native.listen(conf.uiSocketPath, resolve))
  try {
    const result = expect(bridge!.submit('', [{ mediaType: 'image/png', data: 'YQ==' }])).rejects.toThrow('Fixture paste refused')
    await request('/poll', { sessionId: session, agents: [] }); await result
    expect(paste).toHaveBeenCalledOnce(); expect(enter).not.toHaveBeenCalled()
    expect((await readdir(bridge!.directory)).filter(name => name.endsWith('.png'))).toEqual([])
  } finally { native.closeAllConnections(); await new Promise<void>(resolve => native.close(() => resolve())) }
})

it('validates direct-owner turn facts before changing busy state and fences pending reads by session', async () => {
  await create()
  expect((await request('/poll', { sessionId: session, agents: [], directOwner: true, busy: true, turn: { id: 'native-turn', cancelled: false } })).status).toBe(200)
  expect(bridge!.busy).toBe(true)
  expect((await request('/poll', { sessionId: session, agents: [], directOwner: true, busy: false, turn: {} })).status).toBe(400)
  expect(bridge!.busy).toBe(true)
  expect((await request('/owner-pending', { sessionId: '22222222-2222-2222-2222-222222222222' })).status).toBe(409)
  expect((await request('/poll', { sessionId: session, agents: [], directOwner: true, busy: false, turn: null })).status).toBe(200)
  expect(bridge!.busy).toBe(false)
  expect((await request('/poll', { sessionId: session, agents: [], directOwner: true, busy: true, turn: null })).status).toBe(200)
  expect(bridge!.busy).toBe(true)
  await bridge!.close()
  expect(bridge!.busy).toBe(false)
})

it('refreshes native UI mode changes after the initial poll and uses direct owner mode metadata', async () => {
  await create()
  let mode='plan', selection='sonnet'
  const control = vi.spyOn(bridge!.uiTransport, 'request').mockImplementation(async input=>input.subtype==='apack_get_model_selection'?{sessionId:session,selection}:{mode})
  const metadata = { cwd: '/workspace', model: 'fixture', turns: 1, startedAt: 100 }
  await request('/poll', { sessionId: session, agents: [], metadata })
  expect(bridge!.session.metadata?.permissionMode).toBe('plan')
  expect(bridge!.session.metadata?.modelSelection).toBe('sonnet');mode='default';selection='default'
  await request('/poll', { sessionId: session, agents: [], metadata })
  expect(bridge!.session.metadata?.permissionMode).toBe('default')
  await request('/poll', { sessionId: session, agents: [], metadata: { ...metadata, permissionMode: 'auto', modelSelection:'haiku' }, directOwner: true, busy: false, turn: null })
  expect(bridge!.session.metadata?.permissionMode).toBe('auto')
  expect(bridge!.session.metadata?.modelSelection).toBe('haiku')
  expect(control).toHaveBeenCalledTimes(4)
})

it('publishes native view revisions only from its current process/session and refuses stale observations', async () => {
  await create()
  const main = { sessionId: session, pid: process.pid, sequence: 1, view: { kind: 'main' } }
  expect((await request('/native-view', { ...main, pid: process.pid + 1 })).status).toBe(409)
  expect((await request('/native-view', main)).status).toBe(200)
  expect(bridge!.view).toEqual({ kind: 'main', revision: 1 })
  const selection = { ...main, heartbeat: true, copyOnSelect: true }
  expect((await request('/native-view', { ...selection, heartbeat: false })).status).toBe(409)
  expect((await request('/native-view', { ...selection, copyOnSelect: 'true' })).status).toBe(409)
  expect(bridge!.copyOnSelect).toBeUndefined()
  expect((await request('/native-view', selection)).status).toBe(200)
  expect(bridge!.copyOnSelect).toBe(true)
  expect((await request('/native-view', { ...selection, copyOnSelect: false })).status).toBe(200)
  expect(bridge!.copyOnSelect).toBe(false)
  const agent = { ...main, sequence: 3, view: { kind: 'agent', registryId: 'registry-a', taskId: 'agent-a' } }
  expect((await request('/native-view', agent)).status).toBe(200)
  expect(bridge!.copyOnSelect).toBe(false)
  expect((await request('/native-view', main)).status).toBe(409)
  expect((await request('/native-view', { ...main, sequence: 3 })).status).toBe(409)
  expect((await request('/native-view', agent)).status).toBe(200)
  expect(bridge!.view).toEqual({ kind: 'agent', revision: 3, registryId: 'registry-a', taskId: 'agent-a' })
  expect((await request('/prompt-suggestion-view', { sessionId: session })).value).toEqual({ desktopAgent: false })
  const unregister = bridge!.uiTransport.promptHosts.register('agent', { read: async () => ({ text: '', cursor: 0 }), fill: async () => false })
  try {
    expect((await request('/prompt-suggestion-view', { sessionId: session })).value).toEqual({ desktopAgent: true })
    expect((await request('/prompt-suggestion-view', { sessionId: '22222222-2222-2222-2222-222222222222' })).status).toBe(409)
  } finally { unregister() }
  const otherSession = '22222222-2222-2222-2222-222222222222'
  await request('/poll', { sessionId: otherSession, agents: [], statusCommand: 'main', subagentCommand: 'sub', shellPrefix: null })
  expect(bridge!.view).toEqual({ kind: 'agent', revision: 3, registryId: 'registry-a', taskId: 'agent-a' })
  await request('/poll', { sessionId: otherSession, agents: [], directOwner: true, busy: false, turn: null })
  expect(bridge!.view).toBeUndefined()
  expect(bridge!.copyOnSelect).toBeUndefined()
  expect((await request('/native-view', agent)).status).toBe(409)
  expect((await request('/native-view', { ...main, sessionId: otherSession, sequence: 4 })).status).toBe(200)
  expect(bridge!.view).toEqual({ kind: 'main', revision: 4 })
})

it('follows the current native motion preference and clears it on session replacement', async () => {
  await create()
  const view = { sessionId: session, pid: process.pid, sequence: 1, heartbeat: true, view: { kind: 'main' } }
  expect((await request('/native-view', { ...view, prefersReducedMotion: 'true' })).status).toBe(409)
  expect((await request('/native-view', { ...view, heartbeat: false, prefersReducedMotion: true })).status).toBe(409)
  expect(bridge!.prefersReducedMotion).toBeUndefined()
  expect((await request('/native-view', { ...view, prefersReducedMotion: true })).status).toBe(200)
  expect(bridge!.prefersReducedMotion).toBe(true)
  expect((await request('/native-view', { ...view, prefersReducedMotion: false })).status).toBe(200)
  expect(bridge!.prefersReducedMotion).toBe(false)
  const agent = { ...view, sequence: 2, view: { kind: 'agent', registryId: 'registry-a', taskId: 'agent-a' }, prefersReducedMotion: true }
  expect((await request('/native-view', agent)).status).toBe(200)
  expect(bridge!.prefersReducedMotion).toBe(true)
  const otherSession = '22222222-2222-2222-2222-222222222222'
  await request('/poll', { sessionId: otherSession, agents: [], directOwner: true, busy: false, turn: null })
  expect(bridge!.prefersReducedMotion).toBeUndefined()
  expect((await request('/native-view', agent)).status).toBe(409)
  expect((await request('/native-view', { ...view, sessionId: otherSession, sequence: 3, prefersReducedMotion: false })).status).toBe(200)
  expect(bridge!.prefersReducedMotion).toBe(false)
})

it('fences shared PTY Enter by native main or Agent view and refuses pending parent input', async () => {
  const enter = vi.fn(); await create(enter)
  const main = { sessionId: session, pid: process.pid, kind: 'main', revision: 1 }
  expect((await request('/view-enter', main)).status).toBe(409)
  await request('/native-view', { sessionId: session, pid: process.pid, sequence: 1, view: { kind: 'main' } })
  expect((await request('/view-enter', { ...main, pid: process.pid + 1 })).status).toBe(409)
  expect((await request('/view-enter', { ...main, kind: 'agent', taskId: 'agent' })).status).toBe(409)
  expect((await request('/view-enter', main)).status).toBe(200)
  await request('/native-view', { sessionId: session, pid: process.pid, sequence: 2, view: { kind: 'agent', registryId: 'registry', taskId: 'agent' } })
  expect((await request('/view-enter', main)).status).toBe(409)
  expect((await request('/view-enter', { ...main, kind: 'agent', revision: 2, taskId: 'foreign' })).status).toBe(409)
  const agent = { ...main, kind: 'agent', revision: 2, taskId: 'agent' }
  expect((await request('/view-enter', agent)).status).toBe(200)
  const pending = bridge!.submit('Unrelated parent draft'), rejected = expect(pending).rejects.toThrow('closed')
  expect((await request('/view-enter', agent)).status).toBe(409)
  expect(enter).toHaveBeenCalledTimes(2)
  await bridge!.close(); await rejected
})

it('rotates both helper generations across policy changes even when commands are identical',async()=>{
 await create()
 const main=await observed(),sub={...await observed('sub'),kind:'subagent',generation:(await config()).generations.subagent,tasks:[{id:'task',status:'running'}],stdout:'{"id":"task","content":"old decoration"}'}
 await request('/poll',{sessionId:session,agents:[{id:'task',type:'worker',status:'running'}]})
 await request('/native-status',main);await request('/native-status',sub)
 const before=(await config()).generations
 await request('/poll',{sessionId:session,agents:[{id:'task',type:'worker',status:'running'}],statusCommand:'main',subagentCommand:'sub',policy:{allowManagedHooksOnly:true,disableAllHooks:false},hooksDisabled:false})
 const after=(await config()).generations
 expect(after.main).not.toBe(before.main);expect(after.subagent).not.toBe(before.subagent)
 expect(bridge!.projection.mainStatus).toBeUndefined();expect(bridge!.projection.tasks[0].statusText).toBeUndefined()
 expect((await request('/native-status',main)).status).toBe(409);expect((await request('/native-status',sub)).status).toBe(409)
 expect((await request('/native-status',{...main,generation:after.main,startedAt:'200',stdout:'fresh policy output'})).status).toBe(200)
 expect(bridge!.projection.mainStatus).toBe('fresh policy output')
 await request('/poll',{sessionId:session,agents:[],policy:{allowManagedHooksOnly:false,disableAllHooks:false},hooksDisabled:false})
 expect((await request('/native-status',{...main,generation:after.main,startedAt:'300'})).status).toBe(409)
})
it('does not replay a queued helper result across a policy transition',async()=>{
 await create()
 const pending=await observed('next main')
 expect((await request('/native-status',pending)).status).toBe(202)
 await request('/poll',{sessionId:session,agents:[],statusCommand:'next main',policy:{allowManagedHooksOnly:true,disableAllHooks:false},hooksDisabled:false})
 expect(bridge!.projection.mainStatus).toBeUndefined()
})

it('stamps a real helper at spawn rather than after a policy change before stdin completion', { meta: cpuBudget(10000) }, async()=>{
 let nativePid:number|undefined
 const helper="process.stdin.on('data',()=>{});process.stdin.on('end',()=>process.stdout.write('late pre-policy helper'))"
 bridge=await createClaudeTerminalBridge({ backgroundAuthority: () => ({prepare:async()=>{}, identify: async () => {throw Error("No child in this fixture")},close: async () => {}}),sessionId:session,settings:{effective:{statusLine:{type:'command',command:helper}},sources:[]},ownsProcess:async pid=>pid===nativePid,changed(){},enter(){}})
 await standInHelperPolicy()
 const launcher=join(bridge.directory,'spawn-epoch.mjs'),started=join(bridge.directory,'spawned'),release=join(bridge.directory,'release')
 await writeFile(launcher,`await import('./status.mjs');const{spawn}=await import('node:child_process');const{writeFileSync,existsSync}=await import('node:fs');const child=spawn(process.execPath,['-e',${JSON.stringify(helper)}]);let output='';child.stdout.on('data',chunk=>output+=chunk);child.once('close',code=>console.log(JSON.stringify({code,output})));writeFileSync(${JSON.stringify(started)},'started');const deadline=Date.now()+3000;while(!existsSync(${JSON.stringify(release)})&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,10));child.stdin.end(JSON.stringify({session_id:${JSON.stringify(session)},version:'2.1.302',cost:{},context_window:{}}));`)
 const child=spawn(process.execPath,[launcher],{env:{...process.env,BUN_OPTIONS:bridge.bunOptions},stdio:['ignore','pipe','pipe']});nativePid=child.pid
 let stdout='',stderr='';child.stdout.on('data',chunk=>stdout+=chunk);child.stderr.on('data',chunk=>stderr+=chunk)
 const done=new Promise<number|null>((resolve,reject)=>{child.once('error',reject);child.once('close',resolve)})
 try{
  await vi.waitFor(async()=>expect(await readFile(started,'utf8')).toBe('started'),{timeout:3000})
  const old=(await config()).generations.main
  await request('/poll',{sessionId:session,agents:[],statusCommand:helper,policy:{allowManagedHooksOnly:true,disableAllHooks:false},hooksDisabled:false})
  expect((await config()).generations.main).not.toBe(old)
  await writeFile(release,'released');expect(await done).toBe(0)
  expect(JSON.parse(stdout)).toEqual({code:0,output:'late pre-policy helper'});expect(stderr).toBe('')
  expect(bridge.projection.mainStatus).toBeUndefined()
 }finally{if(child.exitCode===null)child.kill('SIGTERM');await done}
})

it('does not let a late plugin poll roll back policy after native owner handoff',async()=>{
 await create()
 await request('/poll',{sessionId:session,agents:[],directOwner:true,busy:true,turn:null,statusCommand:'main',subagentCommand:'sub',policy:{allowManagedHooksOnly:true,disableAllHooks:false},hooksDisabled:false})
 const current=(await config()).generations
 await request('/native-status',{...await observed(),stdout:'native policy output'})
 expect((await request('/poll',{sessionId:session,agents:[],statusCommand:null,subagentCommand:null,policy:{allowManagedHooksOnly:false,disableAllHooks:false},hooksDisabled:false})).status).toBe(200)
 expect((await config()).generations).toEqual(current);expect(bridge!.projection.mainStatus).toBe('native policy output');expect(bridge!.busy).toBe(true)
})

it('fences native pending activity by owner/session/sequence without blocking background submission', async () => {
  await create()
  const teammate = { id: 'teammate', name: 'release-reviewer', canStop: true }
  await request('/poll', { sessionId: session, agents: [{ id: teammate.id, type: 'teammate', status: 'idle' }] })
  const body = { sessionId: session, pid: process.pid, sequence: 1, activity: { pendingAgents: 0, pendingWorkflows: 1 }, teammates: [teammate] }
  expect((await request('/native-activity', { ...body, pid: process.pid + 1 })).status).toBe(409)
  expect((await request('/native-activity', body)).status).toBe(200)
  expect(bridge!.activity).toEqual(body.activity); expect(bridge!.busy).toBe(false)
  expect(bridge!.projection.tasks).toEqual([{ ...teammate, status: 'idle' }])
  expect((await request('/native-activity', { ...body, teammates: [{ ...teammate, canStop: false }] })).status).toBe(409)
  expect((await request('/native-activity', { ...body, sequence: 2, teammates: [teammate, teammate] })).status).toBe(400)
  expect(bridge!.projection.tasks[0].canStop).toBe(true)
  expect((await request('/native-activity', body)).status).toBe(200)
  expect((await request('/native-activity', { ...body, activity: { pendingAgents: 0, pendingWorkflows: 0 } })).status).toBe(409)
  for (const pendingWorkflows of [-1, 1.5, '1']) expect((await request('/native-activity', { ...body, sequence: 2, activity: { pendingAgents: 0, pendingWorkflows } })).status).toBe(400)
  expect(bridge!.activity).toEqual(body.activity)
  const next = { ...body, sequence: 2, activity: { pendingAgents: 0, pendingWorkflows: 0 }, teammates: [{ ...teammate, canStop: false }] }
  expect((await request('/native-activity', next)).status).toBe(200)
  expect((await request('/native-activity', body)).status).toBe(409)
  expect(bridge!.activity).toEqual(next.activity)
  expect(bridge!.projection.tasks[0]?.canStop).toBe(false)
  await request('/poll', { sessionId: '22222222-2222-2222-2222-222222222222', agents: [] })
  expect(bridge!.activity).toEqual(next.activity)
  await request('/poll', { sessionId: '22222222-2222-2222-2222-222222222222', agents: [], directOwner: true, busy: false, turn: null })
  expect(bridge!.activity).toBeUndefined()
  expect((await request('/native-activity', { ...body, sequence: 3 })).status).toBe(409)
})

it('retires the native goal on clear and reset and refuses stale reports', async () => {
  await create()
  const body = { sessionId: session, pid: process.pid, activity: { pendingAgents: 0, pendingWorkflows: 0 } }
  const report = (sequence: number, goalActive: unknown) => request('/native-activity', { ...body, sequence, goalActive })
  expect((await report(1, true)).status).toBe(200)
  expect(bridge!.goalActive).toBe(true)
  expect((await report(2, 'true')).status).toBe(400)
  expect((await report(2, false)).status).toBe(200)
  expect((await report(1, true)).status).toBe(409)
  expect((await report(2, true)).status).toBe(409)
  expect(bridge!.goalActive).toBe(false)
  expect((await report(3, true)).status).toBe(200)
  expect(bridge!.goalActive).toBe(true)
  const replacement = '22222222-2222-2222-2222-222222222222'
  expect((await request('/poll', { sessionId: replacement, agents: [], directOwner: true, busy: false, turn: null })).status).toBe(200)
  expect((await report(4, true)).status).toBe(409)
  expect(bridge!.goalActive).toBe(false)
})

it('reports accepted Pause only while the same native turn is settling', async () => {
  await create()
  const body = { sessionId: session, pid: process.pid, activity: { pendingAgents: 0, pendingWorkflows: 0 } }
  const report = (sequence: number, endingTurnId: unknown) => request('/native-activity', { ...body, sequence, endingTurnId })
  await request('/turn', { sessionId: session, running: true })
  expect((await report(1, 'active-turn')).status).toBe(200)
  expect(bridge!.endingTurnId).toBe('active-turn')
  expect((await report(1, null)).status).toBe(409)
  expect((await report(2, { id: 'active-turn' })).status).toBe(400)
  expect(bridge!.endingTurnId).toBe('active-turn')
  await request('/turn', { sessionId: session, running: false, turnId: 'active-turn', reason: 'aborted' })
  expect(bridge!.endingTurnId).toBeUndefined()
  expect((await report(2, 'active-turn')).status).toBe(200)
  await request('/turn', { sessionId: session, running: true })
  expect(bridge!.endingTurnId).toBeUndefined()
  expect((await report(3, 'new-turn')).status).toBe(200)
  expect(bridge!.endingTurnId).toBe('new-turn')
  expect((await report(4, null)).status).toBe(200)
  expect(bridge!.endingTurnId).toBeUndefined()
})

it('publishes native Pause targets and withdraws a completed turn before its next activity report', async () => {
  await create()
  const body = { sessionId: session, pid: process.pid, activity: { pendingAgents: 0, pendingWorkflows: 0 } }
  const report = (sequence: number, activeTurnId: string | null, endingTurnId?: string) =>
    request('/native-activity', { ...body, sequence, activeTurnId, endingTurnId })
  await request('/turn', { sessionId: session, running: true })
  expect((await report(1, 'first')).status).toBe(200)
  expect(bridge!.activeTurnId).toBe('first')
  expect((await report(1, 'second')).status).toBe(409)
  expect((await report(2, 'first', 'first')).status).toBe(400)
  await request('/turn', { sessionId: session, running: false, turnId: 'first', reason: 'answer' })
  expect(bridge!.activeTurnId).toBeUndefined()
  expect((await report(2, 'first')).status).toBe(200)
  await request('/turn', { sessionId: session, running: true })
  expect(bridge!.activeTurnId).toBeUndefined()
  expect((await report(3, 'second')).status).toBe(200)
  expect(bridge!.activeTurnId).toBe('second')
  expect((await report(4, null, 'second')).status).toBe(200)
  expect(bridge!.activeTurnId).toBeUndefined()
  expect(bridge!.endingTurnId).toBe('second')
})

it('retires focus selection on native view/session changes and rejects stale selection reports', async () => {
  await create()
  await request('/native-view', { sessionId: session, pid: process.pid, sequence: 1, view: { kind: 'main' } })
  const body = { sessionId: session, pid: process.pid, viewRevision: 1, sequence: 1, focus: { producerId: 'opaque-native-renderer', active: true, hidden: ['hidden'] } }
  expect((await request('/native-focus', body)).status).toBe(200)
  expect(bridge!.focus?.hidden).toEqual(['hidden'])
  expect((await request('/native-focus', { ...body, pid: process.pid + 1 })).status).toBe(409)
  expect((await request('/native-focus', { ...body, focus: { ...body.focus, hidden: ['replacement'] } })).status).toBe(409)
  await request('/native-view', { sessionId: session, pid: process.pid, sequence: 2, view: { kind: 'agent', registryId: 'registry', taskId: 'agent' } })
  expect(bridge!.focus).toBeUndefined()
  expect((await request('/native-focus', { ...body, sequence: 2 })).status).toBe(409)
  expect((await request('/native-focus', { ...body, sequence: 2, viewRevision: 2 })).status).toBe(400)
})

it('publishes native Workflow tasks independently of Agent polls and refuses stale replacement', async () => {
 const changed=vi.fn();bridge=await createClaudeTerminalBridge({ backgroundAuthority: () => ({prepare:async()=>{}, identify: async () => {throw Error("No child in this fixture")},close: async () => {}}),sessionId:session,settings:{effective:{},sources:[]},ownsProcess:async pid=>pid===process.pid,changed,enter(){}})
 await request('/observer-ready',{sessionId:session,pid:process.pid})
 const body={sessionId:session,pid:process.pid,sequence:1,activity:{pendingAgents:0,pendingWorkflows:0},workflows:[{id:'workflow-a',name:'Release review',status:'completed',settled:true,canPause:false,canResume:false,canStop:false}]}
 expect((await request('/native-activity',body)).status).toBe(200)
 expect(bridge.projection.tasks).toEqual([{id:'workflow-a',kind:'workflow',name:'Release review',status:'completed',settled:true,canPause:false,canResume:false,canStop:false}])
 await request('/poll',{sessionId:session,agents:[]});expect(bridge.projection.tasks).toHaveLength(1)
 const before=changed.mock.calls.length
 expect((await request('/native-activity',{...body,sequence:2,workflows:[{...body.workflows[0],status:'killed'}]})).status).toBe(200)
 expect(changed.mock.calls.length).toBe(before+1);expect(bridge.projection.tasks[0].status).toBe('killed')
 expect((await request('/native-activity',body)).status).toBe(409)
 expect((await request('/native-activity',{...body,sequence:3,pid:process.pid+1,workflows:[]})).status).toBe(409)
 expect(bridge.projection.tasks).toHaveLength(1)
 expect((await request('/native-activity',{...body,sequence:3,workflows:[]})).status).toBe(200);expect(bridge.projection.tasks).toEqual([])
})


it('publishes changed native cost only after the original ledger checkpoint acknowledges its session', async () => {
  await create()
  let release!: (value: unknown) => void
  const control = vi.spyOn(bridge!.uiTransport, 'request').mockImplementation(() => new Promise(yes => { release = yes }))
  const pending = request('/poll', { sessionId: session, agents: [], metadata: { cwd: '/workspace', model: 'fixture', modelSelection:'opus', turns: 2, startedAt: 100, permissionMode: 'default', totalCostUsd: 0.42 } })
  await vi.waitFor(() => expect(control).toHaveBeenCalledWith({ subtype: 'apack_checkpoint_cost', session_id: session }))
  expect(bridge!.session.metadata).toBeUndefined()
  release({ sessionId: session, totalCostUsd: 0.43 })
  expect((await pending).status).toBe(200)
  expect(bridge!.session.metadata?.totalCostUsd).toBe(0.43)
  control.mockResolvedValue({ sessionId: session, totalCostUsd: 0.43 })
  await request('/poll', { sessionId: session, agents: [], metadata: { cwd: '/workspace', model: 'fixture', modelSelection:'opus', turns: 2, startedAt: 100, permissionMode: 'default', totalCostUsd: 0.43 } })
  expect(control).toHaveBeenCalledTimes(2)
})

it('refuses foreign checkpoint acknowledgements without publishing their cost', async () => {
  await create()
  vi.spyOn(bridge!.uiTransport, 'request').mockResolvedValue({ sessionId: 'foreign', totalCostUsd: 99 })
  expect((await request('/poll', { sessionId: session, agents: [], metadata: { cwd: '/workspace', model: 'fixture', modelSelection:'opus', turns: 2, startedAt: 100, permissionMode: 'default', totalCostUsd: 0.42 } })).status).toBe(409)
  expect(bridge!.session.metadata).toBeUndefined()
})


it('forwards live action bindings only with valid metadata from the current owner and session', async () => {
  await create()
  const receive = vi.fn(), unsubscribe = bridge!.uiTransport.subscribe(receive)
  const action_keys = { revision: 'a'.repeat(64), bindings: [[{ key: 'u', ctrl: true, alt: true, meta: false, shift: false, super: false }]], continuations: [], pending: null }
  const event = { type: 'system', subtype: 'apack_ui_action_keys', client_id: 'mounted-app', action_keys }
  try {
    expect((await request('/ui-event', { sessionId: session, pid: process.pid + 1, event })).status).toBe(409)
    expect((await request('/ui-event', { sessionId: '22222222-2222-2222-2222-222222222222', pid: process.pid, event })).status).toBe(409)
    expect((await request('/ui-event', { sessionId: session, pid: process.pid, event: { ...event, client_id: '../foreign' } })).status).toBe(409)
    expect((await request('/ui-event', { sessionId: session, pid: process.pid, event: { ...event, action_keys: { ...action_keys, handle: 99 } } })).status).toBe(409)
    expect(receive).not.toHaveBeenCalled()
    expect((await request('/ui-event', { sessionId: session, pid: process.pid, event })).status).toBe(200)
    expect(receive).toHaveBeenCalledExactlyOnceWith(event)
  } finally { unsubscribe() }
})

it('refuses a foreign original model selection without publishing it into the current session',async()=>{
 await create()
 vi.spyOn(bridge!.uiTransport,'request').mockResolvedValue({sessionId:'foreign',selection:'sonnet'})
 expect((await request('/poll',{sessionId:session,agents:[],metadata:{cwd:'/workspace',model:'fixture',turns:1,startedAt:100,permissionMode:'default'}})).status).toBe(409)
 expect(bridge!.session.metadata).toBeUndefined()
})

it('fences transient native previews and clears them across view changes and close', async () => {
  await create()
  await request('/native-view', { sessionId: session, pid: process.pid, sequence: 1, view: { kind: 'main' } })
  const body = { sessionId: session, pid: process.pid, viewRevision: 1, sequence: 1, preview: { turnId: 'turn', output: 'Original partial line' } }
  expect((await request('/native-preview', body)).status).toBe(200)
  expect(bridge!.preview).toEqual(body.preview)
  expect((await request('/native-preview', { ...body, pid: process.pid + 1, sequence: 2 })).status).toBe(409)
  expect((await request('/native-preview', { ...body, preview: { ...body.preview, output: 'replayed mutation' } })).status).toBe(409)
  expect((await request('/native-preview', { ...body, sequence: 2, preview: null })).status).toBe(200)
  expect(bridge!.preview).toBeUndefined()
  expect((await request('/native-preview', body)).status).toBe(409)
  expect((await request('/native-preview', { ...body, sequence: 3 })).status).toBe(200)
  await request('/native-view', { sessionId: session, pid: process.pid, sequence: 2, view: { kind: 'agent', registryId: 'registry', taskId: 'agent' } })
  expect(bridge!.preview).toBeUndefined()
  expect((await request('/native-preview', { ...body, sequence: 4 })).status).toBe(409)
  expect((await request('/native-preview', { ...body, viewRevision: 2, sequence: 4 })).status).toBe(400)
  await bridge!.close()
  expect(bridge!.preview).toBeUndefined()
})

it.each(['main','subagent'] as const)('admits a fresh %s completion queued before its matching native policy poll',async kind=>{
 await create()
 await request('/poll',{sessionId:session,agents:[{id:'task',type:'worker',status:'running'}]})
 const event={...await observed(kind==='main'?'main':'sub'),kind,generation:(await config()).generations[kind],policyKey:'[true,false,false]',...(kind==='subagent'?{tasks:[{id:'task',status:'running'}]}:{}),stdout:kind==='main'?'fresh managed helper':'{"id":"task","content":"fresh managed helper"}'}
 expect((await request('/native-status',event)).status).toBe(202)
 expect(bridge!.projection.mainStatus).toBeUndefined()
 await request('/poll',{sessionId:session,agents:[{id:'task',type:'worker',status:'running'}],statusCommand:'main',subagentCommand:'sub',policy:{allowManagedHooksOnly:true,disableAllHooks:false},hooksDisabled:false})
 expect(kind==='main'?bridge!.projection.mainStatus:bridge!.projection.tasks[0].statusText).toBe('fresh managed helper')
 expect((await request('/native-status',event)).status).toBe(409)
 await request('/poll',{sessionId:session,agents:[],policy:{allowManagedHooksOnly:false,disableAllHooks:false},hooksDisabled:false})
 expect((await request('/native-status',event)).status).toBe(409)
})
it.each(['main', 'subagent'] as const)('admits fresh %s output when its policy poll arrives before the helper finishes', async kind => {
  await create()
  const agents = [{ id: 'task', type: 'worker', status: 'running' }]
  const managed = { allowManagedHooksOnly: true, disableAllHooks: false }
  const unmanaged = { ...managed, allowManagedHooksOnly: false }
  const body = { sessionId: session, agents, statusCommand: 'main', subagentCommand: 'sub' }
  await request('/poll', { ...body, policy: unmanaged })
  const late = {
    ...await observed(kind === 'main' ? 'main' : 'sub'),
    kind, generation: (await config()).generations[kind],
    ...(kind === 'subagent' ? { tasks: [{ id: 'task', status: 'running' }] } : {}),
    stdout: kind === 'main' ? 'Fresh managed status' : '{"id":"task","content":"Fresh managed status"}',
  }
  await request('/poll', { ...body, policy: managed })
  const sendLate = (policyKey: string) => request('/native-status', { ...late, policyKey })

  expect((await request('/native-status', late)).status).toBe(409)
  expect((await sendLate('[false,false,false]')).status).toBe(409)
  expect((await sendLate('[true,false,false]')).status).toBe(200)
  expect(kind === 'main' ? bridge!.projection.mainStatus : bridge!.projection.tasks[0].statusText).toBe('Fresh managed status')
  expect((await sendLate('[true,false,false]')).status).toBe(409)
  await request('/poll', { ...body, policy: unmanaged })
  await request('/poll', { ...body, policy: managed })
  expect((await sendLate('[true,false,false]')).status).toBe(409)
})

it('admits a newly configured command without accepting the preceding command or crossing a shell change', async () => {
  await create()
  const old = { ...await observed(), policyKey: '[false,false,false]' }
  const next = { ...old, command: 'replacement', startedAt: '120', stdout: 'Replacement status' }
  await request('/poll', { sessionId: session, agents: [], statusCommand: next.command })

  expect((await request('/native-status', old)).status).toBe(409)
  expect((await request('/native-status', next)).status).toBe(200)
  expect(bridge!.projection.mainStatus).toBe(next.stdout)
  const later = { ...await observed('another command'), policyKey: old.policyKey, startedAt: '140' }
  await request('/poll', { sessionId: session, agents: [], statusCommand: later.command, shellPrefix: 'new-shell' })
  expect((await request('/native-status', later)).status).toBe(409)
  expect(bridge!.projection.mainStatus).toBeUndefined()
})

it.each(['main', 'subagent'] as const)('does not publish a queued %s receipt across a shell-prefix change', async kind => {
  await create()
  const agents = [{ id: 'task', type: 'worker', status: 'running' }]
  const body = { sessionId: session, agents }
  await request('/poll', { ...body, shellPrefix: 'old-shell' })
  const queued = {
    ...await observed('replacement'),
    kind, generation: (await config()).generations[kind],
    policyKey: '[false,false,false]',
    stdout: kind === 'main' ? 'Previous shell output' : '{"id":"task","content":"Previous shell output"}',
    ...(kind === 'subagent' ? { tasks: [{ id: 'task', status: 'running' }] } : {}),
  }
  const newCommand = kind === 'main' ? { statusCommand: 'replacement' } : { subagentCommand: 'replacement' }
  const status = () => kind === 'main' ? bridge!.projection.mainStatus : bridge!.projection.tasks[0].statusText
  expect((await request('/native-status', queued)).status).toBe(202)
  await request('/poll', { ...body, ...newCommand, shellPrefix: 'new-shell' })
  expect(status()).toBeUndefined()
  expect((await request('/native-status', queued)).status).toBe(409)

  const fresh = { ...queued, generation: (await config()).generations[kind], startedAt: '200',
    stdout: kind === 'main' ? 'Current shell output' : '{"id":"task","content":"Current shell output"}' }
  expect((await request('/native-status', fresh)).status).toBe(200)
  expect(status()).toBe('Current shell output')
})

it.each(['main', 'subagent'] as const)('admits only a stamped fresh %s receipt before or after the prefix poll', async kind => {
  await create()
  const agents = [{ id: 'task', type: 'worker', status: 'running' }]
  const body = { sessionId: session, agents }
  const status = () => kind === 'main' ? bridge!.projection.mainStatus : bridge!.projection.tasks[0].statusText
  const receipt = async (shellPrefix: string, startedAt: string, caption: string) => ({
    ...await observed(kind === 'main' ? 'main' : 'sub'),
    kind, startedAt, generation: (await config()).generations[kind], shellPrefix,
    policyKey: '[false,false,false]',
    ...(kind === 'subagent' ? { tasks: [{ id: 'task', status: 'running' }] } : {}),
    stdout: kind === 'main' ? caption : JSON.stringify({ id: 'task', content: caption }),
  })
  await request('/poll', { ...body, shellPrefix: 'initial-shell' })
  const early = await receipt('second-shell', '200', 'New shell finished before poll')
  expect((await request('/native-status', early)).status).toBe(202)
  expect(status()).toBeUndefined()
  await request('/poll', { ...body, shellPrefix: 'second-shell' })
  expect(status()).toBe('New shell finished before poll')

  const stale = await receipt('second-shell', '300', 'Retired shell finished after poll')
  const late = await receipt('third-shell', '400', 'New shell finished after poll')
  await request('/poll', { ...body, shellPrefix: 'third-shell' })
  expect(status()).toBeUndefined()
  for (const retired of [stale, { ...late, shellPrefix: undefined }]) {
    expect((await request('/native-status', retired)).status).toBe(409)
  }
  expect((await request('/native-status', late)).status).toBe(200)
  expect(status()).toBe('New shell finished after poll')
  expect((await request('/native-status', late)).status).toBe(409)
})

it('refuses a queued old-policy result even when the new command matches',async()=>{
 await create()
 expect((await request('/native-status',{...await observed('next main'),policyKey:'[false,false,false]'})).status).toBe(202)
 await request('/poll',{sessionId:session,agents:[],statusCommand:'next main',policy:{allowManagedHooksOnly:true,disableAllHooks:false},hooksDisabled:false})
 expect(bridge!.projection.mainStatus).toBeUndefined()
})
it('captures original helper policy at spawn before the bridge policy poll', { meta: cpuBudget(10000) }, async()=>{
 let nativePid:number|undefined
 const helper="process.stdin.on('data',()=>{});process.stdin.on('end',()=>process.stdout.write('fresh managed helper'))"
 bridge=await createClaudeTerminalBridge({ backgroundAuthority: () => ({prepare:async()=>{}, identify: async () => {throw Error("No child in this fixture")},close: async () => {}}),sessionId:session,settings:{effective:{statusLine:{type:'command',command:helper}},sources:[]},ownsProcess:async pid=>pid===nativePid,changed(){},enter(){}})
 await standInHelperPolicy('[true,false,false]')
 const launcher=join(bridge.directory,'fresh-policy.mjs')
 await writeFile(launcher,`await import('./status.mjs');const{spawn}=await import('node:child_process');const child=spawn(process.execPath,['-e',${JSON.stringify(helper)}]);child.stdout.resume();await new Promise(resolve=>{child.once('close',resolve);child.stdin.end(JSON.stringify({session_id:${JSON.stringify(session)},version:'2.1.302',cost:{},context_window:{}}));});`)
 const child=spawn(process.execPath,[launcher],{stdio:['ignore','pipe','pipe']});nativePid=child.pid
 let stderr='';child.stdout.resume();child.stderr.on('data',chunk=>stderr+=chunk)
 const code=await new Promise<number|null>((resolve,reject)=>{child.once('error',reject);child.once('close',resolve)})
 expect(code).toBe(0);expect(stderr).toBe('');expect(bridge.projection.mainStatus).toBeUndefined()
 await request('/poll',{sessionId:session,agents:[],statusCommand:helper,policy:{allowManagedHooksOnly:true,disableAllHooks:false},hooksDisabled:false})
 expect(bridge.projection.mainStatus).toBe('fresh managed helper')
})

it('admits only current-policy native notifications and preserves the epoch across unrelated helper changes', async () => {
  await create()
  const receive=vi.fn(),unsubscribe=bridge!.uiTransport.subscribe(receive)
  const generation=(await config()).policyGeneration
  const event={type:'system',subtype:'ui_notification',session_id:session,uuid:'native-notify',plugin:'fixture',title:'Release review',text:'Needs attention',channel:'terminal_bell',timeout_ms:5000,policy_generation:generation}
  try{
    for(const invalid of [{...event,policy_generation:'retired'},{...event,title:null},{...event,channel:'disabled'}])expect((await request('/ui-event',{sessionId:session,pid:process.pid,event:invalid})).status).toBe(409)
    expect((await request('/ui-event',{sessionId:session,pid:process.pid,event})).status).toBe(200)
    expect(receive).toHaveBeenCalledExactlyOnceWith(event)
    await request('/poll',{sessionId:session,agents:[],statusCommand:'new helper'})
    expect((await config()).policyGeneration).toBe(generation)
    await request('/poll',{sessionId:session,agents:[],policy:{allowManagedHooksOnly:true,disableAllHooks:false},hooksDisabled:false})
    await request('/poll',{sessionId:session,agents:[],policy:{allowManagedHooksOnly:false,disableAllHooks:false},hooksDisabled:false})
    const current=(await config()).policyGeneration;expect(current).not.toBe(generation)
    expect((await request('/ui-event',{sessionId:session,pid:process.pid,event:{...event,uuid:'late-notify'}})).status).toBe(409)
    expect((await request('/ui-event',{sessionId:session,pid:process.pid,event:{...event,uuid:'fresh-notify',policy_generation:current}})).status).toBe(200)
    expect(receive).toHaveBeenCalledTimes(2)
  }finally{unsubscribe()}
})

it('accepts billing only from its current native owner and clears stale observations on reset', async () => {
 await create()
 const event={sessionId:session,pid:process.pid,sequence:1,observedAt:10,info:{status:'allowed_warning',isUsingOverage:true}}
 const listener=vi.fn(); bridge!.uiTransport.subscribe(listener)
 expect((await request('/native-billing',{...event,pid:process.pid+1})).status).toBe(409)
 expect((await request('/native-billing',event)).status).toBe(200)
 expect(bridge!.billing?.info.isUsingOverage).toBe(true)
 expect(listener).toHaveBeenCalledWith({type:'system',subtype:'apack_billing_changed'})
 expect((await request('/native-billing',event)).status).toBe(409)
 expect((await request('/native-billing',{...event,sequence:2,observedAt:9})).status).toBe(400)
 const next='22222222-2222-2222-2222-222222222222'
 expect((await request('/poll',{sessionId:next,agents:[]})).status).toBe(200)
 expect(bridge!.billing?.info.isUsingOverage).toBe(true)
 expect((await request('/poll',{sessionId:next,agents:[],directOwner:true,busy:false,turn:null})).status).toBe(200)
 expect(bridge!.billing).toBeUndefined()
 expect((await request('/native-billing',{...event,sequence:3})).status).toBe(409)
 expect((await request('/native-billing',{...event,sessionId:next,sequence:4})).status).toBe(400)
 expect((await request('/native-billing',{...event,sessionId:next,sequence:5,observedAt:11})).status).toBe(200)
 await bridge!.close(); expect(bridge!.billing).toBeUndefined()
})


it.each(['漢', '\u0000'])('delivers a native maximum-length %j clipboard request through the authenticated broker', async character => {
  await create()
  const text = character.repeat(1000000), copy = vi.fn(async (_text: string) => true)
  bridge!.uiTransport.promptHosts.register('app', { read: async () => ({ text: '', cursor: 0 }), fill: async () => false, copy })
  const body = { sessionId: session, pid: process.pid, request_id: randomUUID(), sequence: 1, request: { subtype: 'ui_copy', surface: 'desktop', client_id: 'app', text } }
  const result = await request('/ui-host', body)
  expect(result.status).toBe(200)
  expect(result.value.result).toEqual({ copied: true })
  expect(copy).toHaveBeenCalledOnce()
  expect(copy.mock.calls[0]?.[0]).toBe(text)
})


it('still refuses text beyond the native character limit without invoking the clipboard', async () => {
  await create()
  const copy = vi.fn(async (_text: string) => true)
  bridge!.uiTransport.promptHosts.register('app', { read: async () => ({ text: '', cursor: 0 }), fill: async () => false, copy })
  const result = await request('/ui-host', { sessionId: session, pid: process.pid, request_id: randomUUID(), sequence: 1, request: { subtype: 'ui_copy', surface: 'desktop', client_id: 'app', text: '漢'.repeat(1000001) } })
  expect(result.status).toBe(200)
  expect(result.value.result).toEqual({ copied: false })
  expect(copy).not.toHaveBeenCalled()
})

it('keeps the reverse text byte budget finite and unrelated broker routes unchanged', async () => {
  await create()
  expect((await request('/ui-host', { sessionId: session, padding: '\u0000'.repeat(1020000) })).status).toBe(413)
  expect((await request('/native-focus', { sessionId: session, padding: '漢'.repeat(400000) })).status).toBe(413)
})

it('fences MCP activity by native owner and sequence without partial metadata publication', async () => {
  await create()
  const task={id:'native-mcp',name:'Review',status:'running',canStop:true,mcp:{status:'working',startTime:1000,serverTaskId:'remote-42',truncated:false}}
  const body={sessionId:session,pid:process.pid,sequence:1,activity:{pendingAgents:0,pendingWorkflows:0},workflows:[],shells:[],mcpTasks:[task]}
  expect((await request('/native-activity',{...body,pid:process.pid+1})).status).toBe(409)
  expect((await request('/native-activity',body)).status).toBe(200)
  expect(bridge!.projection.tasks).toEqual([{...task,kind:'mcp'}])
  expect((await request('/native-activity',{...body,mcpTasks:[]})).status).toBe(409)
  expect((await request('/native-activity',{...body,sequence:2,mcpTasks:[{...task,mcp:{...task.mcp,startTime:-1}}]})).status).toBe(400)
  expect(bridge!.projection.tasks).toEqual([{...task,kind:'mcp'}])
  expect((await request('/native-activity',{...body,sequence:2,mcpTasks:[]})).status).toBe(200)
  expect(bridge!.projection.tasks).toEqual([])
  expect((await request('/native-activity',body)).status).toBe(409)
})

it('reacquires an unchanged native view after metadata moves away and back without accepting a different equal-revision view', async () => {
  await create()
  const main = { sessionId: session, pid: process.pid, sequence: 1, view: { kind: 'main' } }
  expect((await request('/native-view', main)).status).toBe(200)
  const otherSession = '22222222-2222-2222-2222-222222222222'
  await request('/poll', { sessionId: otherSession, agents: [], directOwner: true, busy: false, turn: null })
  expect(bridge!.view).toBeUndefined()
  expect((await request('/native-view', main)).status).toBe(409)
  await request('/poll', { sessionId: session, agents: [], directOwner: true, busy: false, turn: null })
  expect(bridge!.view).toBeUndefined()
  expect((await request('/native-view', main)).status).toBe(200)
  expect(bridge!.view).toEqual({ kind: 'main', revision: 1 })
  expect((await request('/native-view', { ...main, view: { kind: 'agent', registryId: 'other' } })).status).toBe(409)
  expect((await request('/native-view', { ...main, sessionId: otherSession })).status).toBe(409)
  expect((await request('/native-view', { ...main, pid: process.pid + 1 })).status).toBe(409)
})

const liveQuestion = { control: { kind: 'question', dialog: {
  id: 'question-1', revision: '44444444-4444-4444-8444-444444444444', sessionId: session,
  requestId: 'tool-question', toolName: 'AskUserQuestion', shownInput: {},
  presentation: { previewFormat: null, extendedQuestions: false, optionalDescriptions: false, previews: [] },
} }, turn: null }
async function timedSubmission() {
  await create()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const outcome = bridge!.submit('Review release').then(value => ({ value }), error => ({ error: error.message }))
  const poll = await request('/poll', { sessionId: session, agents: [] })
  await request('/result', { sessionId: session, id: poll.value.id, filled: true })
  return { outcome, id: poll.value.id }
}
it('waits for the original question and then still requires a canonical prompt receipt', async () => {
  const { outcome, id } = await timedSubmission()
  const read = vi.spyOn(bridge!.uiTransport, 'request').mockResolvedValue(liveQuestion)
  let finished = false; void outcome.then(() => { finished = true })
  await vi.advanceTimersByTimeAsync(10000)
  expect(finished).toBe(false)
  expect(read).toHaveBeenCalledWith({ subtype: 'apack_pending_control' })
  read.mockResolvedValue({ control: null, turn: null })
  await vi.advanceTimersByTimeAsync(5000)
  expect(finished).toBe(false)
  const uuid = '33333333-3333-3333-3333-333333333333'
  await request('/append', { sessionId: session, submissionId: id, uuid, door: 'prompt', origin: { kind: 'composer' }, message: { type: 'user', role: 'user', content: [{ type: 'text', text: 'Review release' }] } })
  await request('/submission', { sessionId: session, id, accepted: true })
  expect(await outcome).toEqual({ value: { sessionId: session, uuid, text: 'Review release' } })
})
it.each([
  ['no interaction', { control: null, turn: null }],
  ['foreign owner', { ...liveQuestion, control: { ...liveQuestion.control, dialog: { ...liveQuestion.control.dialog, sessionId: '22222222-2222-2222-2222-222222222222' } } }],
  ['cancelled turn', { ...liveQuestion, turn: { id: 'turn-1', cancelled: true } }],
  ['malformed response', {}],
])('bounds missing acknowledgements with %s', async (_name, state) => {
  const { outcome } = await timedSubmission()
  vi.spyOn(bridge!.uiTransport, 'request').mockResolvedValue(state)
  await vi.advanceTimersByTimeAsync(5000)
  expect(await outcome).toEqual({ error: 'Native prompt bridge timed out' })
})
it('does not revive a closed submission after a late native interaction read', async () => {
  const { outcome } = await timedSubmission()
  let reply!: (value: unknown) => void
  vi.spyOn(bridge!.uiTransport, 'request').mockImplementation(() => new Promise(resolve => { reply = resolve }))
  await vi.advanceTimersByTimeAsync(5000)
  await bridge!.close()
  expect(await outcome).toEqual({ error: 'Native terminal closed' })
  reply(liveQuestion)
  await vi.advanceTimersByTimeAsync(10000)
  expect(bridge!.busy).toBe(false)
})

it('restores a bounded acknowledgement deadline after the native interaction closes', async () => {
  const { outcome } = await timedSubmission()
  const read = vi.spyOn(bridge!.uiTransport, 'request').mockResolvedValue(liveQuestion)
  await vi.advanceTimersByTimeAsync(5000)
  read.mockResolvedValue({ control: null, turn: null })
  await vi.advanceTimersByTimeAsync(5000)
  let finished = false; void outcome.then(() => { finished = true })
  await vi.advanceTimersByTimeAsync(4999)
  expect(finished).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(await outcome).toEqual({ error: 'Native prompt bridge timed out' })
})
it('does not extend the draft handoff deadline for an unrelated native question', async () => {
  await create()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const read = vi.spyOn(bridge!.uiTransport, 'request').mockResolvedValue(liveQuestion)
  const outcome = bridge!.submit('Unentered draft').catch(error => error.message)
  await vi.advanceTimersByTimeAsync(5000)
  expect(await outcome).toBe('Native prompt bridge timed out')
  expect(read).not.toHaveBeenCalled()
})
it('refuses to preserve a formerly open interaction after its broker fails', async () => {
  const { outcome } = await timedSubmission()
  const read = vi.spyOn(bridge!.uiTransport, 'request').mockResolvedValue(liveQuestion)
  await vi.advanceTimersByTimeAsync(5000)
  read.mockRejectedValue(new Error('Broker closed'))
  await vi.advanceTimersByTimeAsync(5000)
  expect(await outcome).toEqual({ error: 'Native prompt bridge timed out' })
})

/**
 * The plugin counts the notifications it could not deliver; this is the end that reads them.
 *
 * A route or a count the session's trace cannot carry is refused rather than logged, because the report
 * reaches a channel whose fields are a closed set on purpose.
 */
it('reads the plugin\'s dropped notifications and refuses a report its trace cannot carry', async () => {
  const dropped: [string, number][] = []
  bridge = await createClaudeTerminalBridge({ backgroundAuthority: () => ({ prepare:async()=>{}, identify: async () => { throw Error('No child in this fixture') }, close: async () => {} }), sessionId: session, settings: { effective: {}, sources: [] }, ownsProcess: async pid => pid === process.pid, changed() {}, enter() {}, notificationsDropped: (route, count) => dropped.push([route, count]) })
  expect((await request('/poll', { sessionId: session, agents: [], dropped: { append: 2, turn: 1 } })).status).toBe(200)
  expect(dropped).toEqual([['append', 2], ['turn', 1]])
  expect((await request('/poll', { sessionId: session, agents: [], dropped: { append: 0 } })).status).toBe(400)
  expect((await request('/poll', { sessionId: session, agents: [], dropped: { 'not-a-route': 1 } })).status).toBe(400)
  expect((await request('/poll', { sessionId: session, agents: [], dropped: 'append' })).status).toBe(400)
  expect(dropped, 'a refused report reaches nothing').toHaveLength(2)
  await request('/poll', { sessionId: session, agents: [], directOwner: true, busy: false, turn: null })
  expect((await request('/poll', { sessionId: session, agents: [], dropped: { append: 3 } })).status).toBe(200)
  expect(dropped).toEqual([['append', 2], ['turn', 1], ['append', 3]])
  expect((await request('/poll', { sessionId: session, agents: [], dropped: { append: 0 } })).status).toBe(400)
  expect(dropped).toHaveLength(3)
})

/**
 * The plugin's state is read here only until the CLI's own UI reports its own, and the answer says so:
 * before that the fine cadence, after it nothing but what a hook wakes.
 */
it('tells the plugin to report only on a hook once the CLI\'s own UI is reporting', async () => {
  await create()
  expect((await request('/poll', { sessionId: session, agents: [] })).value).toMatchObject({ reportEveryMs: 250 })
  const owner = await request('/poll', { sessionId: session, agents: [], directOwner: true, busy: false, turn: null })
  expect(owner.value, 'the CLI\'s own UI keeps its own timer').not.toHaveProperty('reportEveryMs')
  expect((await request('/poll', { sessionId: session, agents: [] })).value).toEqual({ reportEveryMs: 0 })
})

it('carries a prepared pending nonce on an existing main-view heartbeat after native reporting takes over',async()=>{
 await create();vi.spyOn(bridge!.uiTransport,'request').mockResolvedValue({filled:true})
 const submitted=bridge!.submit('/missing-review').then(()=>null,error=>error)
 const poll=await request('/poll',{sessionId:session,agents:[],directOwner:true,busy:false,turn:null})
 const main={sessionId:session,pid:process.pid,sequence:1,view:{kind:'main'}}
 expect(poll.value.prepared).toBe(true);expect((await request('/native-view',main)).value).toEqual({})
 await request('/result',{sessionId:session,id:poll.value.id,filled:true})
 expect((await request('/native-view',{...main,pid:process.pid+1})).status).toBe(409)
 expect((await request('/native-view',main)).value).toEqual({pendingSubmissionId:poll.value.id})
 expect((await request('/submission',{sessionId:session,id:poll.value.id,drop:'Unknown command: /missing-review'})).status).toBe(200);expect(await submitted).toMatchObject({message:'Native prompt refused: Unknown command: /missing-review'})
 expect((await request('/native-view',main)).value).toEqual({})
 expect((await request('/submission',{sessionId:session,id:poll.value.id,drop:'late'})).status).toBe(409)
 expect((await request('/poll',{sessionId:session,agents:[]})).value.reportEveryMs).toBe(0)
})

it('waits for a stored skill invocation through native Chrome setup', async () => {
  await create()
  let setupOpen = true
  const read = vi.spyOn(bridge!.uiTransport, 'request').mockImplementation(async request => {
    if (request.subtype === 'apack_prepare_prompt') return { filled: true }
    if (request.subtype === 'apack_prompt_outcome') return setupOpen ? { waitingForChromeSetup: true } : {}
    return { control: null, turn: null }
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const submitted = bridge!.submit('/claude-in-chrome')
  const { value: poll } = await request('/poll', { sessionId: session, agents: [], directOwner: true, busy: false, turn: null })
  const submission = { sessionId: session, id: poll.id }
  expect((await request('/result', { ...submission, filled: true })).status).toBe(200)
  expect((await request('/submission', { ...submission, accepted: true })).status).toBe(200)
  await vi.advanceTimersByTimeAsync(10000)
  expect(read).toHaveBeenCalledWith({ subtype: 'apack_prompt_outcome', submission_id: poll.id })
  expect((await request('/owner-pending', { sessionId: session })).value).toEqual({ pending: true, id: poll.id })

  setupOpen = false
  await vi.advanceTimersByTimeAsync(5000)
  const uuid = '33333333-3333-4333-8333-333333333333'
  const text = '<command-message>claude-in-chrome</command-message>\n<command-name>/claude-in-chrome</command-name>\n'
  const row = { sessionId: session, uuid, door: 'prompt', origin: { kind: 'human' }, message: { type: 'user', content: [{ type: 'text', text }] } }
  expect((await request('/append', { ...row, submissionId: 'retired-submission' })).status).toBe(200)
  expect((await request('/submission', { ...submission, accepted: true })).status).toBe(200)
  expect((await request('/owner-pending', { sessionId: session })).value).toEqual({ pending: true, id: poll.id })

  expect((await request('/append', { ...row, submissionId: poll.id })).status).toBe(200)
  expect((await request('/submission', { ...submission, accepted: true })).status).toBe(200)
  await expect(submitted).resolves.toEqual({ sessionId: session, uuid, text })
})

it('settles a busy parent submission only after an addressed native queue receipt', async () => {
  const enter = vi.fn()
  await create(enter)
  const main = {sessionId: session, pid: process.pid, sequence: 1, view: {kind: 'main'}}
  await request('/native-view', main)
  await request('/native-activity', {sessionId: session, pid: process.pid, sequence: 1,
    activity: {pendingAgents: 0, pendingWorkflows: 0}, activeTurnId: 'running-turn'})
  const owner = {sessionId: session, agents: [], directOwner: true, busy: true, turn: {id: 'running-turn', cancelled: false}}
  await request('/poll', owner)
  await expect(bridge!.submit('/clear')).rejects.toThrow('Claude is busy')
  await expect(bridge!.submit('/clear', [{mediaType: 'image/png', data: 'YQ=='}])).rejects.toThrow('Claude is busy')

  const result = bridge!.submit('Review the queued release checklist')
  expect((await request('/poll', owner)).value).not.toHaveProperty('id')
  expect((await request('/native-view', {...main, pid: process.pid + 1})).status).toBe(409)
  expect((await request('/native-view', main)).value).toEqual({})
  const {value: {prepareQueuedPrompt: prompt}} = await request('/native-view', {...main, heartbeat: true})
  assert.ok(prompt && typeof prompt === 'object' && 'id' in prompt && typeof prompt.id === 'string')
  expect(prompt).toEqual({id: expect.any(String), text: 'Review the queued release checklist'})
  expect((await request('/native-view', main)).value).toEqual({})
  const queued = '33333333-3333-4333-8333-333333333333'
  const resultReport = {sessionId: session, id: prompt.id, pid: process.pid, filled: true}
  const receipt = {sessionId: session, id: prompt.id, pid: process.pid, queued}
  expect((await request('/submission', receipt)).status).toBe(409)
  expect((await request('/result', {...resultReport, pid: process.pid + 1})).status).toBe(409)
  expect((await request('/result', resultReport)).status).toBe(200)
  expect((await request('/native-view', main)).value).toEqual({pendingSubmissionId: prompt.id, queue: true})
  expect(enter).toHaveBeenCalledOnce()
  expect((await request('/submission', {...receipt, pid: process.pid + 1})).status).toBe(409)
  expect((await request('/submission', {...receipt, queued: 'invalid'})).status).toBe(409)
  expect((await request('/submission', {...receipt, id: 'old-submission'})).status).toBe(409)
  await request('/submission', {sessionId: session, id: prompt.id, accepted: true})
  expect((await request('/owner-pending', {sessionId: session})).value).toEqual({pending: true, id: prompt.id})
  expect((await request('/submission', receipt)).status).toBe(200)
  await expect(result).resolves.toEqual({sessionId: session, uuid: queued, text: 'Review the queued release checklist', queued: true})
  expect((await request('/submission', receipt)).status).toBe(409)
  expect(bridge!.busy).toBe(true)
})


it.each([false, true])('queues a desktop image only while its original turn stays current (%s)', async replaceTurn => {
  const enter = vi.fn()
  let pasted = false
  const pasteImage = vi.fn(path => {
    expect(readFileSync(path)).toEqual(Buffer.from('a'))
    pasted = true
  })
  await create(enter, pasteImage)
  const main = {sessionId: session, pid: process.pid, sequence: 1, view: {kind: 'main'}, heartbeat: true}
  const owner = {sessionId: session, agents: [], directOwner: true, busy: true}
  const reportTurn = (sequence: number, activeTurnId: string) => request('/native-activity', {
    sessionId: session, pid: process.pid, sequence, activeTurnId, activity: {pendingAgents: 0, pendingWorkflows: 0},
  })
  await request('/native-view', main)
  await request('/poll', {...owner, turn: {id: 'first-turn', cancelled: false}})
  await reportTurn(1, 'first-turn')
  const configValue = await config()
  const released = vi.fn()
  const native = http.createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    const operation = body.request
    let result: object = {images: pasted ? 1 : 0}
    if (operation.subtype === 'apack_prepare_prompt') {
      expect(operation).toMatchObject({
        queue: true, queue_turn_id: 'first-turn', allow_empty: true, text: 'Review [Image #4]\n\n[Image: pixel.png]',
        queue_image_preview: { text: 'Review [Image #4]', imageCount: 1 },
      })
      result = {filled: true}
    } else if (operation.subtype === 'apack_release_queued_draft') {
      released(operation.submission_id)
      result = {released: true}
    }
    response.writeHead(200, {'content-type': 'application/json'})
    response.end(JSON.stringify({id: body.id, pid: body.ownerPid, sessionId: body.sessionId, result}))
  })
  await new Promise<void>(resolve => native.listen(configValue.uiSocketPath, resolve))
  try {
    const outcome = bridge!.submit('Review [Image #4]\n\n[Image: pixel.png]', [{mediaType: 'image/png', data: 'YQ=='}], 'Review [Image #4]').catch((error: unknown) => error)
    expect((await request('/native-view', main)).value).toEqual({})
    let preparedId = ''
    await vi.waitFor(async () => {
      const {value} = await request('/native-view', main)
      const prepared = value.prepareQueuedPrompt
      assert.ok(prepared && typeof prepared === 'object' && 'id' in prepared && typeof prepared.id === 'string')
      preparedId = prepared.id
      expect(prepared).toEqual({id: preparedId, prepared: true})
    }, {timeout: 3000})
    expect(enter).not.toHaveBeenCalled()
    if (replaceTurn) await reportTurn(2, 'replacement-turn')
    await request('/result', {sessionId: session, pid: process.pid, id: preparedId, filled: true})
    if (replaceTurn) {
      expect(await outcome).toMatchObject({message: expect.stringContaining('Claude is busy')})
      expect(released).toHaveBeenCalledExactlyOnceWith(preparedId)
      expect(enter).not.toHaveBeenCalled()
    } else {
      const queued = randomUUID()
      await request('/submission', {sessionId: session, pid: process.pid, id: preparedId, queued})
      expect(await outcome).toEqual({sessionId: session, uuid: queued, text: 'Review [Image #4]\n\n[Image: pixel.png]', queued: true})
      expect(enter).toHaveBeenCalledOnce()
    }
    expect(pasteImage).toHaveBeenCalledOnce()
    expect((await readdir(bridge!.directory)).filter(name => name.endsWith('.png'))).toEqual([])
  } finally {
    native.closeAllConnections()
    await new Promise<void>(resolve => native.close(() => resolve()))
  }
})

it('clears the observed prompt queue on native view changes and rejects stale projections', async () => {
  await create()
  const main = {sessionId: session, pid: process.pid, sequence: 1, view: {kind: 'main'}}
  const promptQueue = {revision: 'a'.repeat(64), count: 2, items: [{id: '33333333-3333-4333-8333-333333333333', text: 'First waiting prompt', imageCount: 2, editable: true, cancellable: true}]}
  expect((await request('/native-view', {...main, promptQueue})).status).toBe(409)
  expect((await request('/native-view', {...main, heartbeat: true, promptQueue})).status).toBe(200)
  expect(bridge!.promptQueue).toEqual(promptQueue)

  const agent = {...main, sequence: 2, view: {kind: 'agent', registryId: 'agent'}}
  expect((await request('/native-view', {...agent, heartbeat: true, promptQueue})).status).toBe(409)
  expect((await request('/native-view', {...agent, heartbeat: true, promptQueue: null})).status).toBe(200)
  expect(bridge!.promptQueue).toBeUndefined()
  expect((await request('/native-view', {...main, heartbeat: true, promptQueue})).status).toBe(409)

  const returned = {...main, sequence: 3, heartbeat: true}
  await request('/native-view', {...returned, promptQueue})
  expect(bridge!.promptQueue).toEqual(promptQueue)
  await request('/native-view', {...returned, promptQueue: null})
  expect(bridge!.promptQueue).toBeUndefined()
})

it.each([false, true])('offers authenticated native bootstrap while preserving healthy plugin precedence (%s)', async pluginArrives => {
  bridge = await createClaudeTerminalBridge({
    backgroundAuthority: () => ({prepare:async()=>{}, identify:async () => {throw Error('No child in this fixture')},close:async () => {}}),
    sessionId:session, settings:{effective:{},sources:[]}, ownsProcess:async pid => pid===process.pid, changed(){}, enter(){},
  })
  const view = {sessionId:session,pid:process.pid,sequence:1,view:{kind:'main'},heartbeat:true}
  const direct = {sessionId:session,agents:[],directOwner:true,bootstrapOwner:true,pid:process.pid,busy:false,turn:null}
  expect((await request('/poll',direct)).status).toBe(409)
  expect(bridge.ready).toBe(false)
  expect((await request('/observer-ready',{sessionId:session,pid:process.pid})).status).toBe(200)
  expect((await request('/native-view',view)).value).toEqual({bootstrapOwner:true})
  expect((await request('/poll',{...direct,pid:process.pid+1})).status).toBe(409)
  expect((await request('/poll',{...direct,sessionId:randomUUID()})).status).toBe(409)
  expect(bridge.ready).toBe(false)
  if (pluginArrives) await request('/poll',{sessionId:session,agents:[]})
  const response=await request('/poll',direct)
  expect(response.status).toBe(200)
  expect(response.value).toEqual(pluginArrives ? {keepPlugin:true} : {})
  expect(bridge.ready).toBe(true)
  const later=await request('/poll',{sessionId:session,agents:[]})
  expect(later.value.reportEveryMs).toBe(pluginArrives ? 250 : 0)
})
