import {createApp, h, nextTick, ref} from 'vue'
import NativeStatusText from '#extensions/blocks/display/NativeStatusText.vue'
import {openProgramLink} from '#extensions/terminal/pool.ts'
import { parseClaudeStatus } from '#extensions/blocks/display/native-status-text.ts'
it('retains multiline text and carries colors and emphasis across lines until reset', () => {
  const spans = parseClaudeStatus('\x1b[31;1mMain\nSecond\x1b[0m normal')
  expect(spans).toEqual([{ text: 'Main\nSecond', style: { color: '#f87171', fontWeight: '600' } }, { text: ' normal', style: {} }])
})
it('supports indexed and truecolor native status without accepting invalid color values', () => {
  expect(parseClaudeStatus('\x1b[38;5;196mRed\x1b[48;2;1;2;3mBG')).toEqual([
    { text: 'Red', style: { color: 'rgb(255, 0, 0)' } }, { text: 'BG', style: { color: 'rgb(255, 0, 0)', backgroundColor: 'rgb(1, 2, 3)' } },
  ])
  expect(parseClaudeStatus('\x1b[38;2;999;2;3mPlain')).toEqual([{ text: 'Plain', style: {} }])
})
it('paints grouped RGB and indexed ANSI colors without consuming the next style', () => {
  expect(parseClaudeStatus('\x1b[38:2::135:211:103;48:5:24;1mReview\x1b[39;48:2:0:4:6:8;22m notes\x1b[0m now')).toEqual([
    { text: 'Review', style: { fontWeight: '600', color: 'rgb(135, 211, 103)', backgroundColor: 'rgb(0, 95, 135)' } },
    { text: ' notes', style: { backgroundColor: 'rgb(4, 6, 8)' } },
    { text: ' now', style: {} },
  ])
  expect(parseClaudeStatus('\x1b[38:2::999:1:3;48:5:256;31mRed\x1b[58;5;1m plain red')).toEqual([
    { text: 'Red', style: { color: '#f87171' } },
    { text: ' plain red', style: { color: '#f87171' } },
  ])
})

it('removes terminal commands and OSC links while leaving markup as inert text', () => {
  const spans = parseClaudeStatus('\x1b[2J\x1b]8;;javascript:alert(1)\x07<img onerror="bad()">\x1b]8;;\x1b\\\x00\x07')
  expect(spans).toEqual([{ text: '<img onerror="bad()">', style: {} }])
  expect(parseClaudeStatus('visible\x1b]52;c;clipboard')).toEqual([{ text: 'visible', style: {} }])
})

it('retains both text decorations across lines and clears each independently', () => {
  const spans = parseClaudeStatus('\x1b[4;9mReview\nMigration\x1b[24m deferred\x1b[4m soon\x1b[29m now\x1b[0m complete')
  expect(spans).toEqual([
    { text: 'Review\nMigration', style: { textDecoration: 'underline line-through' } },
    { text: ' deferred', style: { textDecoration: 'line-through' } },
    { text: ' soon', style: { textDecoration: 'underline line-through' } },
    { text: ' now', style: { textDecoration: 'underline' } },
    { text: ' complete', style: {} },
  ])
})

vi.mock('#extensions/terminal/pool.ts', () => ({ openProgramLink: vi.fn() }))

it('opens only the current web link from opted-in status text through terminal policy', async () => {
  const osc = (href: string, label: string) => '\x1b]8;;' + href + '\x07' + label + '\x1b]8;;\x1b\\'
  const url = 'https://example.test/release'
  const enabled = ref(false)
  const text = ref('\x1b[31m' + osc(url, 'Release notes') + '\x1b[0m\n'
    + osc('file:///private/example', 'Local file') + ' ' + osc('javascript:alert(1)', 'Unsafe link'))
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({ setup: () => () => h(NativeStatusText, { text: text.value, terminalLinks: enabled.value }) })
  const open = vi.mocked(openProgramLink)
  try {
    app.mount(root)
    expect(root.textContent).toBe('Release notes\nLocal file Unsafe link')
    expect(root.querySelector('a')).toBeNull()
    enabled.value = true
    await nextTick()
    const original = root.querySelector<HTMLAnchorElement>('a')!
    expect([...root.querySelectorAll('a')].map(anchor => anchor.href)).toEqual([url])
    expect(original.style.color).toBe('rgb(248, 113, 113)')
    original.click()
    original.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }))
    expect(open.mock.calls).toEqual([[url], [url]])

    const replacement = 'https://example.test/revised'
    text.value = osc(replacement, 'Release notes')
    await nextTick()
    expect(original.isConnected).toBe(false)
    const current = root.querySelector<HTMLAnchorElement>('a')!
    expect(current.href).toBe(replacement)
    current.click()
    expect(open).toHaveBeenLastCalledWith(replacement)
    text.value = 'Status updated'
    await nextTick()
    expect(root.querySelector('a')).toBeNull()
  } finally { app.unmount(); root.remove(); open.mockClear() }
})


it('keeps one focusable link across ANSI styles and separates consecutive links to the same address', async () => {
  const url = 'https://example.test/release'
  const link = (label: string) => `\x1b]8;;${url}\x07${label}\x1b]8;;\x07`
  const text = ref(link('Release \x1b[31mnotes\x1b[0m') + link('Review'))
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({ setup: () => () => h(NativeStatusText, { text: text.value, terminalLinks: true }) })
  const open = vi.mocked(openProgramLink)
  try {
    app.mount(root)
    const links = [...root.querySelectorAll('a')]
    expect(links.map(anchor => anchor.textContent)).toEqual(['Release notes', 'Review'])
    expect(links[0]?.querySelectorAll('span')?.[1]?.style.color).toBe('rgb(248, 113, 113)')
    links[0]!.focus()
    text.value = link('Release \x1b[1mnotes\x1b[0m') + link('Review')
    await nextTick()
    expect(document.activeElement).toBe(links[0])
    links[0]!.click()
    expect(open.mock.calls).toEqual([[url]])
  } finally { app.unmount(); root.remove(); open.mockClear() }
})
