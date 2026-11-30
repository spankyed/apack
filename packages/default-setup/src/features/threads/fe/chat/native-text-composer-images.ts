export const CLAUDE_BACKGROUND_TEXT_ONLY_MESSAGE = 'Background messages send text only.'

export function hasTransferredImage(transfer: DataTransfer): boolean {
  return Array.from(transfer.items).some(item => item.kind === 'file' && item.type.startsWith('image/'))
    || Array.from(transfer.files).some(file => file.type.startsWith('image/'))
}
