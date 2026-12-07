import { createApp, h, nextTick, ref } from 'vue'
import { useClaudeAgentScroll, type ClaudeAgentScrollPosition } from '#features/threads/fe/chat/native-agent-scroll.ts'

it('follows replies, anchors readers through reflow, restores saved positions and cancels on teardown', async () => {
  const callbacks = new Map<number, FrameRequestCallback>(), observers: ResizeObserverCallback[] = []
  let serial = 0, height = 600, messageTop = 200
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callbacks.set(++serial, callback); return serial })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => callbacks.delete(id))
  vi.stubGlobal('ResizeObserver', class { constructor(callback: ResizeObserverCallback) { observers.push(callback) } observe() {} disconnect() {} })
  const flush = () => { const pending = [...callbacks.values()]; callbacks.clear(); pending.forEach(callback => callback(0)) }
  const viewport = ref<HTMLElement>(), content = ref<HTMLElement>(), active = ref(true), saved: ClaudeAgentScrollPosition[] = []
  let scroll!: ReturnType<typeof useClaudeAgentScroll>
  const root = document.createElement('div'); document.body.append(root)
  const app = createApp({ setup() {
    scroll = useClaudeAgentScroll({ viewport, content, active: () => active.value, save: value => saved.push(value) })
    return () => h('div', { ref: viewport }, h('div', { ref: content }, h('article', { 'data-native-agent-message': 'native-uuid' })))
  } }); app.mount(root)
  try {
    await nextTick()
    const element = viewport.value!, message = content.value!.firstElementChild!
    Object.defineProperties(element, { clientHeight: { get: () => active.value ? 100 : 0 }, scrollHeight: { get: () => height } })
    element.getBoundingClientRect = () => ({ top: 0, bottom: 100 }) as DOMRect
    message.getBoundingClientRect = () => ({ top: messageTop - element.scrollTop, bottom: messageTop + 1000 - element.scrollTop }) as DOMRect
    flush(); expect(element.scrollTop).toBe(500)
    height = 800; observers[0]([], {} as ResizeObserver); flush(); expect(element.scrollTop).toBe(700)
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -12 }))
    element.scrollTop = 688; element.dispatchEvent(new Event('scroll'))
    expect(scroll.following.value).toBe(false)
    observers[0]([], {} as ResizeObserver); flush(); expect(element.scrollTop).toBe(688)
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: 12 }))
    element.scrollTop = 700; element.dispatchEvent(new Event('scroll'))
    expect(scroll.following.value).toBe(true)
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }))
    element.scrollTop = 220; element.dispatchEvent(new Event('scroll'))
    expect(scroll.following.value).toBe(false)
    expect(saved.at(-1)?.anchor).toEqual({ uuid: 'native-uuid', offset: -20 })
    // Clicking Load earlier ends the gesture. A transient scroll clamp while its page
    // is rendering must not replace the saved reading anchor or activate tail follow.
    element.dispatchEvent(new Event('pointerdown'))
    element.dispatchEvent(new Event('pointerup', { bubbles: true }))
    scroll.keepReading()
    height = 100
    element.scrollTop = 0; element.dispatchEvent(new Event('scroll'))
    expect(scroll.following.value).toBe(false)
    expect(saved.at(-1)?.anchor).toEqual({ uuid: 'native-uuid', offset: -20 })
    messageTop += 80; height = 880; observers[0]([], {} as ResizeObserver); flush()
    expect(element.scrollTop).toBe(300)
    const revision = scroll.intentRevision()
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -10 }))
    scroll.latest(revision); flush(); expect(element.scrollTop).toBe(300)
    active.value = false; await nextTick(); height += 100; observers[0]([], {} as ResizeObserver); flush()
    expect(element.scrollTop).toBe(300)
    active.value = true; await nextTick(); flush(); expect(element.scrollTop).toBe(300)
    scroll.latest(); flush(); expect(element.scrollTop).toBe(height - 100)
    expect(scroll.following.value).toBe(true)

    // A live frame can trigger layout before Chromium delivers Home's scroll event.
    const home = new KeyboardEvent('keydown', { key: 'Home', cancelable: true })
    if (element.dispatchEvent(home)) element.scrollTop = 0
    observers[0]([], {} as ResizeObserver); flush()
    element.dispatchEvent(new Event('scroll'))
    expect(element.scrollTop).toBe(0)
    expect(scroll.following.value).toBe(false)
    expect(saved.at(-1)?.top).toBe(0)

    observers[0]([], {} as ResizeObserver); app.unmount(); expect(callbacks.size).toBe(0)
  } finally { if (root.firstChild) app.unmount(); root.remove(); vi.unstubAllGlobals() }
})

it('restores a saved native message anchor without changing keyboard focus', async () => {
  let frame: FrameRequestCallback | undefined
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frame = callback; return 1 })
  vi.stubGlobal('cancelAnimationFrame', () => {})
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const root = document.createElement('div'), editor = document.createElement('input')
  document.body.append(root, editor); editor.focus()
  const viewport = ref<HTMLElement>(), content = ref<HTMLElement>(), ready = ref(false)
  const save = vi.fn()
  const app = createApp({ setup() {
    useClaudeAgentScroll({ viewport, content, active: () => true, initial: { following: false, top: 90, anchor: { uuid: 'saved', offset: -12 } }, save })
    return () => h('div', { ref: viewport }, h('div', { ref: content }, ready.value ? [h('article', { 'data-native-agent-message': 'saved' })] : []))
  } }); app.mount(root)
  try {
    await nextTick()
    Object.defineProperties(viewport.value!, { clientHeight: { value: 100 }, scrollHeight: { value: 900 } })
    viewport.value!.getBoundingClientRect = () => ({ top: 10 }) as DOMRect
    frame?.(0); expect(save).not.toHaveBeenCalled()
    ready.value = true; await nextTick()
    content.value!.firstElementChild!.getBoundingClientRect = () => ({ top: 210 - viewport.value!.scrollTop, bottom: 410 - viewport.value!.scrollTop }) as DOMRect
    frame?.(0)
    expect(viewport.value!.scrollTop).toBe(212)
    expect(document.activeElement).toBe(editor)
  } finally { app.unmount(); root.remove(); editor.remove(); vi.unstubAllGlobals() }
})

