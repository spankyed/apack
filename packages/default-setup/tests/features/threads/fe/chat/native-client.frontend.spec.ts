import {createApp,h,nextTick,provide,ref,computed,type App} from 'vue'
import NativeUiClient from '#features/threads/fe/chat/NativeUiClient.vue'
import {claudeClientInput,claudeClientReturnFocus,claudeNativeSiteVisible} from '#features/threads/fe/chat/native-client-input.ts'
let app:App|undefined
const pointer=(type:string,init:MouseEventInit&{pointerId:number})=>Object.assign(new MouseEvent(type,init),{pointerId:init.pointerId})
const id='9b08a63e-78f6-46c5-9134-c6c64de30937'
afterEach(()=>{app?.unmount();app=undefined;document.body.replaceChildren();vi.restoreAllMocks()})
async function mount(returnFocus?:()=>void,visibility=ref(true)){
 const send=vi.fn(),root=document.createElement('div'),node=ref({kind:'client' as const,id,keys:true,pointer:true,layout:{width:'50%',height:4,flexGrow:1},children:[]});document.body.append(root)
 app=createApp({setup(){provide(claudeClientInput,send);provide(claudeNativeSiteVisible,computed(()=>visibility.value));if(returnFocus)provide(claudeClientReturnFocus,returnFocus);return()=>h(NativeUiClient,{node:node.value},()=>[h('textarea',{'aria-label':'Nested editor'}),h('button',{type:'button'},'Client action')])}});app.mount(root);await nextTick();await new Promise(resolve=>setTimeout(resolve,0))
 return {root,send,node,region:root.querySelector<HTMLElement>('[data-native-client]')!}
}
it('routes native key names and modifiers while preserving composition, Escape and nested input',async()=>{
 const {region,root,send}=await mount();region.focus()
 const arrow=new KeyboardEvent('keydown',{key:'ArrowLeft',ctrlKey:true,bubbles:true,cancelable:true});region.dispatchEvent(arrow)
 expect(send).toHaveBeenCalledWith(id,{kind:'key',key:'left',ctrl:true});expect(arrow.defaultPrevented).toBe(true)
 send.mockClear()
 for(const key of [new KeyboardEvent('keydown',{key:'x',isComposing:true,bubbles:true}),new KeyboardEvent('keydown',{key:'Escape',bubbles:true})])region.dispatchEvent(key)
 root.querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown',{key:'x',bubbles:true}))
 expect(send).not.toHaveBeenCalled()
 expect(region.style.width).toBe('50%');expect(region.style.height).toBe('4lh');expect(region.style.flexGrow).toBe('1')
})
it('reports fractional region coordinates and retains pointer capture outside its bounds',async()=>{
 const {region,send}=await mount(),measure=region.querySelector<HTMLElement>('span')!
 vi.spyOn(region,'getBoundingClientRect').mockReturnValue(new DOMRect(100,100,160,60))
 vi.spyOn(measure,'getBoundingClientRect').mockReturnValue(new DOMRect(0,0,800,20))
 const capture=vi.fn(),release=vi.fn();Object.assign(region,{setPointerCapture:capture,hasPointerCapture:()=>true,releasePointerCapture:release})
 region.dispatchEvent(pointer('pointerdown',{pointerId:7,clientX:110,clientY:110,button:0,buttons:1,bubbles:true}))
 expect(capture).toHaveBeenCalledWith(7)
 expect(send).toHaveBeenCalledWith(id,expect.objectContaining({kind:'pointer',type:'down',x:1,y:0,fine:{x:1.25,y:0.5},button:'left'}))
 region.dispatchEvent(pointer('pointermove',{pointerId:7,clientX:90,clientY:180,buttons:1,bubbles:true,cancelable:true}))
 region.dispatchEvent(pointer('pointerup',{pointerId:7,clientX:90,clientY:180,button:0,bubbles:true}))
 expect(send).toHaveBeenCalledWith(id,expect.objectContaining({type:'move',x:-2,y:4,fine:{x:-1.25,y:4}}))
 expect(release).toHaveBeenCalledWith(7)
 region.dispatchEvent(pointer('pointerleave',{pointerId:7,clientX:300,clientY:300,bubbles:true}))
 expect(send).toHaveBeenLastCalledWith(id,expect.objectContaining({type:'leave',x:-2,y:4}))
})

