import {createApp,h,nextTick,reactive,ref} from 'vue'
import NativeBackgroundSession from '#features/threads/fe/chat/NativeBackgroundSession.vue'
import type {ClaudeBackgroundSessionState} from '#features/threads/be/claude-terminal-views.ts'
vi.mock('@apackdev/sdk/fe',()=>({surfaceStorage:()=>({get:()=>undefined,set:()=>{}})}))
it('keeps composing ownership and its bounded layout when active session changes within the same job',async()=>{
 const continuation={sessionId:'parent',continuedInSessionId:'root',timestamp:'2026-11-05T00:00:00Z'}
 const state=reactive<ClaudeBackgroundSessionState>({...continuation,revision:1,operation:'refresh',status:'done',session:{id:'11111111',sessionId:'root',cwd:'/owned',state:'working',pid:119},desktop:{ownerId:'first',parentSessionId:'parent',sessionId:'root',jobSessionId:'root',jobId:'11111111',pid:119,processStart:'start'}})
 const composing=vi.fn(),attached=ref(false),root=document.createElement('div');document.body.append(root)
 const app=createApp({render:()=>h(NativeBackgroundSession,{continuation,state,canReply:true,attached:attached.value,onComposing:composing},{composer:()=>h('button','Child Send')})})
 try{
  app.mount(root);root.querySelector<HTMLButtonElement>('button[aria-label="Reply"]')!.click();await nextTick()
  expect(composing).toHaveBeenLastCalledWith(true)
  const editor = root.querySelector('.background-session__composer')
  attached.value=true;await nextTick()
  expect((editor as HTMLElement).style.display).toBe('none')
  expect(root.querySelector('button[aria-label="Reply"]')).toBeNull()
  expect(composing).toHaveBeenLastCalledWith(false)
  attached.value=false;await nextTick()
  expect(root.querySelector('.background-session__composer')).toBe(editor)
  expect((editor as HTMLElement).style.display).toBe('')
  state.desktop={...state.desktop!,ownerId:'second',sessionId:'fresh'};await nextTick()
  expect(root.querySelector('.background-session--composing')).not.toBeNull();expect(composing).toHaveBeenLastCalledWith(true)
  state.desktop={...state.desktop!,jobSessionId:'foreign'};await nextTick()
  expect(root.querySelector('.background-session--composing')).toBeNull();expect(composing).toHaveBeenLastCalledWith(false)
 }finally{app.unmount();root.remove()}
})

it.each(['/rewind', '/checkpoint', '/undo'])('opens the addressed terminal for %s in plain Reply', async command => {
  const continuation = { sessionId: 'parent', continuedInSessionId: 'root', timestamp: '2026-11-05T00:00:00Z' }
  const jobId = '11111111'
  const state: ClaudeBackgroundSessionState = {
    ...continuation, revision: 1, operation: 'refresh', status: 'done',
    session: { id: jobId, sessionId: 'root', cwd: '/owned', state: 'working', pid: 119 },
  }
  const onOpen = vi.fn(), onOperate = vi.fn(), attached = ref(false)
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({
    render: () => h(NativeBackgroundSession, { continuation, state, canReply: true, attached: attached.value, onOpen, onOperate }),
  })
  try {
    app.mount(root)
    root.querySelector<HTMLButtonElement>('button[aria-label="Reply"]')!.click()
    await nextTick()
    const field = root.querySelector('textarea')!
    const submit = root.querySelector<HTMLButtonElement>('button[type="submit"]')!
    function type(value: string) {
      field.value = value
      field.dispatchEvent(new Event('input', { bubbles: true }))
      return nextTick()
    }

    await type(` ${command} `)
    expect(submit.textContent).toBe('Open terminal')
    expect(root.textContent).toContain('Your draft stays here.')
    submit.click()
    await nextTick()
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(continuation, jobId, undefined)
    expect(onOperate).not.toHaveBeenCalled()

    attached.value = true
    await nextTick()
    expect(root.textContent).not.toContain('Your draft stays here.')
    attached.value = false
    await nextTick()
    expect(field.value).toBe(` ${command} `)

    await type(`Please explain ${command}`)
    expect(submit.textContent).toBe('Send message')
    submit.click()
    expect(onOperate).toHaveBeenCalledExactlyOnceWith(continuation, {
      operation: 'reply', id: jobId, pid: 119, text: `Please explain ${command}`,
    })
  } finally {
    app.unmount()
    root.remove()
  }
})

