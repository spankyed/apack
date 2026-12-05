import { createApp, h, nextTick, reactive } from 'vue'
import NativeBackgroundSession from '#features/threads/fe/chat/NativeBackgroundSession.vue'
import type { ClaudeBackgroundSessionState } from '#features/threads/be/claude-terminal-views.ts'
const link = { sessionId: '24be904a-3c35-4981-9793-cbe7a6c19d46', continuedInSessionId: '05ff1d31-597d-4537-8737-4407191add6e', timestamp: '2026-10-29T12:13:13.909Z' }
it('renders observed child state and captures the worker target; retires Stop only on native acknowledgement', async () => {
  const state = reactive<ClaudeBackgroundSessionState>({ ...link, operation: 'refresh', status: 'done', revision: 1,
    session: { id: '05ff1d31', sessionId: link.continuedInSessionId, cwd: '/owned', pid: 119, state: 'working', status: 'busy' } })
  const operate = vi.fn(), root = document.createElement('div'); document.body.append(root)
  const app = createApp(NativeBackgroundSession, { continuation: link, state, onOperate: operate }); app.mount(root)
  try {
    expect(root.textContent).toContain('working in background')
    const stop = [...root.querySelectorAll('button')].find(button => button.textContent === 'Stop background session')!
    stop.click(); expect(operate).toHaveBeenCalledWith(link, { operation: 'stop', id: '05ff1d31', pid: 119 })
    state.operation = 'stop'; state.status = 'pending'; await nextTick()
    expect(root.textContent).not.toContain('Last reported: stopped')
    expect([...root.querySelectorAll('button')].every(button => button.disabled)).toBe(true)
    state.status = 'done'; state.session = { ...state.session!, state: 'stopped', pid: undefined }; await nextTick()
    expect(root.textContent).toContain('Last reported: stopped')
    expect(root.textContent).not.toContain('Stop background session')
    stop.click(); expect(operate).toHaveBeenCalledTimes(1)
  } finally { app.unmount(); root.remove() }
})
it('does not display another child state as the current session', async () => {
  const root = document.createElement('div'); document.body.append(root)
  const app = createApp(NativeBackgroundSession, { continuation: link, state: { ...link, continuedInSessionId: link.sessionId, operation: 'refresh', status: 'done', revision: 1,
    session: { id: '12345678', sessionId: link.sessionId, cwd: '/foreign', pid: 999, state: 'working' } } }); app.mount(root)
  try { expect(root.textContent).toContain('Checking background session'); expect(root.textContent).not.toContain('Stop background session') }
  finally { app.unmount(); root.remove() }
})

it('retains a refused draft across window-session loss and clears only its acknowledged reply', async () => {
  const state = reactive<ClaudeBackgroundSessionState>({...link,operation:'refresh',status:'done',revision:1,session:{id:'05ff1d31',sessionId:link.continuedInSessionId,cwd:'/owned',pid:119,state:'working',status:'idle'}})
  const operate=vi.fn(),root=document.createElement('div');document.body.append(root)
  let app=createApp(NativeBackgroundSession,{continuation:link,state,onOperate:operate,canReply:true});app.mount(root)
  const type=async(text:string)=>{const input=root.querySelector('textarea')!;input.value=text;input.dispatchEvent(new Event('input',{bubbles:true}));await nextTick()}
  const submit=()=>root.querySelector('form')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))
  try{
    [...root.querySelectorAll('button')].find(button=>button.textContent==='Reply')!.click();await nextTick();await type('Keep this follow-up.');submit()
    expect(operate).toHaveBeenLastCalledWith(link,{operation:'reply',id:'05ff1d31',pid:119,text:'Keep this follow-up.'})
    state.operation='reply';state.revision=2;state.status='error';state.problem='Original refusal';await nextTick()
    expect(root.querySelector('textarea')!.value).toBe('Keep this follow-up.')
    app.unmount();sessionStorage.clear();app=createApp(NativeBackgroundSession,{continuation:link,state,onOperate:operate,canReply:true});app.mount(root)
    expect(root.querySelector('textarea')!.value).toBe('Keep this follow-up.')
    submit();state.revision=3;state.status='pending';await nextTick();expect(root.querySelector('textarea')!.disabled).toBe(true)
    state.status='done';await nextTick();expect(root.querySelector('textarea')!.value).toBe('');expect(root.textContent).toContain('Message queued')
    await type('Another unsent follow-up.');expect(root.textContent).not.toContain('Message queued');await type('')
  }finally{app.unmount();root.remove()}
})

