import { diffChars } from 'diff'
import { Selection, TextSelection } from '@tiptap/pm/state'
import { ReplaceStep } from '@tiptap/pm/transform'
import { Fragment, Mark, Slice, type Node as ProseMirrorNode } from '@tiptap/pm/model'

export interface ClaudePromptDocument {
  text: string
  cursor: number
  /** Document identity at dispatch time: late replies cannot rewrite a newer document. */
  doc: ProseMirrorNode
  position: number
}
export type ClaudePromptSerializer = (doc: ProseMirrorNode) => string

interface ClaudePromptFrame {
  text: string
  cursor: number
  /** Exact insertion offset supplied by the host for a literal source draft. */
  sourceInsertion?: number
}

export interface ClaudePromptRewrite {
  doc: ProseMirrorNode
  position: number
  storedMarks?: readonly Mark[]
  normalized?: boolean
  sourceEdit?: { before: ProseMirrorNode; step: ReplaceStep }
  sourcePositions?: ReadonlyMap<number, number>
  sourceOffsets?: ReadonlyMap<number, number>
}

export function isEmptyClaudePromptParagraph(doc: ProseMirrorNode): boolean {
  return doc.childCount === 1 && doc.firstChild?.type.name === 'paragraph' && !doc.firstChild.content.size
}

/** Locate a caret in the submitted Markdown without mistaking a document offset for text. */
export function captureClaudePromptDocument(doc: ProseMirrorNode, position: number, serialize: ClaudePromptSerializer, marks?: readonly Mark[]): ClaudePromptDocument | undefined {
  if (!Number.isInteger(position) || position < 0 || position > doc.content.size) return
  return captureSerializedClaudePromptDocument(doc, position, serialize, serialize(doc), marks)
}

