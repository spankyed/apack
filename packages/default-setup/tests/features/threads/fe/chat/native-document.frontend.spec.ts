import { createApp, h } from 'vue'
import { openLink } from '@apackdev/sdk/fe'
import NativeUiDocument from '#features/threads/fe/chat/NativeUiDocument.vue'

vi.mock('@apackdev/sdk/fe', async importOriginal => ({
  ...await importOriginal<typeof import('@apackdev/sdk/fe')>(),
  openLink: vi.fn(),
}))
vi.mock('@apackdev/ui/components/tiptap/TiptapEditor', async () => {
  const { h } = await import('vue')
  return { default: {
    props: ['openViewerLink'],
    setup(props: { openViewerLink: (href: string) => void }) {
      const href = 'https://example.com/native'
      return () => h('a', { href, onClick: (event: MouseEvent) => {
        event.preventDefault()
        props.openViewerLink(href)
      } }, h('span', 'Open the release notes'))
    },
  } }
})
afterEach(() => vi.clearAllMocks())
it('draws original Code ANSI as inert spans while keeping original source separate', () => {
  const root = document.createElement('div'); document.body.append(root)
  const app = createApp({ render: () => h(NativeUiDocument, { node: { kind: 'code', source: 'original source', nativeAnsi: '\x1b[38;2;1;2;3m<script>drawn</script>\x1b[39m\nnext', color: '#abcdef', format: 'diff', wrap: 'wrap' } }) }); app.mount(root)
  try {
    expect(root.querySelector('script')).toBeNull()
    expect(root.querySelector('pre')?.textContent).toBe('<script>drawn</script>\nnext')
    expect((root.querySelector('pre span') as HTMLElement).style.color).toBe('rgb(1, 2, 3)')
    expect(root.querySelector('[data-native-code-ansi]')).not.toBeNull()
    expect(root.querySelector('.native-diff')).toBeNull()
  } finally { app.unmount(); root.remove() }
})

it('keeps native Markdown links scoped to the original callback and rejects unsafe hyperlink schemes', () => {
  const root = document.createElement('div'); document.body.append(root)
  const press = vi.fn(), href = 'https://example.com/native'
  const nativeAnsi = '\x1b[1mHeading\x1b[22m\n\x1b]8;id=native;' + href + '\x07\x1b[31m<script>link</script>\x1b]8;;\x07\x1b[39m\n\x1b]8;;javascript:alert(1)\x07unsafe\x1b]8;;\x07'
  const app = createApp({ render: () => h(NativeUiDocument, { node: { kind: 'markdown', text: 'original Markdown', nativeAnsi, dim: false, actionId: 'original-action', pressableLinks: [href] }, onPress: press }) }); app.mount(root)
  try {
    expect(root.querySelector('script')).toBeNull()
    expect(root.querySelectorAll('a')).toHaveLength(1)
    expect(root.querySelector('a')?.textContent).toBe('<script>link</script>')
    expect((root.querySelector('a') as HTMLElement).style.color).toBe('rgb(248, 113, 113)')
    root.querySelector('a')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    expect(press).toHaveBeenCalledWith('original-action', href)
    expect(root.textContent).toContain('unsafe')
    expect(root.querySelector('.ProseMirror')).toBeNull()
  } finally { app.unmount(); root.remove() }
})

it.each(['original', 'source'])('routes Markdown middle-click to the app browser in the %s renderer', drawing => {
  const root = document.createElement('div')
  document.body.append(root)
  const press = vi.fn()
  const href = 'https://example.com/native'
  const text = '[Open the release notes](' + href + ')'
  const nativeAnsi = drawing === 'original' ? '\x1b]8;;' + href + '\x07Open the release notes\x1b]8;;\x07' : undefined
  const app = createApp({ render: () => h(NativeUiDocument, {
    node: { kind: 'markdown', text, nativeAnsi, dim: false, actionId: 'original-action', pressableLinks: [href] },
    onPress: press,
  }) })
  app.mount(root)
  try {
    const anchor = root.querySelector('a')!
    const middleClick = new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true })
    anchor.dispatchEvent(middleClick)
    expect(middleClick.defaultPrevented).toBe(true)
    expect(openLink).toHaveBeenCalledExactlyOnceWith(href)
    expect(press).not.toHaveBeenCalled()

    const rightClick = new MouseEvent('auxclick', { button: 2, bubbles: true, cancelable: true })
    anchor.dispatchEvent(rightClick)
    expect(rightClick.defaultPrevented).toBe(false)
    expect(openLink).toHaveBeenCalledTimes(1)

    anchor.click()
    expect(press).toHaveBeenCalledExactlyOnceWith('original-action', href)
  } finally {
    app.unmount()
    root.remove()
  }
})