it.each(['pointercancel','lostpointercapture'])('releases only the captured pointer on %s',async type=>{
 const {region,root,send}=await mount()
 const child=root.querySelector('button')!
 const release=vi.fn(async (pointerId:number)=>child.dispatchEvent(pointer('lostpointercapture',{pointerId,bubbles:true})))
 Object.assign(child,{setPointerCapture:vi.fn(),hasPointerCapture:()=>true,releasePointerCapture:release})
 const gesture=(target:HTMLElement,event:string,pointerId:number)=>target.dispatchEvent(pointer(event,{pointerId,button:0,buttons:1,bubbles:true}))
 const pointerTypes=()=>send.mock.calls.filter(([,event])=>event.kind==='pointer').map(([,event])=>event.type)
 send.mockClear()
 gesture(child,'pointerdown',7)
 gesture(child,'pointermove',7)
 gesture(child,type,8)
 if(type==='lostpointercapture')gesture(region,type,7)
 expect(pointerTypes()).toEqual(['down'])
 expect(release).not.toHaveBeenCalled()

 gesture(child,type,7)
 expect(pointerTypes()).toEqual(['down','move','up'])
 expect(release).toHaveBeenCalledExactlyOnceWith(7)
 gesture(child,type,7)
 gesture(child,'pointerup',7)
 const press=vi.fn()
 child.addEventListener('click',press)
 child.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,detail:1}))
 expect(press).not.toHaveBeenCalled()
 expect(pointerTypes()).toEqual(['down','move','up'])

 gesture(child,'pointerdown',9)
 gesture(child,type,9)
 expect(pointerTypes()).toEqual(['down','move','up','down','up'])
})

it('gives the Client keyboard focus after its button click while leaving nested text input local',async()=>{
 const {region,root}=await mount();root.querySelector('button')!.click();expect(document.activeElement).toBe(region.querySelector('[data-native-client-text-input]'))
 const input=root.querySelector('textarea')!;input.focus();input.click();expect(document.activeElement).toBe(input)
})

it('does not activate a captured child button when the pointer is released outside it',async()=>{
 const {region,root}=await mount(),button=root.querySelector('button')!,press=vi.fn(),original=document.elementFromPoint
 button.addEventListener('click',press)
 try{
  document.elementFromPoint=()=>document.body
  button.dispatchEvent(pointer('pointerdown',{pointerId:7,clientX:10,clientY:10,button:0,buttons:1,bubbles:true}))
  button.dispatchEvent(pointer('pointerup',{pointerId:7,clientX:200,clientY:200,button:0,bubbles:true}))
  button.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,detail:1}))
  expect(press).not.toHaveBeenCalled();expect(document.activeElement).toBe(region.querySelector('[data-native-client-text-input]'))
  document.elementFromPoint=()=>button
  button.dispatchEvent(pointer('pointerdown',{pointerId:8,clientX:10,clientY:10,button:0,buttons:1,bubbles:true}))
  button.dispatchEvent(pointer('pointerup',{pointerId:8,clientX:10,clientY:10,button:0,bubbles:true}))
  button.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,detail:1}));expect(press).toHaveBeenCalledTimes(1)
 }finally{document.elementFromPoint=original}
})

it('uses native space naming and releases Client focus on control-C/control-D without delivering them',async()=>{
 const {region,root,send}=await mount(),site=document.createElement('div');site.className='native-extension-surface';site.tabIndex=0;root.before(site);site.append(root)
 region.focus();region.dispatchEvent(new KeyboardEvent('keydown',{key:' ',bubbles:true,cancelable:true}))
 expect(send).toHaveBeenCalledWith(id,{kind:'key',key:'space'});send.mockClear()
 for(const key of ['c','d']){region.focus();const event=new KeyboardEvent('keydown',{key,ctrlKey:true,bubbles:true,cancelable:true});region.dispatchEvent(event);expect(document.activeElement).toBe(site);expect(event.defaultPrevented).toBe(false)}
 region.focus();region.dispatchEvent(new KeyboardEvent('keydown',{key:'Shift',bubbles:true,cancelable:true}));expect(send).not.toHaveBeenCalled()
})

