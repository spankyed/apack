import { createApp, h, reactive, nextTick, ref } from 'vue'
import NativePanePanel from '#features/threads/fe/chat/NativePanePanel.vue'
import type { ClaudeUiFocusEvent, ClaudeUiPanePresentation } from '#features/code/be/services/claude-code/ui-presentation.ts'

it('keeps native titles literal, exposes tabs/close, and preserves denied-close presentation', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const state = reactive<ClaudeUiPanePresentation>({ roster: { panes: [{ id: 'a', title: '<script>Review</script>', plugin: 'fixture', close_on_escape: true }, { id: 'b', title: 'Second', plugin: 'fixture' }], shown_id: 'a', focused_id: null, focus_requested_id: null }, body: { status: 'live', tree: { kind: 'text', text: 'Native pane body' } } })
  const operate = vi.fn(), returned = vi.fn(), root = document.createElement('div'); document.body.append(root)
  const app = createApp({ render: () => h(NativePanePanel, { panes: state, onOperate: operate, onReturnFocus: returned }) }); app.mount(root)
  try {
    expect(root.querySelector('script')).toBeNull()
    const tabs = root.querySelectorAll<HTMLButtonElement>('[role="tab"]')
    expect(tabs[0].getAttribute('aria-selected')).toBe('true'); tabs[1].click()
    expect(operate).toHaveBeenLastCalledWith({ kind: 'show', id: 'b' })
    root.querySelector<HTMLButtonElement>('button[aria-label^="Close"]')!.click()
    expect(operate).toHaveBeenLastCalledWith({ kind: 'close', id: 'a' })
    expect(root.textContent).toContain('Native pane body')
    root.querySelector('[role="tabpanel"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    expect(operate).toHaveBeenLastCalledWith({ kind: 'close', id: 'a' }); expect(returned).not.toHaveBeenCalled()
    state.roster.shown_id = 'b'; await nextTick()
    root.querySelector('[role="tabpanel"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    expect(operate).toHaveBeenLastCalledWith({ kind: 'focus', id: null }); expect(returned).toHaveBeenCalledOnce()
  } finally { app.unmount(); root.remove(); vi.unstubAllGlobals() }
})

it('lets a closed native Select pass Escape to its owning Pane', () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const panes: ClaudeUiPanePresentation = {
    roster: { panes: [{ id: 'review', title: 'Review', plugin: 'fixture', close_on_escape: true }], shown_id: 'review', focused_id: null, focus_requested_id: null },
    body: { status: 'live', tree: { kind: 'select', actionId: 'audience', focusId: 'focus-audience', revision: 0, autoFocus: false, options: [{ value: 'a', label: 'Audience' }] } },
  }
  const operate = vi.fn(), root = document.createElement('div')
  document.body.append(root)
  const app = createApp({ render: () => h(NativePanePanel, { panes, onOperate: operate }) })
  app.mount(root)
  try {
    const select = root.querySelector('[role="combobox"]')!
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    expect(operate).toHaveBeenCalledExactlyOnceWith({ kind: 'close', id: 'review' })
  } finally { app.unmount(); root.remove(); vi.unstubAllGlobals() }
})

it('resizes with keyboard bounds, keeps the user size across requests and reopen, and can restore the native request', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const state = reactive<ClaudeUiPanePresentation>({ roster: { panes: [{ id: 'a', title: 'Review', plugin: 'fixture', rows: 6 }], shown_id: 'a', focused_id: null, focus_requested_id: null }, body: { status: 'live', tree: { kind: 'text', text: 'Native pane body' } } })
  const preferred = ref<number>(), visible = ref(true), root = document.createElement('div'); document.body.append(root)
  const app = createApp({ render: () => visible.value ? h(NativePanePanel, { panes: state, preferredRows: preferred.value, onResize: (rows: number | undefined) => { preferred.value = rows } }) : null }); app.mount(root)
  const separator = () => root.querySelector<HTMLElement>('[role="separator"]')!
  const key = async (value: string) => { separator().dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true })); await nextTick() }
  try {
    await nextTick(); expect(separator().getAttribute('aria-valuenow')).toBe('6')
    await key('ArrowDown'); expect(preferred.value).toBe(7); expect(separator().getAttribute('aria-valuenow')).toBe('7')
    state.roster.panes[0].rows = 3; await nextTick(); expect(separator().getAttribute('aria-valuenow')).toBe('7')
    visible.value = false; await nextTick(); visible.value = true; await nextTick()
    expect(separator().getAttribute('aria-valuenow')).toBe('7')
    await key('End'); expect(preferred.value).toBe(Number(separator().getAttribute('aria-valuemax')))
    await key('Home'); expect(preferred.value).toBe(2)
    await key('ArrowUp'); expect(preferred.value).toBe(2)
    root.querySelector<HTMLButtonElement>('button[aria-label="Use requested pane height"]')!.click(); await nextTick()
    expect(preferred.value).toBeUndefined(); expect(separator().getAttribute('aria-valuenow')).toBe('3')
    expect(root.querySelector<HTMLElement>('[role="tabpanel"]')!.style.height).toBe('60px')
  } finally { app.unmount(); root.remove(); vi.unstubAllGlobals() }
})


