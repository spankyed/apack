import { stageBackgroundMedia } from './stage-background-media.ts'

type BackgroundMediaInput = Pick<Parameters<typeof stageBackgroundMedia>[0], 'text' | 'images'>
type DraftRequest = Parameters<Parameters<typeof stageBackgroundMedia>[0]['request']>[0]

export async function stageBackgroundAttachment(options: {
  jobId: string
  jobSessionId: string
  activeSessionId: string
  signal: AbortSignal
  current(): boolean
  attachment: {
    readonly snapshot: { id: string; jobId: string; sessionId: string; status: string; inputBlocked?: boolean }
    pasteImage?(id: string, path: string): Promise<void>
  }
  owner: {
    readonly identity: { jobId: string; sessionId: string; activeSessionId: string }
    readonly controls: { readonly value?: unknown; readonly turn?: { cancelled: boolean } }
    transport: { request(value: DraftRequest, timeoutMs?: number, signal?: AbortSignal): Promise<unknown> }
  }
  input: BackgroundMediaInput
}) {
  const { owner, attachment, input, signal, jobId, jobSessionId, activeSessionId } = options
  const attachmentId = attachment.snapshot.id
  const ownerCurrent = () => owner.identity.jobId === jobId && owner.identity.sessionId === jobSessionId
    && owner.identity.activeSessionId === activeSessionId
  function assertCurrent() {
    signal.throwIfAborted()
    const snapshot = attachment.snapshot
    if (!options.current() || !ownerCurrent()
      || snapshot.id !== attachmentId || snapshot.jobId !== jobId || snapshot.sessionId !== jobSessionId
      || snapshot.status !== 'live' || snapshot.inputBlocked || !attachment.pasteImage) {
      throw new Error('The background session changed. Your draft was kept.')
    }
    if (owner.controls.value || owner.controls.turn?.cancelled === false) {
      throw new Error('Wait for the background session to finish its current action. Your draft was kept.')
    }
  }

  return stageBackgroundMedia({
    ...input, signal, assertCurrent,
    async request(request, requestSignal) {
      if (!ownerCurrent()) throw new Error('The background session changed. Your draft was kept.')
      return owner.transport.request(request, undefined, requestSignal)
    },
    async pastePath(path) {
      assertCurrent()
      await attachment.pasteImage!(attachmentId, path)
    },
  })
}
