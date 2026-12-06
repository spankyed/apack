import assert from 'node:assert/strict'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { stripVTControlCharacters } from 'node:util'

const [research, executable, root] = process.argv.slice(2)
assert(process.platform === 'darwin' && process.arch === 'arm64')
assert(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted')
const protocol = file => pathToFileURL(join(research, 'src/protocol', file))
const { record } = await import(protocol('record.mjs'))
const { startSyntheticModel } = await import(protocol('synthetic-model.mjs'))

const humanPrompt = 'Run the local connection fixture.'
const receiptText = 'APACK_NATIVE_SANDBOX_PEER_RECEIPT'
const requestPath = '/apack-native-sandbox-peer'
const output = join(root, 'output')
await mkdir(output)

for (const decision of ['allow', 'escape']) {
  const workspace = join(root, decision)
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
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      network: { allowedDomains: [] },
    },
  }))

  const peerRequests = []
  const peer = createServer((request, response) => {
    peerRequests.push({ url: request.url, address: request.socket.remoteAddress })
    response.end(receiptText)
  })
  await new Promise((resolve, reject) => peer.once('error', reject).listen(0, '127.0.0.1', resolve))
  const endpoint = '127.0.0.1:' + peer.address().port
  const timers = []
  let model
  try {
    model = await startSyntheticModel(workspace, 'Bash', {
      captureMessages: true,
      forceBash: true,
      maxRequests: 4,
      bashCommand: "/usr/bin/curl --silent --show-error --fail --max-time 12 --noproxy '' http://" + endpoint + requestPath,
    })
    const proof = { decision, endpoint, peerRequests, realModelRequests: 0, terminalChoiceSeen: false }
    let transcript = '', promptTyped = false, promptSent = false, exitKeys = 0
    const sendLater = (transport, input, delay = 120) => {
      timers.push(setTimeout(() => transport.send(input), delay))
    }
    const compact = text => stripVTControlCharacters(text).replace(/\s/g, '')
    const run = await record({
      executable: '/usr/bin/python3',
      args: [join(research, 'src/protocol/pty_bridge.py'), executable,
        '--setting-sources', 'user', '--strict-mcp-config', '--permission-mode', 'default', '--tools', 'Bash'],
      cwd: workspace,
      output,
      timeoutMs: 35000,
      env: {
        PATH: '/usr/bin:/bin', HOME: workspace, CLAUDE_CONFIG_DIR: config, TMPDIR: temp,
        CLAUDE_CODE_TMPDIR: temp, TERM: 'xterm-256color', COLUMNS: '100', LINES: '30',
        ANTHROPIC_BASE_URL: model.url, DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      },
      onStdout(bytes, transport) {
        transcript += bytes.toString('utf8')
        const terminal = compact(transcript)
        if (!promptTyped && terminal.includes('APIUsageBilling') && terminal.includes('manualmodeon')) {
          promptTyped = true
          sendLater(transport, humanPrompt, 350)
        } else if (!promptSent && promptTyped && terminal.includes(compact(humanPrompt))) {
          promptSent = true
          sendLater(transport, '\r')
        } else if (promptSent && !proof.terminalChoiceSeen && terminal.includes(endpoint)
          && terminal.includes('Networkrequestoutsideofsandbox') && terminal.includes('Doyouwanttoallowthisconnection?')) {
          proof.terminalChoiceSeen = true
          proof.requestsBeforeDecision = peerRequests.length
          // The pinned UI can keep input guarded for up to 600 ms as the dialog takes focus.
          sendLater(transport, decision === 'allow' ? '\r' : '\x1b', 800)
        } else if (exitKeys === 0 && terminal.includes('Fixturecompleted.')) {
          exitKeys++
          sendLater(transport, '\x04')
        } else if (exitKeys === 1 && /pressctrl[+-]dagaintoexit/i.test(compact(bytes.toString('utf8')))) {
          exitKeys++
          sendLater(transport, '\x04')
        }
      },
    })
    Object.assign(proof, { exit: run.code, transport: run.status, promptSent, syntheticRequests: model.calls.length })
    const projects = join(config, 'projects')
    const journals = await readdir(projects, { recursive: true }).catch(error => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    const journalFiles = journals.filter(name => name.endsWith('.jsonl'))
    if (journalFiles.length === 1) {
      const journal = await readFile(join(projects, journalFiles[0]), 'utf8')
      const rows = journal.trim().split('\n').map(line => JSON.parse(line))
      proof.toolResults = rows.flatMap(({ message }) =>
        Array.isArray(message?.content) ? message.content.filter(block => block.type === 'tool_result') : [])
      await writeFile(join(run.directory, 'native-session.jsonl'), journal)
    }
    await writeFile(join(run.directory, 'native-sandbox-network.json'), JSON.stringify(proof, null, 2) + '\n')
    assert.equal(run.status, 'complete')
    assert(proof.terminalChoiceSeen, 'Claude did not show the sandbox network consent for the owned peer')
    assert.equal(proof.requestsBeforeDecision, 0)
    assert.equal(journalFiles.length, 1)
    if (decision === 'allow') {
      assert.deepEqual(peerRequests, [{ url: requestPath, address: '127.0.0.1' }])
      assert(proof.toolResults.some(result => !result.is_error && JSON.stringify(result.content).includes(receiptText)))
    } else {
      assert.deepEqual(peerRequests, [])
      assert(proof.toolResults.some(result => result.is_error))
    }
  } finally {
    for (const timer of timers) clearTimeout(timer)
    try {
      await model?.close()
    } finally {
      await new Promise(resolve => peer.close(resolve))
    }
  }
}