it('returns terminal placement Client keyboard ownership to the composer without sending control keys',async()=>{
 const target=document.createElement('input');document.body.append(target);const focus=vi.fn(()=>target.focus()),{root,region,send}=await mount(focus)
 root.setAttribute('data-native-placement','InfoNotice');send.mockClear()
 for(const key of ['Escape','c','d']){region.focus();const event=new KeyboardEvent('keydown',{key,ctrlKey:key!=='Escape',bubbles:true,cancelable:true});region.dispatchEvent(event);expect(document.activeElement).toBe(target);expect(event.defaultPrevented).toBe(true)}
 expect(focus).toHaveBeenCalledTimes(3);expect(send).not.toHaveBeenCalled()
})

it('reports intrinsic cell geometry without rounding its fractional CSS width down a cell',async()=>{
 let resize!:()=>void
 vi.stubGlobal('ResizeObserver',class {constructor(callback:()=>void){resize=callback}observe(){}disconnect(){}})
 try{
 const {region,send}=await mount(),measure=region.querySelector<HTMLElement>('span')!
 const bounds=vi.spyOn(region,'getBoundingClientRect').mockReturnValue(new DOMRect(0,0,39.140625,20))
 vi.spyOn(measure,'getBoundingClientRect').mockReturnValue(new DOMRect(0,0,782.65625,20))
 Object.defineProperty(region,'clientWidth',{configurable:true,value:39})
 send.mockClear()
 resize()
 await new Promise(resolve=>requestAnimationFrame(resolve))
 expect(send).toHaveBeenCalledWith(id,{kind:'resize',columns:5,rows:1})
 bounds.mockReturnValue(new DOMRect(0,0,93.90625,20));resize()
 await new Promise(resolve=>requestAnimationFrame(resolve))
 expect(send).toHaveBeenLastCalledWith(id,{kind:'resize',columns:12,rows:1})
 bounds.mockReturnValue(new DOMRect(0,0,39,20));resize()
 await new Promise(resolve=>requestAnimationFrame(resolve))
 expect(send).toHaveBeenLastCalledWith(id,{kind:'resize',columns:4,rows:1})
 }finally{vi.unstubAllGlobals()}
})

it('keeps composition preview local across redraws and commits Unicode once in either browser event order',async()=>{
 const {region,send}=await mount(),input=region.querySelector<HTMLTextAreaElement>('[data-native-client-text-input]')!
 region.focus();send.mockClear()
 input.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}))
 input.value='にほん';input.dispatchEvent(new InputEvent('input',{data:'にほん',isComposing:true,bubbles:true}))
 input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))
 await nextTick();expect(region.querySelector('[data-native-client-composition]')?.textContent).toBe('にほん');expect(input.value).toBe('にほん');expect(send).not.toHaveBeenCalled()
 input.value='日本語';input.dispatchEvent(new CompositionEvent('compositionend',{data:'日本語',bubbles:true}))
 input.value='日本語';input.dispatchEvent(new InputEvent('input',{data:'日本語',inputType:'insertCompositionText',bubbles:true}))
 expect(send.mock.calls).toEqual(['日','本','語'].map(key=>[id,{kind:'key',key}]))
 send.mockClear();input.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}))
 input.value='😀';input.dispatchEvent(new InputEvent('input',{data:'😀',isComposing:true,bubbles:true}))
 input.dispatchEvent(new CompositionEvent('compositionend',{data:'😀',bubbles:true}))
 expect(send).toHaveBeenCalledExactlyOnceWith(id,{kind:'key',key:'😀'})
})