it.each(['paste', 'drop'] as const)('explains an unsupported file %s in the plain background reply', async type => {
  const continuation = { ...link, continuedInSessionId: type === 'paste' ? '05ff1d31-597d-4537-8737-4407191add6f' : '05ff1d31-597d-4537-8737-4407191add70' }
  const state: ClaudeBackgroundSessionState = { ...continuation, operation: 'refresh', status: 'done', revision: 1,
    session: { id: '05ff1d31', sessionId: continuation.continuedInSessionId, cwd: '/owned', pid: 119, state: 'working' } }
  const operate = vi.fn(), root = document.createElement('div')
  document.body.append(root)
  const app = createApp(NativeBackgroundSession, { continuation, state, onOperate: operate, canReply: true })
  app.mount(root)
  try {
    root.querySelector<HTMLButtonElement>('[aria-label="Reply"]')!.click()
    await nextTick()
    const input = root.querySelector('textarea')!
    input.value = 'Keep this draft'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.setSelectionRange(2, 7)
    const event = new Event(type, { bubbles: true, cancelable: true })
    Object.defineProperty(event, type === 'paste' ? 'clipboardData' : 'dataTransfer', { value: {
      items: [], files: [new File(['disposable'], 'review.pdf', { type: 'application/pdf' })], getData: () => 'file:///disposable/review.pdf',
    } })
    input.dispatchEvent(event)
    await nextTick()
    expect(event.defaultPrevented).toBe(true)
    expect(root.textContent).toContain('Background messages send text only.')
    expect(input.value).toBe('Keep this draft')
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 7])
    expect(operate).not.toHaveBeenCalled()
  } finally { app.unmount(); root.remove() }
})

it('shows child usage only for the listed live job and hides it when that worker is stopped', async () => {
  const state=reactive<ClaudeBackgroundSessionState>({...link,operation:'refresh',status:'done',revision:1,session:{id:'05ff1d31',sessionId:link.continuedInSessionId,cwd:'/owned',pid:119,state:'working'}})
  const info=reactive({jobId:'05ff1d31',sessionId:link.continuedInSessionId,pid:119,observedAt:10000,startedAt:1,model:'sonnet',turns:2,context:{tokens:40,window:200000,percent:0},totalCostUsd:0.001})
  const root=document.createElement('div');document.body.append(root);const app=createApp(NativeBackgroundSession,{continuation:link,state,info});app.mount(root)
  try{
    expect(root.querySelector('[aria-label="Background session usage"]')?.textContent).toContain('sonnet · 2 turns · 0% context · Session total $0.001000')
    info.pid=120;await nextTick();expect(root.querySelector('[aria-label="Background session usage"]')).toBeNull()
    info.pid=119;state.session!.state='stopped';await nextTick();expect(root.querySelector('[aria-label="Background session usage"]')).toBeNull()
  }finally{app.unmount();root.remove()}
})

it('renders original configured ANSI status only for the current live child worker',async()=>{
 const state=reactive<ClaudeBackgroundSessionState>({...link,operation:'refresh',status:'done',revision:1,session:{id:'05ff1d31',sessionId:link.continuedInSessionId,cwd:'/owned',pid:119,state:'working'}})
 const info={jobId:'05ff1d31',sessionId:link.continuedInSessionId,pid:119,observedAt:1,model:'sonnet',turns:2,startedAt:1,statusLine:'\u001b[32mOriginal helper\u001b[0m\nSecond line'}
 const root=document.createElement('div');document.body.append(root)
 const app=createApp(NativeBackgroundSession,{continuation:link,state,info});app.mount(root)
 try{
  const status=root.querySelector('[aria-label="Background Claude configured status"]')!;expect(status.textContent).toContain('Original helper');expect(status.textContent).toContain('Second line');expect(status.textContent).not.toContain('\u001b[')
  state.session={...state.session!,pid:120};await nextTick();expect(root.querySelector('[aria-label="Background Claude configured status"]')).toBeNull()
 }finally{app.unmount();root.remove()}
})

it('retains rich drafts until native acknowledgment and refuses callbacks from an earlier session',async()=>{
 const continuation=reactive({...link})
 const state=reactive<ClaudeBackgroundSessionState>({...link,operation:'refresh',status:'done',revision:1,
  session:{id:'05ff1d31',sessionId:link.continuedInSessionId,cwd:'/owned',pid:119,state:'working'},
  desktop:{ownerId:'child-owner',parentSessionId:link.sessionId,sessionId:link.continuedInSessionId,jobSessionId:link.continuedInSessionId,jobId:'05ff1d31',pid:119,processStart:'start'}})
 type Composer={draft:string;updateDraft(text:string):void;send(text:string):Promise<void>}
 let composer!:Composer
 const operate=vi.fn(),root=document.createElement('div');document.body.append(root)
 const app=createApp({render:()=>h(NativeBackgroundSession,{continuation,state,canReply:true,onOperate:operate},{composer:(value:Composer)=>{composer=value;return h('div',{'data-rich-draft':true},value.draft)}})})
 app.mount(root)
 try{
  const reply=()=>root.querySelector<HTMLButtonElement>('[aria-label="Reply"]')!
  reply().click();await nextTick();composer.updateDraft('Rich original');await nextTick()
  const pending=composer.send('Rich original')
  expect(operate).toHaveBeenCalledWith(expect.objectContaining({continuedInSessionId:link.continuedInSessionId}),{operation:'reply',id:'05ff1d31',pid:119,text:'Rich original'})
  expect(root.textContent).toContain('Rich original')
  await expect(composer.send('Duplicate')).rejects.toThrow('input changed')
  composer.updateDraft('Newer rich draft');state.operation='reply';state.revision=2;state.status='done';await nextTick();await pending
  expect(root.textContent).toContain('Newer rich draft')
  const old=composer
  continuation.continuedInSessionId='next-child';state.continuedInSessionId='next-child'
  state.session={id:'next-job',sessionId:'next-child',cwd:'/owned',pid:120,state:'working'}
  state.desktop={...state.desktop!,ownerId:'next-owner',sessionId:'next-child',jobId:'next-job',pid:120}
  await nextTick();old.updateDraft('Foreign late draft');reply().click();await nextTick()
  expect(composer.draft).not.toBe('Foreign late draft')
  await expect(old.send('Foreign late input')).rejects.toThrow('input changed')
  composer.updateDraft('Keep on teardown');await nextTick();const abandoned=composer.send('Keep on teardown')
  const refused=expect(abandoned).rejects.toThrow('changed before acknowledgment')
  app.unmount();await refused
 }finally{app.unmount();root.remove()}
})