it('gives a plain reply the composing space and keeps its selection across disclosure', async () => {
  const continuation = { sessionId: 'parent', continuedInSessionId: 'root', timestamp: '2026-11-05T00:00:00Z' }
  const state = {
    ...continuation, revision: 1, operation: 'refresh', status: 'done',
    session: { id: '11111111', sessionId: 'root', cwd: '/owned', state: 'working', pid: 119 },
  } satisfies ClaudeBackgroundSessionState
  const composing = vi.fn()
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp(NativeBackgroundSession, { continuation, state, canReply: true, onComposing: composing })
  try {
    app.mount(root)
    const toggle = root.querySelector<HTMLButtonElement>('button[aria-label="Reply"]')!
    toggle.click()
    await nextTick()
    const editor = root.querySelector('textarea')!
    editor.value = 'Keep the child draft.'
    editor.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    editor.setSelectionRange(3, 12, 'backward')
    const feedback = () => editor.closest('form')?.querySelector('[role="status"]')?.textContent
    const transferImage = (type: 'paste' | 'drop', text = '') => {
      const event = new Event(type, { bubbles: true, cancelable: true })
      Object.defineProperty(event, type === 'paste' ? 'clipboardData' : 'dataTransfer', { value: {
        items: [{ kind: 'file', type: 'image/png' }], files: [], getData: () => text,
      } })
      editor.dispatchEvent(event)
      return event
    }
    for (const type of ['paste', 'drop'] as const) {
      expect(transferImage(type).defaultPrevented).toBe(true)
      await nextTick()
      expect(feedback()).toBe('Background messages send text only.')
      expect([editor.value, editor.selectionStart, editor.selectionEnd, editor.selectionDirection])
        .toEqual(['Keep the child draft.', 3, 12, 'backward'])
    }
    expect(transferImage('paste', 'Text portion').defaultPrevented).toBe(false)
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }))
    await nextTick()
    expect(feedback()).toBe('Background messages send text only.')
    expect(composing).toHaveBeenLastCalledWith(true)
    toggle.click()
    await nextTick()
    expect(composing).toHaveBeenLastCalledWith(false)
    expect(editor.closest('form')?.style.display).toBe('none')
    toggle.click()
    await nextTick()
    expect(composing).toHaveBeenLastCalledWith(true)
    expect(root.querySelector('textarea')).toBe(editor)
    expect(feedback()).toBeUndefined()
    expect([editor.value, editor.selectionStart, editor.selectionEnd, editor.selectionDirection])
      .toEqual(['Keep the child draft.', 3, 12, 'backward'])
  } finally {
    app.unmount()
    root.remove()
  }
})

it('interrupts the current response while retaining the separate worker Stop control',async()=>{
 const continuation={sessionId:'parent',continuedInSessionId:'root',timestamp:'2026-11-05T00:00:00Z'}
 const desktop={ownerId:'desktop',parentSessionId:'parent',sessionId:'root',jobSessionId:'root',jobId:'11111111',pid:119,processStart:'start'}
 const state=reactive<ClaudeBackgroundSessionState>({...continuation,revision:1,operation:'refresh',status:'done',session:{id:'11111111',sessionId:'root',cwd:'/owned',state:'working',pid:119},desktop,turn:{id:'one',cancelled:false}})
 const operate=vi.fn(),root=document.createElement('div');document.body.append(root)
 const app=createApp({render:()=>h(NativeBackgroundSession,{continuation,state,onOperate:operate})})
 try{
  app.mount(root);root.querySelector<HTMLButtonElement>('button[aria-label="Interrupt response"]')!.click()
  expect(operate).toHaveBeenLastCalledWith(continuation,{operation:'interrupt',target:desktop,turnId:'one'})
  state.turn={id:'one',cancelled:true};await nextTick()
  expect(root.querySelector('button[aria-label="Interrupt response"]')).toBeNull();expect(root.querySelector('button[aria-label="Stop background session"]')).not.toBeNull()
  state.turn={id:'two',cancelled:false};state.continuedInSessionId='replacement';await nextTick()
  expect(root.querySelector('button[aria-label="Interrupt response"]')).toBeNull()
 }finally{app.unmount();root.remove()}
})

