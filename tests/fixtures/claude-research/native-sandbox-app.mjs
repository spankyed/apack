import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [checkout, research, executable, root] = process.argv.slice(2)
assert(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted')
assert(process.platform === 'darwin' && process.arch === 'arm64')
const protocol = file => pathToFileURL(join(research, 'src/protocol', file))
const { startSyntheticModel } = await import(protocol('synthetic-model.mjs'))
const { assertIsolatedCheckout } = await import(pathToFileURL(join(research, 'src/integration/checkout-isolation.mjs')))
await assertIsolatedCheckout(checkout)

const fixturePaths = ['runtime/index.cjs', 'runtime/fe.js', 'runtime/fe.css']
const packHashes = async () => Object.fromEntries(await Promise.all(fixturePaths.map(async path => [
  path, createHash('sha256').update(await readFile(join(checkout, 'packages/default-setup/dist', path))).digest('hex'),
])))
const compiledPackHashes = await packHashes()

for (const width of [1100, 680]) {
  const workspace = join(root, 'workspaces', String(width))
  const config = join(workspace, '.claude')
  const temp = join(workspace, 'tmp')
  await mkdir(config, { recursive: true })
  await mkdir(temp)
  await writeFile(join(config, '.claude.json'), JSON.stringify({
    hasCompletedOnboarding: true,
    projects: { [workspace]: { hasTrustDialogAccepted: true } },
  }))
  await writeFile(join(config, 'settings.json'), JSON.stringify({
    theme: 'dark',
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
  const peer = createServer(async (request, response) => {
    try {
      requests.push({ path: request.url, address: request.socket.remoteAddress })
      await writeFile(join(workspace, 'native-sandbox-peer-proof.json'), JSON.stringify(requests))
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
    native = await startSyntheticModel(workspace, 'Bash', {
      captureMessages: true,
      forceBash: true,
      bashPerInput: true,
      maxRequests: 18,
      bashCommand: "/usr/bin/curl --silent --show-error --fail --max-time 25 --noproxy '' http://127.0.0.1:" + port + '/apack-native-sandbox-peer',
    })
    const launcher = join(workspace, 'claude-launcher.cjs')
    const journal = join(workspace, 'native-children.jsonl')
    const exits = join(workspace, 'native-exits.jsonl')
    await writeFile(launcher, `#!${process.execPath}
const { appendFileSync } = require('node:fs')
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
    assert.equal(proof.remembered, true)
    assert.equal(proof.ruleReuse.peerRequests, 3)
    assert.equal(proof.strictRefusal.peerRequests, 3)
    assert.equal(requests.length, 3)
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
