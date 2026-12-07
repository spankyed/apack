import { createApp, h, nextTick, ref, type App } from 'vue'
import ToolActivityBlock from '#extensions/blocks/display/ToolActivityBlock.vue'
vi.mock('#generated/events.ts', () => ({ sendToSurface: vi.fn() }))
vi.mock('@apackdev/ui/components/JsonHoverPopup', () => ({ default: { inheritAttrs: false, setup: (_: unknown, { slots }: { slots: { default?: () => unknown } }) => () => slots.default?.() } }))
let app: App | undefined
afterEach(() => { app?.unmount(); document.body.replaceChildren() })
it('retains Agent status focus while native completion text refreshes', async () => {
  const agent = ref({ id: 'agent-a', name: 'Worker', status: 'running', statusText: 'Working' } as { id: string; name: string; status: 'running' | 'completed'; statusText?: string })
  const root = document.createElement('div'); document.body.append(root)
  app = createApp({ setup: () => () => h(ToolActivityBlock, { label: 'Native tools', state: 'done', defaultOpen: true, entries: [{ id: 'tool-a', tool: 'Agent', summary: 'Work', status: 'ok', nativeAgent: agent.value }] }) })
  app.mount(root); await nextTick()
  root.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')?.click(); await nextTick()
  const viewport = root.querySelector<HTMLElement>('[data-testid="native-agent-status-text"]')!
  expect(viewport, root.innerHTML).not.toBeNull()
  viewport.focus(); expect(document.activeElement).toBe(viewport)
  agent.value = { id: 'agent-a', name: 'Worker', status: 'completed' }; await nextTick()
  expect(root.querySelector('[data-testid="native-agent-status-text"]')).toBe(viewport)
  expect(document.activeElement).toBe(viewport); expect(viewport.tabIndex).toBe(-1)
  agent.value.statusText = 'Completed'; await nextTick()
  expect(viewport.textContent).toBe('Completed'); expect(viewport.tabIndex).toBe(0)
  expect(document.activeElement).toBe(viewport)
})

it('keeps keyboard reading with the addressed Agent when a native caption link changes', async () => {
  const caption = (href: string, label: string) => `\x1b]8;;${href}\x07${label}\x1b]8;;\x07`
  const firstUrl = 'https://example.test/draft'
  const nextUrl = 'https://example.test/checklist'
  const agent = ref({
    id: 'agent-a', name: 'Review worker', status: 'running',
    statusText: caption(firstUrl, 'Draft'),
  } as { id: string; name: string; status: 'running' | 'completed'; statusText?: string })
  const root = document.createElement('div')
  document.body.append(root)
  app = createApp({
    render: () => h(ToolActivityBlock, {
      label: 'Native tools', state: 'done', defaultOpen: true,
      entries: [{ id: 'tool-a', tool: 'Agent', summary: 'Review', status: 'ok', nativeAgent: agent.value }],
    }),
  })
  app.mount(root)
  await nextTick()
  root.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')?.click()
  await nextTick()
  const viewport = root.querySelector<HTMLElement>('[data-testid="native-agent-status-text"]')!
  const link = viewport.querySelector('a')!
  const windowFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  try {
    link.focus()
    agent.value.statusText = caption(firstUrl, 'Updated draft')
    await nextTick()
    expect(document.activeElement).toBe(link)

    agent.value.statusText = caption(nextUrl, 'Checklist')
    await nextTick()
    expect(link.isConnected).toBe(false)
    expect(document.activeElement).toBe(viewport)

    viewport.querySelector('a')!.focus()
    agent.value = { ...agent.value, status: 'completed', statusText: undefined }
    await nextTick()
    expect(document.activeElement).toBe(viewport)
    expect(viewport.tabIndex).toBe(-1)

    agent.value.statusText = caption(nextUrl, 'Checklist')
    await nextTick()
    const previous = viewport.querySelector('a')!
    previous.focus()
    agent.value = { ...agent.value, id: 'agent-b' }
    await nextTick()
    const fresh = root.querySelector<HTMLElement>('[data-testid="native-agent-status-text"]')!
    expect(previous.isConnected).toBe(false)
    expect(document.activeElement).not.toBe(fresh)
    expect(document.activeElement).not.toBe(fresh.querySelector('a'))
  } finally {
    windowFocus.mockRestore()
  }
})