it.each([
  { name:'the original reply', replacement:false, revision:2 },
  { name:'a replaced worker', replacement:true, revision:2 },
  { name:'a newer reply', replacement:false, revision:3 },
  { name:'a different active session in the same worker', replacement:'session', revision:2 },
])('settles a rich reply against $name', async ({ replacement, revision }) => {
  const continuation = { sessionId: 'parent', continuedInSessionId: 'root', timestamp: '2026-11-05T00:00:00Z' }
  const desktop = { ownerId: 'desktop', parentSessionId: 'parent', sessionId: 'root', jobSessionId: 'root', jobId: '11111111', pid: 119, processStart: 'start' }
  const state = reactive<ClaudeBackgroundSessionState>({
    ...continuation, revision: 1, operation: 'refresh', status: 'done',
    session: { id: '11111111', sessionId: 'root', cwd: '/owned', state: 'working', pid: 119 }, desktop,
  })
  const operate = vi.fn(), accepted = vi.fn(), rejected = vi.fn()
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({
    render: () => h(NativeBackgroundSession, { continuation, state, canReply: true, onOperate: operate }, {
      composer: ({ send }) => h('button', { onClick: () => void send('First reply').then(accepted,rejected) }, 'Child Send'),
    }),
  })
  try {
    app.mount(root)
    root.querySelector<HTMLButtonElement>('button[aria-label="Reply"]')!.click()
    await nextTick()
    const clickSend = () => Array.from(root.querySelectorAll('button')).find(button => button.textContent === 'Child Send')!.click()
    clickSend()
    expect(operate).toHaveBeenCalledExactlyOnceWith(continuation, { operation: 'reply', id: '11111111', pid: 119, text: 'First reply' })
    Object.assign(state, { revision: 2, operation: 'reply', status: 'pending' })
    await nextTick()
    expect(accepted).not.toHaveBeenCalled()
    if(replacement){
      if (replacement === 'session') state.desktop={...desktop,ownerId:'second',sessionId:'different-active'}
      else {
        state.session={...state.session!,pid:120}
        state.desktop={...desktop,pid:120,processStart:'replacement'}
      }
      await nextTick()
      await vi.waitFor(() => expect(rejected).toHaveBeenCalledOnce())
    }
    Object.assign(state,{revision,status:'done'})
    if(replacement || revision!==2){
      await vi.waitFor(() => expect(rejected).toHaveBeenCalledOnce())
      expect(accepted).not.toHaveBeenCalled()
      clickSend()
      expect(operate).toHaveBeenCalledTimes(2)
      Object.assign(state,{revision:revision+1,status:'done'})
    }
    await vi.waitFor(() => expect(accepted).toHaveBeenCalledExactlyOnceWith({ accepted: true }))
  } finally {
    app.unmount()
    root.remove()
  }
})

it.each([
  { name: 'unchanged text without a desktop owner', change: [], returnOwner: false, expected: '' },
  { name: 'unchanged text with a new lease for the same worker', change: [], returnOwner: true, expected: '' },
  { name: 'new text entered while replying', change: ['Next draft'], returnOwner: true, expected: 'Next draft' },
  { name: 'the same text retyped while replying', change: ['Next draft', 'First reply'], returnOwner: true, expected: 'First reply' },
])('settles a retired editor’s rich reply with $name', async ({change, returnOwner, expected}) => {
  const continuation = { sessionId: 'parent', continuedInSessionId: 'root', timestamp: '2026-11-05T00:00:00Z' }
  const desktop = { ownerId: 'first', parentSessionId: 'parent', sessionId: 'active', jobSessionId: 'root', jobId: '11111111', pid: 119, processStart: 'start' }
  const state = reactive<ClaudeBackgroundSessionState>({
    ...continuation, revision: 1, operation: 'refresh', status: 'done',
    session: { id: '11111111', sessionId: 'root', cwd: '/owned', state: 'working', pid: 119 }, desktop,
  })
  const onOperate = vi.fn(), accepted = vi.fn(), rejected = vi.fn()
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({
    render: () => h(NativeBackgroundSession, { continuation, state, canReply: true, onOperate }, {
      composer: ({ draft, updateDraft, send }) => h('div', [
        h('textarea', { value: draft, onInput: (event: Event) => updateDraft((event.target as HTMLTextAreaElement).value) }),
        h('button', { onClick: () => void send(draft).then(accepted, rejected) }, 'Child Send'),
      ]),
    }),
  })
  try {
    app.mount(root)
    root.querySelector<HTMLButtonElement>('button[aria-label="Reply"]')!.click()
    await nextTick()
    const originalEditor = root.querySelector('textarea')!
    async function type(text: string) {
      originalEditor.value = text
      originalEditor.dispatchEvent(new Event('input', { bubbles: true }))
      await nextTick()
    }

    await type('First reply')
    Array.from(root.querySelectorAll('button')).find(button => button.textContent === 'Child Send')!.click()
    expect(onOperate).toHaveBeenCalledExactlyOnceWith(continuation, {
      operation: 'reply', id: desktop.jobId, pid: desktop.pid, text: 'First reply',
    })
    Object.assign(state, { revision: 2, operation: 'reply', status: 'pending' })
    await nextTick()
    for (const text of change) await type(text)
    state.desktop = undefined
    await nextTick()
    expect(originalEditor.isConnected).toBe(false)
    if (returnOwner) {
      state.desktop = {...desktop, ownerId: 'second'}
      await nextTick()
    }
    state.status = 'done'
    await vi.waitFor(() => expect(accepted).toHaveBeenCalledExactlyOnceWith({ accepted: true }))
    expect(rejected).not.toHaveBeenCalled()
    state.desktop ??= {...desktop, ownerId: 'second'}
    await nextTick()
    expect(root.querySelector('textarea')?.value).toBe(expected)
    expect(onOperate).toHaveBeenCalledOnce()
  } finally {
    app.unmount()
    root.remove()
  }
})