it('reveals a focused Agent control after reflow and lets a reader scroll away',async()=>{
  let queued: FrameRequestCallback | undefined
  let resized!: ResizeObserverCallback
  vi.stubGlobal('requestAnimationFrame',(callback:FrameRequestCallback)=>{queued=callback;return 1})
  vi.stubGlobal('cancelAnimationFrame',()=>{queued=undefined})
  vi.stubGlobal('ResizeObserver',class {constructor(callback:ResizeObserverCallback){resized=callback} observe(){} disconnect(){}})
  const flush=()=>{const callback=queued;queued=undefined;callback?.(0)}
  const viewport=ref<HTMLElement>(),content=ref<HTMLElement>(),field=ref<HTMLButtonElement>()
  let height=100,fieldTop=306
  const save=vi.fn()
  const root=document.createElement('div');document.body.append(root)
  const app=createApp({setup(){
    useClaudeAgentScroll({viewport,content,active:()=>true,initial:{following:false,top:230},save})
    return ()=>h('div',{ref:viewport},h('div',{ref:content},h('article',{'data-native-agent-message':'result'},h('button',{ref:field,role:'combobox'},'Format'))))
  }})
  app.mount(root)
  try{
    await nextTick()
    const container=viewport.value!,select=field.value!,article=content.value!.firstElementChild!
    Object.defineProperties(container,{clientHeight:{get:()=>height},scrollHeight:{value:700}})
    container.getBoundingClientRect=()=>({top:0,bottom:height,height}) as DOMRect
    article.getBoundingClientRect=()=>({top:90-container.scrollTop,bottom:550-container.scrollTop}) as DOMRect
    select.getBoundingClientRect=()=>({top:fieldTop-container.scrollTop,bottom:fieldTop+36-container.scrollTop,height:36}) as DOMRect
    flush()
    select.focus({preventScroll:true});flush()
    expect(container.scrollTop).toBe(246)
    expect(document.activeElement).toBe(select)
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({top:246,following:false}))
    height=75
    resized([],{} as ResizeObserver);flush()
    expect(container.scrollTop).toBe(271)
    container.dispatchEvent(new WheelEvent('wheel',{deltaY:-35}))
    container.scrollTop=236;container.dispatchEvent(new Event('scroll'))
    fieldTop+=20
    resized([],{} as ResizeObserver);flush()
    expect(container.scrollTop).toBe(236)
    expect(document.activeElement).toBe(select)
  }finally{
    app.unmount();root.remove();vi.unstubAllGlobals()
  }
})

it('restores a background journal anchor after remount and keeps other journals at the latest reply', async () => {
  let frame: FrameRequestCallback | undefined
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frame = callback; return 1 })
  vi.stubGlobal('cancelAnimationFrame', () => { frame = undefined })
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const flush = () => { const callback = frame; frame = undefined; callback?.(0) }
  const root = document.createElement('div')
  document.body.append(root)
  let app: ReturnType<typeof createApp> | undefined
  async function mount(journalKey: string, messageTop: number) {
    app?.unmount()
    const viewport = ref<HTMLElement>(), content = ref<HTMLElement>()
    let scroll!: ReturnType<typeof useClaudeAgentScroll>
    app = createApp({ setup() {
      scroll = useClaudeAgentScroll({ viewport, content, active: () => true, journalKey, save() {} })
      return () => h('div', { ref: viewport }, h('div', { ref: content }, h('article', { 'data-native-agent-message': 'saved-read' })))
    } })
    app.mount(root)
    await nextTick()
    const panel = viewport.value!, message = content.value!.firstElementChild!
    Object.defineProperties(panel, { clientHeight: { value: 100 }, scrollHeight: { value: 800 } })
    panel.getBoundingClientRect = () => ({ top: 0, bottom: 100 }) as DOMRect
    message.getBoundingClientRect = () => ({ top: messageTop - panel.scrollTop, bottom: 800 - panel.scrollTop }) as DOMRect
    flush()
    return { panel, scroll }
  }
  try {
    const initial = await mount('journal-A', 220)
    initial.panel.dispatchEvent(new WheelEvent('wheel', { deltaY: -480 }))
    initial.panel.scrollTop = 235
    initial.panel.dispatchEvent(new Event('scroll'))

    const other = await mount('journal-B', 200)
    expect(other.panel.scrollTop).toBe(700)
    expect(other.scroll.following.value).toBe(true)

    const returned = await mount('journal-A', 320)
    expect(returned.panel.scrollTop).toBe(335)
    expect(returned.scroll.following.value).toBe(false)
    returned.scroll.latest()

    const latest = await mount('journal-A', 320)
    expect(latest.panel.scrollTop).toBe(700)
    expect(latest.scroll.following.value).toBe(true)
  } finally { app?.unmount(); root.remove(); vi.unstubAllGlobals() }
})
