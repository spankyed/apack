import assert from 'node:assert/strict'
import { test } from 'vitest'
import { stageBackgroundAttachment } from '#features/code/be/services/claude-code/background-media-attachment.ts'

type DraftRequest = Parameters<Parameters<typeof stageBackgroundAttachment>[0]['owner']['transport']['request']>[0]
function fixture() {
  const calls: (DraftRequest | { paste: string })[] = []
  let draft = { text: 'Caption', images: 0 }
  const attachment = {
    snapshot: { id: 'attachment', jobId: 'worker', sessionId: 'job-session', status: 'live' },
    async pasteImage(id: string) {
      calls.push({ paste: id })
      draft = { text: 'Caption [Image #1]', images: 1 }
    }
  }
  const options = {
    attachment, jobId: 'worker', jobSessionId: 'job-session', activeSessionId: 'post-clear-session',
    signal: new AbortController().signal,
    current: () => true,
    input: { text: 'Caption', images: [{ mediaType: 'image/png' as const, data: 'YQ==' }] },
    owner: {
      identity: { jobId: 'worker', sessionId: 'job-session', activeSessionId: 'post-clear-session' },
      controls: {} as {value?: object},
      transport: {
        async request(request: DraftRequest) {
          calls.push(request)
          if (request.subtype === 'apack_prepare_background_media') return { filled: true }
          if (request.subtype === 'apack_finish_background_media') return { finished: true }
          return draft
        }
      }
    }
  }
  return { options, calls }
}

test('stages on the original attachment with a distinct post-Clear active session', async () => {
  const { options, calls } = fixture()
  assert.deepEqual(await stageBackgroundAttachment(options), { text: 'Caption [Image #1]', images: 1 })
  assert.deepEqual(calls.filter(call => 'paste' in call), [{ paste: 'attachment' }])
})

test('a newly selected session retires the operation before the attachment is written', async () => {
  const { options, calls } = fixture()
  const request = options.owner.transport.request
  options.owner.transport.request = async value => {
    const response = await request(value)
    if (value.subtype === 'apack_terminal_draft') options.owner.identity.activeSessionId = 'replacement'
    return response
  }
  await assert.rejects(stageBackgroundAttachment(options), /background session changed/)
  assert.equal(calls.some(call => 'paste' in call), false)
  assert.equal(calls.some(call => 'cancel' in call && call.cancel), false)
})

test('an approval blocks staging before contacting Claude', async () => {
  const { options, calls } = fixture()
  options.owner.controls.value = {}
  await assert.rejects(stageBackgroundAttachment(options), /finish its current action/)
  assert.deepEqual(calls, [])
})