it.each(['insertFromPaste', 'insertText'])('accepts identical text from a fresh %s after an IME commit', async inputType => {
 const {region,send}=await mount()
 const input=region.querySelector<HTMLTextAreaElement>('[data-native-client-text-input]')!
 region.focus()
 send.mockClear()
 input.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}))
 input.dispatchEvent(new CompositionEvent('compositionend',{data:'語',bubbles:true}))
 input.value='語'
 input.dispatchEvent(new InputEvent('input',{data:'語',inputType,bubbles:true}))
 expect(send.mock.calls).toEqual([[id,{kind:'key',key:'語'}],[id,{kind:'key',key:'語'}]])
})

it('keeps the keyboard position on a visible Client when its text input is withdrawn',async()=>{
 const {region,node,send}=await mount()
 region.focus()
 const input=region.querySelector<HTMLTextAreaElement>('[data-native-client-text-input]')!
 expect(document.activeElement).toBe(input)
 input.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}))
 input.dispatchEvent(new CompositionEvent('compositionupdate',{data:'未確定',bubbles:true}))
 await nextTick()
 expect(region.querySelector('[data-native-client-composition]')?.textContent).toBe('未確定')
 send.mockClear()

 node.value={...node.value,keys:false}
 await nextTick()

 expect(document.activeElement).toBe(region)
 expect(region.querySelector('[data-native-client-text-input]')).toBeNull()
 expect(region.querySelector('[data-native-client-composition]')).toBeNull()
 const tab=new KeyboardEvent('keydown',{key:'Tab',bubbles:true,cancelable:true})
 region.dispatchEvent(tab)
 expect(tab.defaultPrevented).toBe(false)
 expect(send.mock.calls.filter(([,event])=>event.kind==='key')).toEqual([])

 node.value={...node.value,keys:true}
 await nextTick()
 await nextTick()
 const newInput=region.querySelector<HTMLTextAreaElement>('[data-native-client-text-input]')!
 expect(newInput).not.toBe(input)
 expect(document.activeElement).toBe(newInput)
 newInput.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}))
 newInput.dispatchEvent(new CompositionEvent('compositionend',{data:'新',bubbles:true}))
 expect(send.mock.calls.filter(([,event])=>event.kind==='key')).toEqual([[id,{kind:'key',key:'新'}]])
})

it('does not take focus from an embedded field when Client key input is restored',async()=>{
 const {region,node}=await mount()
 const nested=region.querySelector<HTMLTextAreaElement>('textarea[aria-label="Nested editor"]')!
 nested.focus()
 for(const keys of [false,true]){
  node.value={...node.value,keys}
  await nextTick()
  await nextTick()
  expect(document.activeElement).toBe(nested)
 }
})

it('refuses a released Client composition commit',async()=>{
 const {region,send}=await mount(),input=region.querySelector<HTMLTextAreaElement>('[data-native-client-text-input]')!
 input.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));send.mockClear();app!.unmount();app=undefined
 input.dispatchEvent(new CompositionEvent('compositionend',{data:'late',bubbles:true}))
 expect(send).not.toHaveBeenCalled()
})

it('cancels empty composition and refuses a final event from the replaced Client input',async()=>{
 const {region,send,node}=await mount(),input=region.querySelector<HTMLTextAreaElement>('[data-native-client-text-input]')!
 region.focus();send.mockClear();input.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));input.value='cancelled preview'
 input.dispatchEvent(new CompositionEvent('compositionend',{data:'',bubbles:true}));expect(send).not.toHaveBeenCalled()
 input.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));input.value='stale preview';node.value.id='replacement';await nextTick()
 input.dispatchEvent(new CompositionEvent('compositionend',{data:'stale',bubbles:true}));input.value='stale';input.dispatchEvent(new InputEvent('input',{data:'stale',bubbles:true}))
 expect(send.mock.calls.filter(([,event])=>event.kind==='key')).toEqual([])
})


