import { mkdtemp, writeFile, appendFile, rm } from 'node:fs/promises'
import { projectClaudeTerminalHistory } from '#features/threads/be/claude-terminal-history.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClaudeNativeJournalReader, type ClaudeNativeJournalEntry, type ClaudeNativeJournalBatch } from '#features/code/be/services/claude-code/terminal-journal.ts'
const session = '11111111-1111-1111-1111-111111111111'
let directory: string
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'native-journal-')) })
afterEach(async () => { await rm(directory, { recursive: true, force: true }) })
it('waits for complete UTF-8 rows and reads only newly appended native session records', async () => {
  const path = join(directory, session + '.jsonl'), read = createClaudeNativeJournalReader(), scope = [{ sessionId: session, path }]
  const bytes = Buffer.from(JSON.stringify({ sessionId: session, type: 'user', text: '中🙂' }) + '\n')
  const at = bytes.indexOf(Buffer.from('🙂')) + 2
  await writeFile(path, bytes.subarray(0, at)); expect((await read(scope)).entries).toEqual([])
  await appendFile(path, bytes.subarray(at)); expect((await read(scope)).entries).toEqual([{ sessionId: session, row: { sessionId: session, type: 'user', text: '中🙂' } }])
  expect((await read(scope)).entries).toEqual([])
  await appendFile(path, JSON.stringify({ sessionId: 'foreign', text: 'ignored' }) + '\n')
  expect((await read(scope)).entries).toEqual([])
})
it('handles native truncation and refuses paths not matching the native session identity', async () => {
  const path = join(directory, session + '.jsonl'), read = createClaudeNativeJournalReader(), scope = [{ sessionId: session, path }]
  await writeFile(path, JSON.stringify({ sessionId: session, text: 'long original row' }) + '\n'); await read(scope)
  await writeFile(path, JSON.stringify({ sessionId: session, text: 'new' }) + '\n')
  expect((await read(scope)).entries[0]?.row.text).toBe('new')
  await expect(read([{ sessionId: session, path: join(directory, 'other.jsonl') }])).rejects.toThrow('identity')
})
it('drains transcripts larger than one batch without losing a row spanning batch boundaries', async () => {
  const path = join(directory, session + '.jsonl'), read = createClaudeNativeJournalReader(), scope = [{ sessionId: session, path }]
  const row = (text: string) => JSON.stringify({ sessionId: session, text }) + '\n'
  await writeFile(path, row('before') + row('🙂'.repeat(600000)) + row('after'))
  const first = await read(scope, { final: true })
  expect(first.pending).toBe(true); expect(first.problems).toEqual([])
  expect(first.entries.map(entry => entry.row.text)).toEqual(['before'])
  const last = await read(scope, { final: true })
  expect(last.pending).toBe(false); expect(last.problems).toEqual([])
  expect(last.entries.map(entry => entry.row.text)).toEqual(['🙂'.repeat(600000), 'after'])
  expect((await read(scope, { final: true })).entries).toEqual([])
})
it('keeps valid neighboring rows and sticky damage warnings after malformed JSON and non-object rows', async () => {
  const path = join(directory, session + '.jsonl'), read = createClaudeNativeJournalReader(), scope = [{ sessionId: session, path }]
  const row = (text: string) => JSON.stringify({ sessionId: session, text }) + '\n'
  await writeFile(path, row('before') + '{broken\n[]\n' + row('after'))
  const batch = await read(scope)
  expect(batch.entries.map(entry => entry.row.text)).toEqual(['before', 'after'])
  expect(batch.problems).toEqual(['Native transcript contains invalid JSON', 'Native transcript row is not an object'])
  expect((await read(scope)).problems).toEqual(batch.problems)
  await appendFile(path, row('later'))
  expect((await read(scope)).entries.map(entry => entry.row.text)).toEqual(['later'])
  await writeFile(path, row('replaced'))
  expect((await read(scope)).problems).toEqual([])
})
it('bounds oversized row memory, skips through its newline, and preserves subsequent records', async () => {
  const path = join(directory, session + '.jsonl'), read = createClaudeNativeJournalReader(), scope = [{ sessionId: session, path }]
  await writeFile(path, 'x'.repeat(32 * 1024 * 1024 + 1) + '\n' + JSON.stringify({ sessionId: session, text: 'after oversized row' }) + '\n')
  const entries: ClaudeNativeJournalEntry[] = []; let batch: ClaudeNativeJournalBatch
  do { batch = await read(scope, { final: true }); entries.push(...batch.entries) } while (batch.pending)
  expect(entries.map(entry => entry.row.text)).toEqual(['after oversized row'])
  expect(batch.problems).toEqual(['Native transcript row exceeds the mirror limit'])
  expect((await read(scope)).entries).toEqual([])
})
it('reports a truncated trailing row only after process exit', async () => {
  const path = join(directory, session + '.jsonl'), read = createClaudeNativeJournalReader(), scope = [{ sessionId: session, path }]
  await writeFile(path, '{"sessionId":')
  expect((await read(scope)).problems).toEqual([])
  expect((await read(scope, { final: true })).problems).toEqual(['Native transcript ended with an incomplete row'])
})
it('restarts when a transcript is rewritten and regrows beyond its prior cursor', async () => {
  const path = join(directory, session + '.jsonl'), read = createClaudeNativeJournalReader(), scope = [{ sessionId: session, path }]
  const row = (text: string) => JSON.stringify({ sessionId: session, text }) + '\n'
  const before = row('old first') + row('old second')
  await writeFile(path, before); await read(scope)
  await writeFile(path, row('replacement with a different row boundary') + row('new continuation '.repeat(40)))
  const batch = await read(scope)
  expect(batch.problems).toEqual([])
  expect(batch.entries.map(entry => entry.row.text)).toEqual(['replacement with a different row boundary', 'new continuation '.repeat(40)])
  expect((await read(scope)).entries).toEqual([])
})
it('drops partial UTF-8 bytes from a replaced native transcript before reading its continuation', async () => {
  const path = join(directory, session + '.jsonl'), read = createClaudeNativeJournalReader(), scope = [{ sessionId: session, path }]
  const original = Buffer.from(JSON.stringify({ sessionId: session, text: 'original 🙂' }) + '\n')
  await writeFile(path, original.subarray(0, original.indexOf(Buffer.from('🙂')) + 2)); await read(scope)
  const text = 'replacement 中🙂 '.repeat(30)
  await writeFile(path, JSON.stringify({ sessionId: session, text }) + '\n')
  const batch = await read(scope)
  expect(batch.problems).toEqual([]); expect(batch.entries.map(entry => entry.row.text)).toEqual([text])
})