function captureSerializedClaudePromptDocument(doc: ProseMirrorNode, position: number, serialize: ClaudePromptSerializer,
  text: string, marks?: readonly Mark[]): ClaudePromptDocument | undefined {
  // The empty paragraph has one text boundary, including Select All's document-edge head.
  // The app's Markdown extension spells it as &nbsp;, not user draft text.
  if ((text === '' || text === '&nbsp;') && isEmptyClaudePromptParagraph(doc)) {
    return { text: '', cursor: 0, doc, position: 1 }
  }
  let resolved = doc.resolve(position)
  // Select All has a document-edge head. Project through structural wrappers only;
  // skipping a block attachment would invent a caret on the other side of an atom.
  if (!resolved.parent.isTextblock && (position === 0 || position === doc.content.size)) {
    const edge = Selection.findFrom(resolved, position === 0 ? 1 : -1, true)
    if (!edge) return
    let crossesAtom = false
    doc.nodesBetween(Math.min(position, edge.head), Math.max(position, edge.head), node => { if (node.isAtom && !node.isText) crossesAtom = true })
    if (crossesAtom) return
    position = edge.head
    resolved = doc.resolve(position)
  }
  if (!resolved.parent.isTextblock) return
  let marker = '\uE000apackCursor\uE001'
  while (text.includes(marker)) marker += '\uE002'
  const markerMarks = marks ?? resolved.marks()
  const insertMarker = (withMarks: readonly Mark[], at = position) => serialize(doc.replace(at, at,
    new Slice(Fragment.from(doc.type.schema.text(marker, withMarks)), 0, 0)))
  const encoded = insertMarker(markerMarks)
  let cursor = encoded.indexOf(marker)
  if (cursor < 0 || encoded.indexOf(marker, cursor + marker.length) >= 0) return
  const before = encoded.slice(0, cursor), after = encoded.slice(cursor + marker.length)
  if (before + after !== text) {
    // Splitting literal backticks inside inline code can shorten the serializer's
    // enclosing fence. Probe before the run, then restore the exact literal offset.
    const precedingTicks = resolved.textOffset && markerMarks.some(mark => mark.type.spec.code)
      && resolved.nodeAfter?.text?.startsWith('`') ? resolved.nodeBefore?.text?.match(/`+$/)?.[0] : undefined
    if (precedingTicks) {
      const alternate = insertMarker(markerMarks, position - precedingTicks.length)
      const at = alternate.indexOf(marker)
      if (at >= 0 && alternate.indexOf(marker, at + marker.length) < 0
          && alternate.startsWith(precedingTicks, at + marker.length)
          && alternate.slice(0, at) + alternate.slice(at + marker.length) === text) {
        return { text, cursor: at + precedingTicks.length, doc, position }
      }
    }
    // Changing the visible URL alone expands an autolink to [text](href). Probe
    // both the URL and its destination so the serializer keeps the angle form.
    const linkAt = (node: ProseMirrorNode | null) => node?.marks.find(mark =>
      mark.type.name === 'link' && mark.attrs.href === node.text && markerMarks.some(active => active.eq(mark)))
    const beforeChild = resolved.parent.childBefore(resolved.parentOffset)
    const { node, offset } = linkAt(beforeChild.node) ? beforeChild : resolved.parent.childAfter(resolved.parentOffset)
    const link = linkAt(node)
    if (node?.isText && link) {
      const local = resolved.parentOffset - offset
      // An ASCII marker also preserves the serializer's URL scheme detection.
      let urlMarker = 'apackCursorMarker'
      while (text.includes(urlMarker)) urlMarker += 'Z'
      const url = node.text!.slice(0, local) + urlMarker + node.text!.slice(local)
      const temporaryLink = link.type.create({ ...link.attrs, href: url })
      const content = doc.type.schema.text(url, node.marks.map(mark => mark === link ? temporaryLink : mark))
      const start = resolved.start() + offset
      const alternate = serialize(doc.replace(start, start + node.nodeSize, new Slice(Fragment.from(content), 0, 0)))
      const at = alternate.indexOf(urlMarker)
      if (at >= 0 && alternate.indexOf(urlMarker, at + urlMarker.length) < 0
          && alternate.slice(0, at) + alternate.slice(at + urlMarker.length) === text) {
        return { text, cursor: at, doc, position }
      }
    }
    // Emphasis serializers move enclosed whitespace outside their delimiters. At that edge a
    // marked probe can pull spaces back inside. Accept an unmarked probe only if it proves
    // that the original serialized prompt is unchanged.
    if (markerMarks.length && (/\s$/.test(resolved.nodeBefore?.text ?? '') || /^\s/.test(resolved.nodeAfter?.text ?? ''))) {
      const alternate = insertMarker([])
      const at = alternate.indexOf(marker)
      if (at >= 0 && alternate.indexOf(marker, at + marker.length) < 0
          && alternate.slice(0, at) + alternate.slice(at + marker.length) === text) {
        return { text, cursor: at, doc, position }
      }
    }
    // Giving a blank paragraph text introduces Markdown paragraph separators.
    // Remove only that proven extra framing, and refuse ambiguous cursor offsets.
    if (resolved.depth !== 1 || resolved.parent.type.name !== 'paragraph' || resolved.parent.content.size) return
    const extra = before.length + after.length - text.length, candidates = new Set<number>()
    if (extra < 1 || extra > 2) return
    for (let left = 0; left <= extra; left++) {
      const right = extra - left
      if (before.endsWith('\n'.repeat(left)) && after.startsWith('\n'.repeat(right)) && before.slice(0, before.length - left) + after.slice(right) === text) candidates.add(before.length - left)
    }
    if (candidates.size !== 1) return
    cursor = candidates.values().next().value!
  }
  return { text, cursor, doc, position }
}

/** Match exact serialized boundaries; syntax and atoms are never guessed through. */
function findSerializedPosition(doc: ProseMirrorNode, offset: number, serialize: ClaudePromptSerializer, bias: -1 | 0 | 1 = 0,
  probe = (position: number, marks?: readonly Mark[]) => captureClaudePromptDocument(doc, position, serialize, marks)):
  { position: number; marks?: readonly Mark[] } | undefined {
  if (!Number.isInteger(offset) || offset < 0) return
  let found: { position: number; marks?: readonly Mark[] } | undefined, distance = Infinity
  doc.descendants((node, position) => {
    if (distance === 0) return false
    if (!node.isTextblock) return
    let low = position + 1, high = position + node.nodeSize - 1
    while (low <= high) {
      const middle = Math.floor((low + high) / 2)
      const projected = probe(middle)
      if (!projected) break
      if (projected.cursor === offset) { found = { position: middle }; distance = 0; break }
      // The same editor position can represent either side of a Markdown
      // delimiter. Probe only adjacent inline text marks and require the
      // serializer to prove the exact boundary on the unchanged draft.
      const resolved = doc.resolve(middle)
      if (!resolved.textOffset) {
        const active = resolved.marks()
        const marks = [resolved.nodeAfter, resolved.nodeBefore]
          .filter(node => !node || node.isText)
          .map(node => node?.marks ?? [])
          .find(candidate => !Mark.sameSet(active, candidate)
            && probe(middle, candidate)?.cursor === offset)
        if (marks) { found = { position: middle, marks }; distance = 0; break }
      }
      const delta = projected.cursor - offset
      if (bias && Math.sign(delta) === bias && Math.abs(delta) < distance) { found = { position: middle }; distance = Math.abs(delta) }
      if (projected.cursor < offset) low = middle + 1
      else high = middle - 1
    }
    return false
  })
  return found
}

export function findClaudePromptPosition(doc: ProseMirrorNode, offset: number, serialize: ClaudePromptSerializer, bias: -1 | 0 | 1 = 0): number | undefined {
  return findSerializedPosition(doc, offset, serialize, bias)?.position
}

/** Reuse exact marker probes between ranges on the same immutable draft. */
export function createClaudePromptPositionLookup(doc: ProseMirrorNode, serialize: ClaudePromptSerializer) {
  const byMarks = new Map<readonly Mark[] | undefined, Map<number, ClaudePromptDocument | undefined>>()
  let text: string | undefined
  const probe = (position: number, marks?: readonly Mark[]) => {
    const key = marks?.length === 0 ? Mark.none : marks
    let positions = byMarks.get(key)
    if (!positions) { positions = new Map(); byMarks.set(key, positions) }
    if (!positions.has(position)) positions.set(position,
      captureSerializedClaudePromptDocument(doc, position, serialize, text ??= serialize(doc), marks))
    return positions.get(position)
  }
  return (offset: number, bias: -1 | 0 | 1) => findSerializedPosition(doc, offset, serialize, bias, probe)?.position
}

/** Keep the editor's range only when the native head still addresses the same unchanged text. */
export function retainClaudePromptSelectionAnchor(snapshot: ClaudePromptDocument, selection: Selection, rewrite: ClaudePromptRewrite, serialize: ClaudePromptSerializer): number | undefined {
  if (!(selection instanceof TextSelection) || selection.empty) return
  const anchor = captureClaudePromptDocument(snapshot.doc, selection.anchor, serialize)?.cursor
  const head = captureClaudePromptDocument(rewrite.doc, rewrite.position, serialize, rewrite.storedMarks)
  if (anchor === undefined || anchor === snapshot.cursor || !head) return
  const start = Math.min(anchor, snapshot.cursor), end = Math.max(anchor, snapshot.cursor)
  const changes = diffChars(snapshot.text, head.text, { timeout: 100 })
  if (!changes) return
  let before = 0, after = 0
  for (const change of changes) {
    const length = change.value.length
    if (!change.added && !change.removed && before <= start && end <= before + length
      && after + snapshot.cursor - before === head.cursor) {
      const mapped = findClaudePromptPosition(rewrite.doc, after + anchor - before, serialize)
      if (mapped === undefined || mapped === rewrite.position) return
      const oldText = snapshot.doc.textBetween(selection.from, selection.to, '\n')
      const newText = rewrite.doc.textBetween(Math.min(mapped, rewrite.position), Math.max(mapped, rewrite.position), '\n')
      if (oldText === newText) return mapped
      return
    }
    if (!change.added) before += length
    if (!change.removed) after += length
  }
}

function samePromptStructure(left: ProseMirrorNode, right: ProseMirrorNode): boolean {
  if (left.type !== right.type || left.childCount !== right.childCount) return false
  for (let index = 0; index < left.childCount; index++) {
    if (!samePromptStructure(left.child(index), right.child(index))) return false
  }
  return true
}

/** Keep original nodes/marks and reference attributes when the native rewrite is representable. */
function rewriteClaudePromptText(snapshot: ClaudePromptDocument, frame: ClaudePromptFrame, serialize: ClaudePromptSerializer, parse?: (text: string) => ProseMirrorNode): ClaudePromptRewrite | undefined {
  if (!Number.isInteger(frame.cursor) || frame.cursor < 0 || frame.cursor > frame.text.length) return
  const original = snapshot.text
  let start = frame.sourceInsertion ?? 0
  let end = start
  let replacementEnd = start + frame.text.length - original.length
  if (frame.sourceInsertion === undefined) {
    while (start < original.length && start < frame.text.length && original[start] === frame.text[start]) start++
    end = original.length
    replacementEnd = frame.text.length
    while (end > start && replacementEnd > start && original[end - 1] === frame.text[replacementEnd - 1]) { end--; replacementEnd-- }
  }
  let doc = snapshot.doc
  let sourceEdit: ClaudePromptRewrite['sourceEdit']
  if (original !== frame.text) {
    const from = findClaudePromptPosition(doc, start, serialize), to = findClaudePromptPosition(doc, end, serialize)
    if (from === undefined || to === undefined) return
    let atom = false
    doc.nodesBetween(from, to, node => { if (node.isAtom && !node.isText) atom = true })
    if (atom) return
    const replacement = frame.text.slice(start, replacementEnd)
    const resolvedFrom = doc.resolve(from), resolvedTo = doc.resolve(to)
    const slice = new Slice(replacement ? Fragment.from(doc.type.schema.text(replacement, resolvedFrom.marks())) : Fragment.empty, 0, 0)
    const step = new ReplaceStep(from, to, slice)
    const changed = step.apply(doc).doc
    if (!changed || serialize(changed) !== frame.text) return
    // A paragraph can serialize embedded newlines without escaping block syntax.
    // Keep literal soft breaks when the Markdown still has the same structure.
    if (parse && /[\r\n]/.test(replacement) && !resolvedFrom.parent.type.spec.code) {
      try { if (!samePromptStructure(changed, parse(frame.text))) return } catch { return }
    }
    // Keep the literal block's edit map so its reference offsets move with their tokens.
    if (resolvedFrom.parent === resolvedTo.parent && resolvedFrom.parent.type.name === 'claudePromptSource') sourceEdit = { before: doc, step }
    doc = changed
  }
  if (frame.cursor === snapshot.cursor && doc === snapshot.doc) return { doc, position: snapshot.position, sourceEdit }
  const caret = findSerializedPosition(doc, frame.cursor, serialize)
  return caret && { doc, position: caret.position, storedMarks: caret.marks, sourceEdit }
}


/** Project normalized source offsets; unchanged spans retain their exact UTF-16 distance. */
function normalizedClaudePromptOffsets(source: string, canonical: string, offsets: readonly number[], cursor: number) {
  // A pathological normalization must not block the editor indefinitely.
  const changes = diffChars(source, canonical, {timeout: 100})
  if (!changes) return
  const requested = [...new Set(offsets)].sort((a, b) => a - b), mapped = new Map<number, number>()
  let from = 0, to = 0, index = 0, canonicalCursor: number | undefined
  for (const change of changes) {
    if (change.added) { to += change.value.length; continue }
    const end = from + change.value.length
    // A fallback caret must have unchanged text on both sides. Paint can still
    // use the edge of a normalized-away delimiter.
    if (!change.removed && cursor > from && cursor < end) canonicalCursor = to + cursor - from
    while (index < requested.length && requested[index]! <= end) {
      const offset = requested[index++]!
      mapped.set(offset, to + (change.removed ? 0 : offset - from))
    }
    from = end
    if (!change.removed) to += change.value.length
  }
  return { offsets: mapped.size === requested.length ? mapped : undefined, cursor: canonicalCursor }
}

/** Propose remapping hidden marker offsets to the first visible list character. */
function listPaintBoundaries(source: string, offsets: readonly number[]): Map<number, number> | undefined {
  const requested = [...new Set(offsets)].sort((a, b) => a - b), boundaries = new Map<number, number>()
  let start = 0, index = 0, moved = false
  for (const line of source.split('\n')) {
    const end = start + line.length
    if (index < requested.length && requested[index]! <= end) {
      const marker = /^(?: {0,3}>[ \t]?)* *(?:[*+-]|[0-9]{1,9}[.)])[ \t]+(?=\S)/.exec(line)
      const visibleStart = start + (marker?.[0].length ?? 0)
      while (index < requested.length && requested[index]! <= end) {
        const offset = requested[index++]!, visible = Math.max(offset, visibleStart)
        moved ||= visible !== offset
        boundaries.set(offset, visible)
      }
    }
    if (index === requested.length) break
    start = end + 1
  }
  if (moved && boundaries.size === requested.length) return boundaries
}

function isListContentStart(doc: ProseMirrorNode, position: number) {
  const at = doc.resolve(position)
  if (at.depth < 2 || at.parent.type.name !== 'paragraph' || at.parentOffset !== 0 || at.index(at.depth - 1) !== 0) return false
  const item = at.node(at.depth - 1).type.name
  return item === 'listItem' || item === 'taskItem'
}

/** Apply native Markdown structure through the editor schema while retaining unchanged atom attributes. */
export function rewriteClaudePromptDocument(snapshot: ClaudePromptDocument, frame: ClaudePromptFrame, serialize: ClaudePromptSerializer, parse?: (text: string) => ProseMirrorNode, offsets: readonly number[] = []): ClaudePromptRewrite | undefined {
  const textOnly = rewriteClaudePromptText(snapshot, frame, serialize, parse)
  if (textOnly || frame.sourceInsertion !== undefined || !parse || !Number.isInteger(frame.cursor) || frame.cursor < 0 || frame.cursor > frame.text.length) return textOnly
  try {
    const originalAtoms = new Map<string, ProseMirrorNode[]>()
    let unmappable = false
    const token = (doc: ProseMirrorNode, node: ProseMirrorNode, position: number): string | undefined => {
      const start = captureClaudePromptDocument(doc, position, serialize), end = captureClaudePromptDocument(doc, position + node.nodeSize, serialize)
      return start && end && end.cursor > start.cursor ? start.text.slice(start.cursor, end.cursor) : undefined
    }
    snapshot.doc.descendants((node, position) => {
      if (!node.isAtom || node.isText) return
      const text = token(snapshot.doc, node, position)
      if (!text) { unmappable = true; return false }
      const atoms = originalAtoms.get(text) ?? []; atoms.push(node); originalAtoms.set(text, atoms)
      return false
    })
    if (unmappable) return
    const parsed = parse(frame.text)
    // Parse all requested source boundaries together, avoiding a parse per decoration.
    const canonicalText = serialize(parsed), canonicalSource = canonicalText === frame.text
    const requested = [...new Set([frame.cursor, ...offsets])].sort((a, b) => a - b)
    if (requested.some(offset => !Number.isInteger(offset) || offset < 0 || offset > frame.text.length)) return
    const locate = (requested: readonly number[]) => {
      let prefix = '\uE000apackNativeOffset'
      while (frame.text.includes(prefix)) prefix += '\uE002'
      const markers = requested.map((offset, index) => ({ offset, marker: prefix + index + '\uE001' }))
      const parts: string[] = []; let previous = 0
      for (const { offset, marker } of markers) { parts.push(frame.text.slice(previous, offset), marker); previous = offset }
      parts.push(frame.text.slice(previous))
      const marked = parse(parts.join(''))
      const found: { index: number; position: number; length: number; marks: readonly Mark[] }[] = []
      const pattern = new RegExp(prefix + '(\\d+)\uE001', 'g')
      marked.descendants((node, position) => {
        if (!node.isText) return
        for (const match of node.text!.matchAll(pattern)) found.push({ index: Number(match[1]), position: position + match.index!, length: match[0].length, marks: node.marks })
      })
      if (found.length !== markers.length || new Set(found.map(value => value.index)).size !== markers.length || found.some(value => !markers[value.index])) return
      found.sort((a, b) => a.position - b.position)
      const sourcePositions = new Map<number, number>(); let removed = 0, markerMarks: readonly Mark[] = []
      for (const value of found) {
        const offset = markers[value.index]!.offset
        sourcePositions.set(offset, value.position - removed); removed += value.length
        if (offset === frame.cursor) markerMarks = value.marks
      }
      const clean = (node: ProseMirrorNode): ProseMirrorNode | undefined => {
        if (node.isText) { const text = node.text!.replace(pattern, ''); return text ? node.type.schema.text(text, node.marks) : undefined }
        const children: ProseMirrorNode[] = []
        node.forEach(child => { const next = clean(child); if (next) children.push(next) })
        return node.copy(Fragment.from(children))
      }
      const doc = clean(marked)!
      // Source boundaries must not change Markdown interpretation or atom identity.
      if (!doc.eq(parsed)) return
      return {doc, sourcePositions, markerMarks}
    }
    const locateSerializedCaret = (cursor: number) => {
      const caret = findSerializedPosition(parsed, cursor, serialize)
      if (caret) return { doc: parsed, sourcePositions: new Map([[frame.cursor, caret.position]]), markerMarks: caret.marks ?? parsed.resolve(caret.position).marks() }
    }
    let located = locate(requested), sourceOffsets: ReadonlyMap<number, number> | undefined
    const mappedCanonicalPaint = canonicalSource && located !== undefined
    // Hidden syntax can spoil the batch without invalidating the caret. Leave its
    // paint to the existing inward projection on the unchanged canonical text.
    if (!located && canonicalSource) {
      located = (requested.length > 1 ? locate([frame.cursor]) : undefined) ?? locateSerializedCaret(frame.cursor)
    }
    if (!located && !canonicalSource && offsets.length) {
      // A global diff is quadratic across many normalized list markers. Probe the visible
      // list boundaries directly, then verify the marked parse preserves the entire document.
      const boundaries = listPaintBoundaries(frame.text, offsets)
      if (boundaries) {
        const locateListPaint = () => locate([...new Set([frame.cursor, ...boundaries.values()])].sort((a, b) => a - b))
        const proposed = locateListPaint()
        const literal = proposed ? [...boundaries].filter(([offset, visible]) => offset !== visible
          && !isListContentStart(proposed.doc, proposed.sourcePositions.get(visible)!)) : []
        // Numbered code and list-item continuation text can look like markers.
        for (const [offset] of literal) boundaries.set(offset, offset)
        const candidate = literal.length ? locateListPaint() : proposed
        if (candidate) {
          const sourcePositions = new Map([[frame.cursor, candidate.sourcePositions.get(frame.cursor)!]])
          for (const [offset, visible] of boundaries) {
            if (offset !== frame.cursor) sourcePositions.set(offset, candidate.sourcePositions.get(visible)!)
          }
          located = { ...candidate, sourcePositions }
        }
      }
    }
    if (!located && !canonicalSource) {
      // Paint can touch hidden delimiters even when the caret is representable.
      // When the marker also disrupts the caret, require an unchanged source run
      // and an exact serialized position in the unmodified parsed document.
      if (offsets.length) located = locate([frame.cursor])
      const normalized = normalizedClaudePromptOffsets(frame.text, canonicalText, offsets, frame.cursor)
      sourceOffsets = normalized?.offsets
      if (!located && normalized?.cursor !== undefined) located = locateSerializedCaret(normalized.cursor)
      // A Setext underline is the end of the source but has no visible caret.
      // The parsed heading proves that the same draft ends at its title in canonical Markdown.
      if (!located && frame.cursor === frame.text.length && parsed.lastChild?.type.name === 'heading'
        && /\n {0,3}(?:=+|-+)[ \t]*$/.test(frame.text)) {
        located = locateSerializedCaret(canonicalText.length)
      }
    }
    if (!located) return
    let {doc} = located
    const {sourcePositions, markerMarks} = located
    const markerPosition = sourcePositions.get(frame.cursor)
    if (markerPosition === undefined) return
    const replacements = new Map<number, ProseMirrorNode>(), used = new Map<string, number>()
    doc.descendants((node, position) => {
      if (!node.isAtom || node.isText) return
      const text = token(doc, node, position), originals = text ? originalAtoms.get(text) : undefined
      if (originals) {
        const index = used.get(text!) ?? 0, original = originals[index]
        if (!original || original.type !== node.type) { unmappable = true; return false }
        replacements.set(position, node.type.create(original.attrs, node.content, node.marks)); used.set(text!, index + 1)
      }
      return false
    })
    if (unmappable || [...originalAtoms].some(([text, atoms]) => used.get(text) !== atoms.length)) return
    const restore = (node: ProseMirrorNode, start: number): ProseMirrorNode => {
      const replacement = replacements.get(start)
      if (replacement) return replacement
      if (!node.childCount) return node
      const children: ProseMirrorNode[] = []
      node.forEach((child, offset) => children.push(restore(child, start + offset + (node.type.name === 'doc' ? 0 : 1))))
      return node.copy(Fragment.from(children))
    }
    doc = restore(doc, 0)
    const canonical = captureClaudePromptDocument(doc, markerPosition, serialize, markerMarks)
    if (!canonical) return
    return {
      doc, position: markerPosition, storedMarks: markerMarks,
      normalized: canonical.text !== frame.text || canonical.cursor !== frame.cursor,
      sourcePositions: canonicalSource && !mappedCanonicalPaint ? undefined : sourcePositions,
      sourceOffsets,
    }
  } catch { return }
}
