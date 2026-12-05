import assert from 'node:assert/strict'
import { createServer } from 'node:http'

export const parentPrompt = 'Ask the release reviewer to check our local preview.'
export const workerPrompt = 'Check the local preview once and report whether it is reachable.'
export const workerName = 'release-reviewer'
export const workerToolId = 'toolu_fixture_forwarded_sandbox'
export const reuseParentPrompt = 'Ask a fresh release reviewer to check the same local preview.'
const reuseWorkerPrompt = 'Recheck the same local preview once using the saved project permissions.'
const reuseWorkerToolId = 'toolu_fixture_forwarded_sandbox_reuse'

export async function startForwardedSandboxModel(peerPort, { rememberReuse = false } = {}) {
  assert(Number.isInteger(peerPort) && peerPort > 0 && peerPort < 65536)
  const calls = []
  const requests = [{ prompt: parentPrompt, assignment: workerPrompt, toolId: workerToolId, agentId: 'toolu_fixture_forwarded_agent' }]
  if (rememberReuse) {
    requests.push({ prompt: reuseParentPrompt, assignment: reuseWorkerPrompt, toolId: reuseWorkerToolId, agentId: 'toolu_fixture_forwarded_agent_reuse' })
  }
  const respond = async (req, res) => {
    if (req.method !== 'POST' || req.url?.split('?')[0] !== '/v1/messages') {
      res.writeHead(404).end()
      return
    }
    const chunks = []
    let bytes = 0
    for await (const chunk of req) {
      bytes += chunk.length
      if (bytes > 1024 * 1024) {
        res.writeHead(413).end()
        return
      }
      chunks.push(chunk)
    }
    if (calls.length >= (rememberReuse ? 24 : 12)) {
      res.writeHead(429).end()
      return
    }
    const { messages, tools, model } = JSON.parse(Buffer.concat(chunks).toString())
    const userBlocks = (messages ?? []).filter(message => message.role === 'user').flatMap(message =>
      typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content ?? [])
    const userTexts = userBlocks.filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text)
    const workerResult = userBlocks.find(block => block.type === 'tool_result'
      && requests.some(request => request.asked && request.toolId === block.tool_use_id))
    const worker = requests.find(request => userTexts.some(text =>
      text.includes('<teammate-message') && text.includes(request.assignment)))
    const leader = worker ? undefined : requests.find(request => userTexts.some(text => text.includes(request.prompt)))
    const input = tools?.find(tool => tool.name === 'Agent')?.input_schema?.properties
    const bash = tools?.find(tool => tool.name === 'Bash' && tool.input_schema?.properties?.command)
    const call = { actor: 'other', response: 'text' }
    let block = { type: 'text', text: 'The release review is ready.' }
    if (leader && input && !leader.launched) {
      assert(input?.name && input.prompt && input.description, 'Native teammate launch tool unavailable')
      call.actor = 'leader'
      call.response = 'Agent'
      leader.launched = true
      block = { type: 'tool_use', id: leader.agentId, name: 'Agent', input: {
        name: workerName, description: 'Review the local preview', prompt: leader.assignment,
        ...(input.run_in_background ? { run_in_background: true } : {}),
      } }
    } else if (worker?.launched && bash && !worker.asked) {
      call.actor = 'worker'
      call.response = 'Bash'
      worker.asked = true
      block = { type: 'tool_use', id: worker.toolId, name: 'Bash', input: {
        description: 'Check the owned loopback preview',
        command: '/usr/bin/curl --silent --show-error --fail --max-time 25 --noproxy "" http://127.0.0.1:' + peerPort + '/apack-native-sandbox-peer',
      } }
    } else if (workerResult) {
      call.actor = 'worker'
      call.result = { denied: workerResult.is_error === true, peerReceipt: JSON.stringify(workerResult.content ?? '').includes('APACK_NATIVE_SANDBOX_PEER_RECEIPT') }
      block = { type: 'text', text: 'The preview check finished.' }
    }
    calls.push(call)
    const usage = { input_tokens: 12, output_tokens: 4 }
    const tool = block.type === 'tool_use'
    const delta = tool ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: block.text }
    const events = [
      { type: 'message_start', message: { id: 'msg_fixture_' + calls.length, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage } },
      { type: 'content_block_start', index: 0, content_block: tool ? { ...block, input: {} } : { ...block, text: '' } },
      { type: 'content_block_delta', index: 0, delta },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage },
      { type: 'message_stop' },
    ]
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(events.map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n').join(''))
  }
  const errors = []
  const server = createServer((req, res) => {
    void respond(req, res).catch(error => {
      errors.push(error.message)
      res.writeHead(500).end()
    })
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  return {
    url: 'http://127.0.0.1:' + server.address().port, calls, errors,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}
