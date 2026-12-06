import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const extensions = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/gif': 'gif', 'image/webp': 'webp' } as const

type NativeImage = { mediaType: keyof typeof extensions; data: string }
type NativeDraft = { text: string; images: number }

export async function stageNativeMedia(options: {
  images: readonly NativeImage[]
  signal: AbortSignal
  assertCurrent(): void
  readDraft(remember?: boolean): Promise<NativeDraft>
  pastePath(path: string): Promise<void>
}) {
  const checkCurrent = () => {
    options.signal.throwIfAborted()
    options.assertCurrent()
  }
  checkCurrent()
  const directory = await mkdtemp(join(tmpdir(), 'apack-claude-draft-'))
  try {
    let staged = await options.readDraft()
    for (const [index, image] of options.images.entries()) {
      checkCurrent()
      const extension = extensions[image.mediaType]
      if (!extension) throw new Error('This image format cannot be placed in the terminal draft')
      const path = join(directory, `attachment-${index}.${extension}`)
      await writeFile(path, Buffer.from(image.data, 'base64'), { flag: 'wx', mode: 0o600 })
      checkCurrent()
      const before = await options.readDraft()
      checkCurrent()
      if (before.text !== staged.text || before.images !== staged.images) throw new Error('The native draft changed before image paste')
      await options.pastePath(path)
      const deadline = performance.now() + 5000
      while (true) {
        checkCurrent()
        const next = await options.readDraft()
        checkCurrent()
        if (next.images !== before.images || next.text !== before.text) {
          if (next.images !== before.images + 1) throw new Error('The native draft changed during image paste')
          staged = await options.readDraft(true)
          checkCurrent()
          if (next.text !== staged.text || next.images !== staged.images) throw new Error('The native draft changed after image paste')
          break
        }
        if (performance.now() >= deadline) throw new Error('Claude did not attach the image')
        await delay(25, undefined, { signal: options.signal })
      }
    }
    return staged
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
