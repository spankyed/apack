import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parentPrompt, reuseParentPrompt, startForwardedSandboxModel } from './forwarded-sandbox-model.mjs'

const [checkout, research, executable, root, mode] = process.argv.slice(2)
assert(mode === undefined || mode === 'forwarded' || mode === 'forwarded-denials' || mode === 'forwarded-remember' || mode === 'forwarded-mailbox-retry')
const forwarded = mode !== undefined
const rememberReuse = mode === 'forwarded-remember'
const mailboxRetry = mode === 'forwarded-mailbox-retry'
assert(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted')
assert(process.platform === 'darwin' && process.arch === 'arm64')
if (forwarded) execFileSync('tmux', ['-V'], { timeout: 5000 })
const protocol = file => pathToFileURL(join(research, 'src/protocol', file))
const { startSyntheticModel } = await import(protocol('synthetic-model.mjs'))
const { assertIsolatedCheckout } = await import(pathToFileURL(join(research, 'src/integration/checkout-isolation.mjs')))
await assertIsolatedCheckout(checkout)

const fixturePaths = ['runtime/index.cjs', 'runtime/fe.js', 'runtime/fe.css']
const packHashes = async () => Object.fromEntries(await Promise.all(fixturePaths.map(async path => [
  path, createHash('sha256').update(await readFile(join(checkout, 'packages/default-setup/dist', path))).digest('hex'),
])))
const compiledPackHashes = await packHashes()

const decisions = mode === 'forwarded-denials' ? ['deny', 'escape'] : [rememberReuse ? 'remember' : forwarded ? 'allow' : undefined]
const viewports = decisions.flatMap(decision => [1100, 680].map(width => ({ decision, width })))
for (const { decision, width } of viewports) {
  const workspace = join(root, 'workspaces', ...(mode === 'forwarded-denials' ? [decision] : []), String(width))
  const config = join(workspace, '.claude')
  const temp = join(workspace, 'tmp')
  // tmux paths have a platform-length limit. This socket directory is unique to this disposable runner.
  const tmuxRoot = forwarded ? await mkdtemp('/tmp/apack-claude-tmux-') : undefined
  await mkdir(config, { recursive: true })
  await mkdir(temp)
  if (rememberReuse) await mkdir(join(workspace, 'reuse'))
  await writeFile(join(config, '.claude.json'), JSON.stringify({
    hasCompletedOnboarding: true,
    projects: { [workspace]: { hasTrustDialogAccepted: true } },
  }))
  await writeFile(join(config, 'settings.json'), JSON.stringify({
    theme: 'dark',
    ...(forwarded ? { teammateMode: 'tmux' } : {}),
    model: 'opus',
    apiKeyHelper: '/usr/bin/printf apack-synthetic-test-key',
    statusLine: { type: 'command', command: '/usr/bin/printf "Session ready"', refreshInterval: 1 },
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      network: { allowedDomains: [] },
    },
  }))

  const requests = []
  const peerProof = join(workspace, 'native-sandbox-peer-proof.json')
  if (forwarded) await writeFile(peerProof, '[]')
  const peer = createServer(async (request, response) => {
    try {
      requests.push({ path: request.url, address: request.socket.remoteAddress })
      await writeFile(peerProof, JSON.stringify(requests))
      response.end('APACK_NATIVE_SANDBOX_PEER_RECEIPT')
    } catch {
      response.writeHead(500).end()
    }
  })
  await new Promise((resolve, reject) => peer.once('error', reject).listen(0, '127.0.0.1', resolve))
  const port = peer.address().port
  let seed, native
  try {
    seed = await startSyntheticModel(workspace, 'TextOnly', { captureMessages: true, maxRequests: 8 })
    native = forwarded ? await startForwardedSandboxModel(port, { rememberReuse }) : await startSyntheticModel(workspace, 'Bash', {
      captureMessages: true,
      forceBash: true,
      bashPerInput: true,
      maxRequests: 18,
      bashCommand: "/usr/bin/curl --silent --show-error --fail --max-time 25 --noproxy '' http://127.0.0.1:" + port + '/apack-native-sandbox-peer',
    })
    const launcher = join(workspace, 'claude-launcher.cjs')
    const journal = join(workspace, 'native-children.jsonl')
    const exits = join(workspace, 'native-exits.jsonl')
    const nativeDebug = join(workspace, 'native-debug.log')
    await writeFile(launcher, `#!${process.execPath}
const { appendFileSync, existsSync } = require('node:fs')
const { spawn } = require('node:child_process')
const args = process.argv.slice(2)
const env = {
  ...process.env,
  HOME: ${JSON.stringify(workspace)},
  CLAUDE_CONFIG_DIR: ${JSON.stringify(config)},
  CLAUDE_CODE_TMPDIR: ${JSON.stringify(temp)},
  ANTHROPIC_BASE_URL: args.includes('--print') ? ${JSON.stringify(seed.url)} : ${JSON.stringify(native.url)},
  DISABLE_AUTOUPDATER: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
}
for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']) delete env[name]
if (${forwarded}) {
  for (const name of ['TMUX', 'TMUX_PANE', 'TERM_PROGRAM', 'ITERM_SESSION_ID']) delete env[name]
  env.TMUX_TMPDIR = ${JSON.stringify(tmuxRoot)}
  env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = '1'
  env.ENABLE_TOOL_SEARCH = 'false'
  if (!args.includes('--print')) {
    const fresh = ${rememberReuse} && existsSync(${JSON.stringify(join(workspace, 'reuse', 'start'))})
    args.push('--debug-file', fresh ? ${JSON.stringify(join(workspace, 'reuse', 'native-debug.log'))} : ${JSON.stringify(nativeDebug)})
  }
}
const child = spawn(${JSON.stringify(executable)}, args, { env, stdio: 'inherit' })
child.on('spawn', () => appendFileSync(${JSON.stringify(journal)}, JSON.stringify({ pid: child.pid, args }) + '\\n'))
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal))
child.on('close', (code, signal) => {
  appendFileSync(${JSON.stringify(exits)}, JSON.stringify({ pid: child.pid, code, signal }) + '\\n')
  process.exitCode = code ?? 1
})
`, { mode: 0o700 })
    execFileSync(process.execPath, ['--check', launcher])
    const replay = spawn(process.execPath, [
      join(checkout, 'scripts/with-source.mjs'), process.execPath,
      join(checkout, 'node_modules/@playwright/test/cli.js'), 'test',
      'tests/e2e/ui/claude-native-sandbox-network.spec.ts', '--reporter=line',
      '--output', join(workspace, 'electron-results'),
    ], {
      cwd: checkout, stdio: 'inherit',
      env: {
        ...process.env, HOME: workspace, E2E_KEEP_DATA: '1', E2E_DATA_DIR: join(workspace, 'app-data'),
        CLAUDE_RESEARCH_ONBOARDING: join(research, 'src/protocol/pty-onboarding.mjs'),
        CLAUDE_RESEARCH_WORKSPACE: workspace, CLAUDE_RESEARCH_LAUNCHER: launcher,
        CLAUDE_RESEARCH_SANDBOX_WIDTH: String(width), CLAUDE_RESEARCH_SANDBOX_PORT: String(port),
        ...(forwarded ? {
          CLAUDE_RESEARCH_FORWARDED_SANDBOX_PROMPT: parentPrompt,
          CLAUDE_RESEARCH_FORWARDED_SANDBOX_DECISION: decision,
          ...(rememberReuse ? { CLAUDE_RESEARCH_FORWARDED_REUSE_PROMPT: reuseParentPrompt } : {}),
          ...(mailboxRetry ? { CLAUDE_RESEARCH_FORWARDED_RETRY: '1' } : {}),
        } : {}),
      },
    })
    const deadline = setTimeout(() => replay.kill('SIGTERM'), 165000)
    try {
      const exit = await new Promise((resolve, reject) => {
        replay.once('error', reject)
        replay.once('close', resolve)
      })
      assert.equal(exit, 0, 'Sandbox desktop replay failed at width ' + width)
    } finally {
      clearTimeout(deadline)
    }
    const proof = JSON.parse(await readFile(join(workspace, 'native-sandbox-app-proof.json'), 'utf8'))
    assert.equal(proof.actualApp, true)
    assert.equal(proof.width, width)
    if (forwarded) {
      assert.equal(proof.forwardedAgent, 'release-reviewer')
      const allowed = decision === 'allow' || decision === 'remember'
      assert.equal(proof.decisions[0].decision, decision)
      assert.equal(requests.length, rememberReuse ? 2 : allowed ? 1 : 0)
      assert.deepEqual(native.errors, [])
      const debug = await readFile(nativeDebug, 'utf8')
      const delivered = Array.from(debug.matchAll(
        /Sent sandbox permission response for "(sandbox-[^"]+)" \(host: "127\.0\.0\.1", allow: (true|false)\) to worker "release-reviewer" via mailbox/g,
      ))
      assert.equal(delivered.length, 1, 'Expected one original worker reply via the native mailbox')
      assert.equal(delivered[0][2], String(allowed))
      proof.mailboxRequestId = delivered[0][1]
      if (mailboxRetry) {
        const [failed] = debug.split('\n').filter(line => line.includes('asking once more'))
        assert(failed?.includes(proof.mailboxRequestId), 'Native retry lost the original mailbox request')
        assert(proof.mailboxRetry && proof.mailboxRetry.retryRevision !== proof.mailboxRetry.retiredRevision)
        assert.equal(proof.mailboxRetry.peerBeforeFreshChoice, 0)
      }
      await writeFile(join(workspace, 'native-sandbox-app-proof.json'), JSON.stringify(proof, null, 2))
      assert.equal(native.calls.filter(call => call.actor === 'leader' && call.response === 'Agent').length, rememberReuse ? 2 : 1)
      assert.equal(native.calls.filter(call => call.actor === 'worker' && call.response === 'Bash').length, rememberReuse ? 2 : 1)
      const results = native.calls.filter(call => call.result).map(call => call.result)
      assert(results.length > 0 && results.every(result => result.denied === !allowed && result.peerReceipt === allowed))
    } else {
      assert.equal(proof.remembered, true)
      assert.equal(proof.ruleReuse.peerRequests, 3)
      assert.equal(proof.strictRefusal.peerRequests, 3)
      assert.equal(requests.length, 3)
    }
    assert(requests.every(request => request.path === '/apack-native-sandbox-peer' && request.address === '127.0.0.1'))
    assert.deepEqual(await packHashes(), compiledPackHashes, 'Pack changed during the app journey')
    await writeFile(join(workspace, 'native-sandbox-harness-proof.json'), JSON.stringify({
      compiledPackHashes, realModelRequests: 0, requests,
    }, null, 2))
  } finally {
    await writeFile(join(workspace, 'model-calls.json'), JSON.stringify({ seed: seed?.calls, native: native?.calls }, null, 2))
    await Promise.all([seed?.close(), native?.close(), new Promise(resolve => peer.close(resolve))])
  }
}