it.each(['replacement', 'collapse'] as const)('blocks late IME input after Client %s and allows fresh composition', async change => {
 const visible=ref(true),{region,send,node}=await mount(undefined,visible)
 const input=()=>region.querySelector<HTMLTextAreaElement>('[data-native-client-text-input]')!
 region.focus()
 const old=input()
 old.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}))
 if(change==='replacement')node.value.id='replacement'
 else{visible.value=false;await nextTick();visible.value=true}
 await nextTick()
 send.mockClear()
 old.value='古'
 old.dispatchEvent(new InputEvent('input',{data:'古',inputType:'insertCompositionText',bubbles:true}))
 old.dispatchEvent(new CompositionEvent('compositionend',{data:'古',bubbles:true}))
 expect(send.mock.calls.filter(([,event])=>event.kind==='key')).toEqual([])
 expect(input()).not.toBe(old)
 region.focus()
 input().dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}))
 input().dispatchEvent(new CompositionEvent('compositionend',{data:'新',bubbles:true}))
 expect(send.mock.calls.filter(([,event])=>event.kind==='key')).toEqual([[node.value.id,{kind:'key',key:'新'}]])
})

it.each(['click', 'auxclick'])('blocks a pointer %s after Client pointer withdrawal and admits fresh activation', async activation => {
 const {region,node,send}=await mount()
 const action=region.querySelector('button')!
 const delivered=vi.fn()
 const mainDraft=document.body.appendChild(document.createElement('textarea'))
 action.addEventListener(activation,delivered)
 const button=activation==='click'?0:1
 const down=()=>action.dispatchEvent(pointer('pointerdown',{pointerId:7,button,bubbles:true}))
 const click=(detail:number)=>action.dispatchEvent(new MouseEvent(activation,{detail,button,bubbles:true,cancelable:true}))

 down()
 node.value={...node.value,pointer:false}
 await nextTick()
 mainDraft.focus()
 expect(click(1)).toBe(false)
 expect(delivered).not.toHaveBeenCalled()
 expect(document.activeElement).toBe(mainDraft)
 expect(send.mock.calls.filter(([,event])=>event.kind==='pointer').map(([,event])=>event.type)).toEqual(['down','up'])

 down()
 expect(click(1)).toBe(true)
 expect(delivered).toHaveBeenCalledTimes(1)
})

it.each(['replacement','pointer-withdrawal','collapse','unmount'] as const)('retires queued pointer work on %s without forwarding it to a replacement',async change=>{
 const frames=new Map<number,FrameRequestCallback>();let sequence=0
 vi.spyOn(globalThis,'requestAnimationFrame').mockImplementation(callback=>{frames.set(++sequence,callback);return sequence})
 vi.spyOn(globalThis,'cancelAnimationFrame').mockImplementation(frame=>{frames.delete(frame)})
 const draw=()=>{const callbacks=[...frames.values()];frames.clear();for(const callback of callbacks)callback(0)}
 const visible=ref(true),{region,send,node}=await mount(undefined,visible);draw();send.mockClear()
 const release=vi.fn();Object.defineProperties(region,{setPointerCapture:{configurable:true,value:vi.fn()},hasPointerCapture:{configurable:true,value:()=>true},releasePointerCapture:{configurable:true,value:release}})
 region.dispatchEvent(pointer('pointerdown',{pointerId:7,clientX:8,clientY:20,button:0,buttons:1,bubbles:true}))
 region.dispatchEvent(pointer('pointermove',{pointerId:7,clientX:24,clientY:60,button:0,buttons:1,bubbles:true}))
 send.mockClear()
 if(change==='replacement')node.value={...node.value,id:'replacement'}
 else if(change==='pointer-withdrawal')node.value={...node.value,pointer:false}
 else if(change==='collapse')visible.value=false
 else{app!.unmount();app=undefined}
 await nextTick();draw()
 expect(send.mock.calls.filter(([,event])=>event.kind==='pointer')).toEqual([[id,expect.objectContaining({kind:'pointer',type:'up'})]])
 expect(release).toHaveBeenCalledWith(7)
 if(change==='replacement'){
  send.mockClear();region.dispatchEvent(pointer('pointerdown',{pointerId:8,clientX:8,clientY:20,button:0,buttons:1,bubbles:true}))
  region.dispatchEvent(pointer('pointerup',{pointerId:8,clientX:8,clientY:20,button:0,bubbles:true}))
  expect(send.mock.calls.filter(([,event])=>event.kind==='pointer').map(([client,event])=>[client,event.type])).toEqual([['replacement','down'],['replacement','up']])
 }
})
