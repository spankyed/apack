import { nativeTerminalContrastColor } from '#extensions/terminal/pool.ts'
import { parseClaudeDocument, type ClaudeStatusSpan } from '#extensions/blocks/display/native-status-text.ts'

type PreviewRow = { kind: string; spans: ClaudeStatusSpan[] }

function packedColor(value: string | undefined): number | undefined {
  if (!value) return
  if (/^#[0-9a-f]{6}$/i.test(value)) return Number.parseInt(value.slice(1), 16)
  const rgb = /^rgb\(\s*(\d+),\s*(\d+),\s*(\d+)\s*\)$/.exec(value)
  if (!rgb) return
  const red = Number(rgb[1])
  const green = Number(rgb[2])
  const blue = Number(rgb[3])
  if (red > 255 || green > 255 || blue > 255) return
  return red * 65536 + green * 256 + blue
}

export function applyClaudePreviewContrast(
  rows: PreviewRow[],
  surface: {color?: string; backgroundColor?: string},
): PreviewRow[] {
  const foreground = packedColor(surface.color)
  const background = packedColor(surface.backgroundColor)
  if (foreground === undefined || background === undefined) return rows
  const adjusted = new Map<number, string | null>()
  return rows.map(row => ({ ...row, spans: row.spans.map(span => {
    const fg = span.style.color === undefined ? foreground : packedColor(span.style.color)
    const bg = span.style.backgroundColor === undefined ? background : packedColor(span.style.backgroundColor)
    if (fg === undefined || bg === undefined) return span
    const key = fg * 16777216 + bg
    let color = adjusted.get(key)
    if (color === undefined) {
      color = nativeTerminalContrastColor(fg, bg)
      adjusted.set(key, color)
    }
    return color === null ? span : { ...span, style: { ...span.style, color } }
  }) }))
}

/** Match original patch content to original painted rows; terminal gutters and padding are presentation only. */
export function projectClaudeThemePreview(patch: readonly string[], ansi: string): PreviewRow[] | undefined {
  const rows: ClaudeStatusSpan[][] = [[]]
  for (const span of parseClaudeDocument(ansi)) {
    const parts = span.text.split('\n')
    for (const [index, text] of parts.entries()) {
      if (index) rows.push([])
      if (text) rows.at(-1)!.push({ ...span, text })
    }
  }
  const result: PreviewRow[] = []
  let next = 0
  for (const line of patch) {
    const content = line.slice(1).trim(), kind = line[0]!
    if (![' ', '+', '-'].includes(kind)) return
    const index = rows.findIndex((row, index) => { const text = row.map(span => span.text).join(''); return index >= next && /^\s*\d+\s+[+-]?\s/.test(text) && text.trimEnd().endsWith(content) })
    if (index < 0) return
    const row = rows[index]!, plain = row.map(span => span.text).join(''), start = content ? plain.lastIndexOf(content) : plain.trimEnd().length
    let offset = 0
    const spans = row.flatMap(span => {
      const from = Math.max(0, start - offset), to = Math.min(span.text.length, start + content.length - offset)
      offset += span.text.length
      return to > from ? [{ ...span, text: span.text.slice(from, to) }] : []
    })
    // Preserve source indentation independently of the terminal's line-number gutter.
    const indent = line.slice(1).match(/^\s*/)?.[0] ?? ''
    if (indent) spans.unshift({ text: indent, style: {} })
    result.push({ kind, spans }); next = index + 1
  }
  return result
}
