export const CLAUDE_BACKGROUND_TEXT_ONLY_MESSAGE = 'Background messages send text only.'

export function transferredAttachment(transfer: DataTransfer): 'image' | 'file' | undefined {
  const files = transfer.files.length ? Array.from(transfer.files) : Array.from(transfer.items).filter(item => item.kind === 'file')
  if (files.some(file => !file.type.startsWith('image/'))) return 'file'
  if (files.length) return 'image'
}
