import { randomUUID } from 'node:crypto'
import { stageNativeMedia } from './stage-native-media.ts'

type PasteOptions = Parameters<typeof stageNativeMedia>[0]
type Request = { subtype: string; submission_id: string; text?: string; remember?: boolean; cancel?: boolean }

export async function stageBackgroundMedia(options: Omit<PasteOptions, 'readDraft'> & {
  text: string
  request(value: Request, signal?: AbortSignal): Promise<unknown>
}) {
  if (!options.images.length) throw new Error('Choose at least one image for the terminal draft')
  const id = randomUUID()
  const request = (value: Omit<Request,'submission_id'>) => options.request({ ...value, submission_id: id }, options.signal)
  const object = (value: unknown) => value && typeof value === 'object' ? value as Record<string, unknown> : undefined
  options.signal.throwIfAborted()
  options.assertCurrent()
  let mayHavePrepared = true
  try {
    const prepared = object(await request({ subtype: 'apack_prepare_background_media', text: options.text }))
    if (prepared?.filled === false) {
      mayHavePrepared = false
      throw new Error('The native terminal already has a draft or is unavailable')
    }
    if (prepared?.filled !== true) throw new Error('The native terminal did not confirm draft preparation')
    const staged = await stageNativeMedia({
      images: options.images, signal: options.signal, assertCurrent: options.assertCurrent, pastePath: options.pastePath,
      async readDraft(remember) {
        const draft = object(await request({ subtype: 'apack_terminal_draft', ...(remember ? { remember } : {}) }))
        if (typeof draft?.text !== 'string' || !Number.isSafeInteger(draft.images) || Number(draft.images) < 0) {
          throw new Error('The original terminal did not confirm the media draft')
        }
        return { text: draft.text, images: Number(draft.images) }
      },
    })
    options.signal.throwIfAborted()
    options.assertCurrent()
    const finished = object(await request({ subtype: 'apack_finish_background_media' }))
    if (finished?.finished !== true) throw new Error('The media draft changed before it could be handed to the terminal')
    return staged
  } catch (error) {
    // A lost preparation reply can still leave a draft in the worker. The worker accepts
    // cancellation only for this exact ID and only while the draft remains identifiable.
    if (mayHavePrepared) await options.request({ subtype: 'apack_finish_background_media', submission_id: id, cancel: true }).catch(() => {})
    throw error
  }
}