it('fits the native pane above the draft and toolbar, and restores its requested size when space returns', async () => {
  const observers: (() => void)[] = []
  const measure = () => { for (const update of observers.slice()) update() }
  vi.stubGlobal('ResizeObserver', class {
    constructor(update: () => void) { observers.push(update) }
    observe() {}
    disconnect() {}
  })
  const panes: ClaudeUiPanePresentation = {
    roster: { panes: [{ id: 'diff', title: 'Diff', plugin: 'fixture', rows: 11 }], shown_id: 'diff', focused_id: null, focus_requested_id: null },
    body: { status: 'live', tree: { kind: 'text', text: 'Change summary' } },
  }
  const root = document.createElement('div')
  document.body.append(root)
  const resized = vi.fn()
  const app = createApp({ render: () => h('div', { style: { maxHeight: '260px' } }, [
    h(NativePanePanel, { panes, onResize: resized }),
    h('div', { 'data-testid': 'draft' }),
    h('div', { 'data-testid': 'toolbar' }),
  ]) })
  app.mount(root)
  try {
    const card = root.firstElementChild as HTMLElement
    const browserStyle = getComputedStyle
    let cardLimit = 260
    vi.stubGlobal('getComputedStyle', (element: Element) =>
      element === card ? { maxHeight: cardLimit + 'px' } : browserStyle(element))
    const pane = root.querySelector<HTMLElement>('[data-native-pane-panel]')!
    const body = root.querySelector<HTMLElement>('[role="tabpanel"]')!
    const separator = root.querySelector<HTMLElement>('[role="separator"]')!
    Object.defineProperties(card, { offsetHeight: { value: 260 }, clientHeight: { value: 258 } })
    Object.defineProperty(pane, 'offsetHeight', { value: 258 })
    Object.defineProperty(body, 'offsetHeight', { value: 220 })
    Object.defineProperty(root.querySelector('[data-testid="draft"]'), 'offsetHeight', { value: 80 })
    Object.defineProperty(root.querySelector('[data-testid="toolbar"]'), 'offsetHeight', { value: 40 })

    measure()
    await nextTick()
    expect(body.style.height).toBe('100px')
    expect(separator.getAttribute('aria-valuemax')).toBe('5')
    expect(separator.getAttribute('aria-valuenow')).toBe('5')

    cardLimit = 400
    measure()
    await nextTick()
    expect(body.style.height).toBe('220px')
    expect(separator.getAttribute('aria-valuenow')).toBe('11')
    expect(resized).not.toHaveBeenCalled()
  } finally { app.unmount(); root.remove(); vi.unstubAllGlobals() }
})


it('keeps focus revisions increasing when the same native Pane is reopened', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const panes: ClaudeUiPanePresentation = {
    roster: { panes: [{ id: 'review', title: 'Review', plugin: 'fixture' }], shown_id: 'review', focused_id: null, focus_requested_id: null },
    body: { status: 'live', tree: { kind: 'text', text: 'Native pane body' } },
  }
  const visible = ref(true), reports: ClaudeUiFocusEvent[] = []
  let lastRevision = 0
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({ render: () => visible.value ? h(NativePanePanel, {
    panes, initialFocusRevision: lastRevision,
    onFocusReport(event: ClaudeUiFocusEvent) { lastRevision = event.revision; reports.push(event) },
  }) : null })
  app.mount(root)
  const site = () => root.querySelector<HTMLElement>('[role="tabpanel"]')!
  try {
    site().focus()
    visible.value = false; await nextTick()
    visible.value = true; await nextTick()
    site().focus()
    expect(reports.filter(event => event.isHeld).map(({ paneId, revision }) => [paneId, revision])).toEqual([['review', 1], ['review', 2]])
  } finally { app.unmount(); root.remove(); vi.unstubAllGlobals() }
})