it('reports active rich replying through collapse and worker stop',async()=>{
 const currentLink={...link,sessionId:'24be904a-3c35-4981-9793-cbe7a6c19d47'}
 const state=reactive<ClaudeBackgroundSessionState>({...currentLink,operation:'refresh',status:'done',revision:1,
  session:{id:'05ff1d31',sessionId:currentLink.continuedInSessionId,cwd:'/owned',pid:119,state:'working'},
  desktop:{ownerId:'child-owner',parentSessionId:currentLink.sessionId,sessionId:currentLink.continuedInSessionId,jobSessionId:currentLink.continuedInSessionId,jobId:'05ff1d31',pid:119,processStart:'start'}})
 const composing=vi.fn(),root=document.createElement('div');document.body.append(root)
 const app=createApp({render:()=>h(NativeBackgroundSession,{continuation:currentLink,state,canReply:true,onComposing:composing},{composer:()=>h('div','Rich reply')})});app.mount(root)
 try{
  expect(composing).toHaveBeenLastCalledWith(false)
  const reply=()=>root.querySelector<HTMLButtonElement>('[aria-label="Reply"]')!
  reply().click();await nextTick();expect(composing).toHaveBeenLastCalledWith(true)
  reply().click();await nextTick();expect(composing).toHaveBeenLastCalledWith(false)
  reply().click();await nextTick();expect(composing).toHaveBeenLastCalledWith(true)
  state.continuedInSessionId='stale-child';await nextTick();expect(composing).toHaveBeenLastCalledWith(false)
  state.continuedInSessionId=currentLink.continuedInSessionId;await nextTick();expect(composing).toHaveBeenLastCalledWith(true)
  state.session!.state='stopped';await nextTick();expect(composing).toHaveBeenLastCalledWith(false)
 }finally{app.unmount();root.remove()}
})

it('keeps only live background captions in the Tab order and restores focus when a caption clears', async () => {
  const state = reactive<ClaudeBackgroundSessionState>({ ...link, operation: 'refresh', status: 'done', revision: 1,
    session: { id: '05ff1d31', sessionId: link.continuedInSessionId, cwd: '/owned', pid: 119, state: 'working' } })
  const info = reactive({
    jobId: '05ff1d31', sessionId: link.continuedInSessionId, pid: 119, observedAt: 1, startedAt: 1, model: 'sonnet', turns: 2,
    statusLine: 'Review running',
    agents: [
      { id: 'one', name: 'Reviewer', status: 'running' as const, statusText: 'Reading' as string | undefined },
      { id: 'two', name: 'Writer', status: 'running' as const, statusText: undefined as string | undefined },
    ],
  })
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp(NativeBackgroundSession, { continuation: link, state, info })
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  app.mount(root)
  try {
    const captions = () => Array.from(root.querySelectorAll<HTMLElement>('[aria-label="Background Claude configured agent status"]'))
    const refresh = root.querySelector<HTMLButtonElement>('[aria-label="Refresh status"]')!
    expect(captions().map(row => row.textContent)).toEqual(['Reading'])
    const reading = captions()[0]!
    reading.focus()
    info.agents[0]!.statusText = 'Reading changes'
    await nextTick()
    expect(captions()).toEqual([reading])
    expect(document.activeElement).toBe(reading)
    info.agents[0]!.statusText = ''
    await nextTick()
    expect(captions()).toEqual([])
    expect(document.activeElement).toBe(refresh)

    info.agents[1]!.statusText = 'Drafting'
    await nextTick()
    expect(captions().map(row => row.textContent)).toEqual(['Drafting'])
    expect(document.activeElement).toBe(refresh)

    const main = root.querySelector<HTMLElement>('[aria-label="Background Claude configured status"]')!
    main.focus()
    state.status = 'pending'
    info.statusLine = ''
    await nextTick()
    expect(refresh.disabled).toBe(true)
    expect(document.activeElement).toBe(root.querySelector('section'))
  } finally { app.unmount(); focus.mockRestore(); root.remove() }
})