it('projects a linked skill invocation once per UUID and preserves human markup without its companion', async () => {
  const path = join(directory, session + '.jsonl'), read = createClaudeNativeJournalReader(), scope = [{ sessionId: session, path }]
  const uuid = '22222222-2222-2222-2222-222222222222'
  const promptId = '33333333-3333-3333-3333-333333333333'
  const content = '<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>Use &lt; literally\nwith <tags></command-args>'
  const human = { sessionId: session, uuid, promptId, type: 'user', entrypoint: 'cli', isSidechain: false,
    origin: { kind: 'human' }, turnOrigin: 'human', message: { role: 'user', content } }
  const companion = { sessionId: session, uuid: '44444444-4444-4444-4444-444444444444', promptId, parentUuid: uuid,
    type: 'user', entrypoint: 'cli', isSidechain: false, isMeta: true, turnCompanion: true,
    message: { role: 'user', content: [{ type: 'text', text: 'Base directory for this skill: /project/.claude/skills/review\n\nModel instructions' }] } }
  const line = (row: typeof companion | typeof human) => JSON.stringify(row) + '\n'

  await writeFile(path, line(human))
  const [literal] = (await read(scope)).entries
  expect(projectClaudeTerminalHistory(literal!)).toMatchObject({ uuid, text: content, sender: 'user' })

  await appendFile(path, line(companion))
  const amended = (await read(scope)).entries.flatMap(entry => projectClaudeTerminalHistory(entry) ?? [])
  const text = '/review Use &lt; literally\nwith <tags>'
  expect(amended).toEqual([expect.objectContaining({ uuid, text, sender: 'user', context: expect.objectContaining({
    claudeNativeUserMessage: { uuid, sessionId: session, text, origin: { kind: 'composer' } },
  }) })])
  expect((await read(scope)).entries).toEqual([])

  const reopened = createClaudeNativeJournalReader()
  expect((await reopened(scope)).entries.flatMap(entry => projectClaudeTerminalHistory(entry) ?? [])).toEqual(amended)

  for (const mismatch of [{ parentUuid: companion.uuid }, { promptId: uuid }, { isSidechain: true }, { turnCompanion: false }]) {
    await writeFile(path, line(human) + line({ ...companion, ...mismatch }))
    const replay = createClaudeNativeJournalReader()
    expect((await replay(scope)).entries.flatMap(entry => projectClaudeTerminalHistory(entry) ?? []))
      .toEqual([expect.objectContaining({ uuid, text: content })])
  }
})