it('keeps keyboard focus on a refreshed background caption and exits it when it clears', async () => {
  const continuation = { sessionId: 'parent', continuedInSessionId: 'root', timestamp: '2026-11-05T00:00:00Z' }
  const state = reactive<ClaudeBackgroundSessionState>({
    ...continuation, revision: 1, status: 'done', operation: 'refresh',
    session: { id: '11111111', sessionId: 'root', cwd: '/owned', state: 'working', pid: 119 },
  })
  const link = (url: string) => `\x1b]8;;${url}\x07Read release status\x1b]8;;\x07`
  const info = ref({ jobId: '11111111', sessionId: 'root', pid: 119, model: 'sonnet', turns: 1, observedAt: 0,
    startedAt: 0, statusLine: link('https://example.test/before') })
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({ render: () => h(NativeBackgroundSession, { continuation, state, info: info.value }) })
  const focusedWindow = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  try {
    app.mount(root)
    const caption = root.querySelector<HTMLElement>('[data-background-caption="main"]')!
    const original = caption.querySelector('a')!
    original.focus()
    info.value = { ...info.value, statusLine: link('https://example.test/after') }
    await nextTick()
    await nextTick()
    expect(document.activeElement === caption).toBe(true)
    expect(original.isConnected).toBe(false)
    expect(caption.querySelector('a')?.href).toBe('https://example.test/after')
    caption.querySelector('a')!.focus()
    info.value = { ...info.value, statusLine: '' }
    await nextTick()
    expect(document.activeElement).toBe(root.querySelector('button[aria-label="Refresh status"]'))
    expect(caption.isConnected).toBe(false)
    info.value = { ...info.value, statusLine: link('https://example.test/restored') }
    await nextTick()
    const refresh = root.querySelector('button[aria-label="Refresh status"]')
    expect(document.activeElement).toBe(refresh)
    root.querySelector<HTMLAnchorElement>('a')!.focus()
    state.session = { ...state.session!, pid: 120 }
    await nextTick()
    await nextTick()
    expect(refresh?.isConnected).toBe(false)
    expect(document.activeElement).toBe(root.querySelector('button[aria-label="Refresh status"]'))
  } finally {
    focusedWindow.mockRestore()
    app.unmount()
    root.remove()
  }
})

it.each(['ready', 'pending'] as const)('hands off focused status when the replacement worker is %s', async status => {
  const continuation = { sessionId: 'parent', continuedInSessionId: 'root', timestamp: '2026-11-05T00:00:00Z' }
  const state = reactive<ClaudeBackgroundSessionState>({
    ...continuation, revision: 1, operation: 'refresh', status: 'done',
    session: { id: '11111111', sessionId: 'root', cwd: '/owned', state: 'working', pid: 119 },
  })
  const info = ref({
    jobId: '11111111', sessionId: 'root', pid: 119, model: 'sonnet',
    turns: 1, observedAt: 0, startedAt: 0, statusLine: 'Reviewing the migration',
  })
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({ render: () => h(NativeBackgroundSession, { continuation, state, info: info.value }) })
  const focusedWindow = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  try {
    app.mount(root)
    const previousPanel = root.querySelector('section')
    const caption = root.querySelector<HTMLElement>('[data-background-caption="main"]')!
    caption.focus()
    expect(document.activeElement).toBe(caption)

    if (status === 'pending') {
      state.session = { ...state.session!, pid: undefined }
      state.status = 'pending'
      await nextTick()
      await nextTick()
      expect(document.activeElement).toBe(root.querySelector('section'))
    }

    state.session = { ...state.session!, pid: 120 }
    state.status = status === 'pending' ? 'pending' : 'done'
    await nextTick()
    await nextTick()

    const replacement = root.querySelector('section')!
    expect(replacement).not.toBe(previousPanel)
    expect(replacement.querySelector('[data-background-caption]')).toBeNull()
    const expectedFocus = status === 'ready' ? replacement.querySelector('button[aria-label="Refresh status"]') : replacement
    expect(document.activeElement).toBe(expectedFocus)

    info.value = { ...info.value, pid: 120, statusLine: 'Replacement worker ready' }
    await nextTick()
    expect(replacement.querySelector('[data-background-caption="main"]')?.textContent).toBe('Replacement worker ready')
    expect(document.activeElement).toBe(expectedFocus)
  } finally {
    focusedWindow.mockRestore()
    app.unmount()
    root.remove()
  }
})


it('shows the failed launcher diagnostic only on its addressed background card', async () => {
  const continuation = { sessionId: 'parent', continuedInSessionId: 'root', timestamp: '2026-11-05T00:00:00Z' }
  const failureDetail = 'launcher `/owned/launcher` could not be executed (EACCES)'
  const state = reactive<ClaudeBackgroundSessionState>({
    ...continuation, revision: 1, operation: 'refresh', status: 'done',
    session: { id: '11111111', sessionId: 'root', cwd: '/owned', state: 'failed', failureDetail },
  })
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({ render: () => h(NativeBackgroundSession, { continuation, state, canReply: true }) })
  try {
    app.mount(root)
    expect(root.textContent).toContain(failureDetail)
    expect(root.querySelector('button[aria-label="Reply"]')).toBeNull()
    state.continuedInSessionId = 'replacement'
    await nextTick()
    expect(root.textContent).not.toContain(failureDetail)
  } finally { app.unmount(); root.remove() }
})

it('shows a recalled terminal draft only for the matching worker and preserves Reply', async () => {
  const continuation = { sessionId: 'parent', continuedInSessionId: 'root', timestamp: '2026-11-05T00:00:00Z' }
  const jobId = '11111111'
  const state = reactive<ClaudeBackgroundSessionState>({
    ...continuation, revision: 1, operation: 'refresh', status: 'done',
    session: { id: jobId, sessionId: 'root', cwd: '/owned', state: 'working', pid: 119 },
  })
  const onOpen = vi.fn(), attached = ref(false)
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({ render: () => h(NativeBackgroundSession, { continuation, state, canReply: true, attached: attached.value, onOpen }) })
  try {
    app.mount(root)
    root.querySelector<HTMLButtonElement>('button[aria-label="Reply"]')!.click()
    await nextTick()
    const draft = root.querySelector('textarea')!
    draft.value = 'Keep my Reply'
    draft.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    const recalled = () => Array.from(root.querySelectorAll('button')).find(button => button.textContent === 'Open recalled draft')
    // A revived desktop worker can report its draft independently of model and usage status.
    state.desktop = { ownerId: 'worker', parentSessionId: 'parent', sessionId: 'root', jobSessionId: 'root', jobId, pid: 119, processStart: 'started' }
    state.terminalRewindDraft = true
    await nextTick()
    recalled()!.click()
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(continuation, jobId, undefined)
    expect(root.querySelector('textarea')?.value).toBe('Keep my Reply')
    attached.value = true
    await nextTick()
    expect(recalled()).toBeUndefined()
    attached.value = false
    state.session = { ...state.session!, pid: 201 }
    await nextTick()
    expect(recalled()).toBeUndefined()
  } finally {
    app.unmount()
    root.remove()
  }
})
