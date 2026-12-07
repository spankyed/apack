<template>
  <div ref="region" :data-native-client="node.id" :data-native-plugin="node.plugin" tabindex="0" class="native-client relative min-w-0 overflow-hidden font-mono outline-none after:pointer-events-none after:absolute after:inset-0 focus-within:after:ring-1 focus-within:after:ring-inset focus-within:after:ring-blue-400" :style="style" @focus.self="focusKeyboard" @focusout="restoreFocusAfterMove" @click.capture="capturedClick" @auxclick.capture="capturedClick" @click="focusClient" @keydown="key" @pointerdown.capture="beginPointerClick" @pointerdown="pointer" @pointermove="pointer" @pointerup="pointer" @pointerenter="pointer" @pointerleave="pointer" @pointercancel="cancel" @lostpointercapture="cancel">
    <slot />
    <textarea v-if="visible && node.keys" :key="node.id" ref="textInput" :data-native-client-text-input="node.id" aria-label="Client text input" tabindex="-1" rows="1" maxlength="16384" autocomplete="off" autocapitalize="off" :spellcheck="false" class="pointer-events-none absolute left-0 top-0 h-px w-px resize-none overflow-hidden border-0 bg-transparent p-0 opacity-0" @compositionstart="compositionStart" @compositionupdate="compositionUpdate" @compositionend="compositionEnd" @input="textChanged" />
    <span v-if="compositionPreview" data-native-client-composition aria-hidden="true" class="pointer-events-none absolute bottom-0 left-0 max-w-full truncate rounded bg-neutral-800 px-1 text-neutral-100 underline decoration-blue-400">{{ compositionPreview }}</span>
    <span ref="measure" aria-hidden="true" class="pointer-events-none invisible absolute whitespace-pre" style="width:100ch;height:1lh">0</span>
  </div>
</template>
<script setup lang="ts">
import {computed,inject,ref,onMounted,onBeforeUnmount,watch,nextTick,type CSSProperties} from 'vue'
import {claudeClientInput,claudeClientReturnFocus,claudeNativeSiteVisible} from './native-client-input.ts'
import type {ClaudeUiNode} from '#features/code/be/services/claude-code/ui-presentation.ts'
import type {ClaudeUiClientInput} from '#features/code/be/services/claude-code/ui-controls.ts'
const props=defineProps<{node:Extract<ClaudeUiNode,{kind:'client'}>}>()
const emit = defineEmits<{ 'composition-change': [active: boolean] }>()
const visible=inject(claudeNativeSiteVisible,computed(()=>true))
const returnFocus=inject(claudeClientReturnFocus,undefined)
const send=inject(claudeClientInput,undefined),region=ref<HTMLElement|null>(null),textInput=ref<HTMLTextAreaElement|null>(null),compositionPreview=ref(''),measure=ref<HTMLElement|null>(null)
const dimension=(value:number|string|undefined,unit:string)=>typeof value==='number'?`${value}${unit}`:value
const style=computed<CSSProperties>(()=>({width:dimension(props.node.layout?.width,'ch')??'fit-content',height:dimension(props.node.layout?.height,'lh'),flexGrow:props.node.layout?.flexGrow,maxWidth:'100%'}))
let live=true,composing=false,compositionClient:string|undefined,completedComposition:string|undefined
function focusKeyboard(){if(visible.value&&props.node.keys)textInput.value?.focus({preventScroll:true})}
type ClientPosition = { element: HTMLElement; parent: HTMLElement | null; previous: Element | null; next: Element | null }
function position(element: HTMLElement): ClientPosition {
 return { element, parent: element.parentElement, previous: element.previousElementSibling, next: element.nextElementSibling }
}
function boxPositions() {
 const positions: ClientPosition[] = []
 for (let element = region.value; element && !element.hasAttribute('data-native-scroll-content'); element = element.parentElement) {
  if (element === region.value || element.classList.contains('native-box')) positions.push(position(element))
 }
 return positions
}
let compositionPositions: ClientPosition[] = []
let compositionFocusFrame: number | undefined
function restoreFocusAfterMove(event: FocusEvent) {
 const element = region.value, target = event.target
 if (event.relatedTarget || !element || target !== element && target !== textInput.value || !(target instanceof HTMLElement)) return
 const current = position(element)
 // A keyed Client can lose focus when its own DOM position changes.
 queueMicrotask(() => {
  if (!live || !visible.value || !props.node.keys || region.value !== element || !target.isConnected
    || !document.hasFocus() || document.activeElement !== document.body) return
  if (moved([current])) target.focus({ preventScroll: true })
 })
}

function moved(positions: ClientPosition[]) {
 return positions.every(({ element, parent }) => element.parentElement === parent)
  && positions.some(({ element, previous, next }) => element.previousElementSibling !== previous || element.nextElementSibling !== next)
}
function cancelCompositionFocus() {
 if (compositionFocusFrame !== undefined) cancelAnimationFrame(compositionFocusFrame)
 compositionFocusFrame = undefined
}

function cancelComposition(){
 const wasComposing = composing
 compositionPreview.value='';composing=false;compositionClient=undefined;completedComposition=undefined
 compositionPositions=[];cancelCompositionFocus()
 if(textInput.value)textInput.value.value=''
 if(wasComposing)emit('composition-change',false)
}
function commitText(text:string){if(!live||!visible.value||!props.node.keys)return;for(const character of text)send?.(props.node.id,{kind:'key',key:character===' '?'space':character==='\n'?'return':character==='\t'?'tab':character})}
// Late input and composition events belong to the textarea that owned the preedit.
function ownsTextInput(event:Event){
 const input=textInput.value
 return live&&visible.value&&props.node.keys&&input!==null&&event.target===input&&input.dataset.nativeClientTextInput===props.node.id
}
function compositionStart(event:CompositionEvent){if(!ownsTextInput(event))return;cancelCompositionFocus();compositionPositions=boxPositions();compositionPreview.value='';composing=true;compositionClient=props.node.id;completedComposition=undefined;emit('composition-change',true)}
function compositionUpdate(event:CompositionEvent){if(ownsTextInput(event)&&compositionClient===props.node.id)compositionPreview.value=event.data}
function compositionEnd(event:CompositionEvent){
 if(!ownsTextInput(event))return
 compositionPreview.value=''
 const text=event.data,current=compositionClient===props.node.id
 composing=false;compositionClient=undefined;completedComposition=current && text ? text : undefined
 if(textInput.value)textInput.value.value=''
 if(current){
  const positions=compositionPositions, input=textInput.value
  compositionPositions=[]
  commitText(text);emit('composition-change',false)
  // The emitted event unlocks the keyed ancestor order. Blink can blur the same
  // textarea during that update after compositionend has already returned.
  compositionFocusFrame=requestAnimationFrame(()=>{
   compositionFocusFrame=undefined
   if (input && input===textInput.value && input.isConnected && live && visible.value && props.node.keys
     && document.hasFocus() && document.activeElement===document.body && moved(positions)) input.focus({preventScroll:true})
  })
 }
}
function textChanged(event:Event){
 if(!ownsTextInput(event))return
 const input=event as InputEvent;if(composing||input.isComposing){compositionPreview.value=textInput.value?.value||input.data||'';return}
 const text=textInput.value?.value||input.data||''
 if(textInput.value)textInput.value.value=''
 const fromComposition = input.inputType === 'insertCompositionText' || input.inputType === 'insertFromComposition'
 const duplicate = fromComposition && text === completedComposition
 completedComposition = undefined
 // A paste or ordinary insertion may intentionally repeat the just-committed text.
 if (duplicate) return
 commitText(text)
}
let pointerClickSuppression: 'cancelled' | 'retired' | undefined
let lastPointer={x:0,y:0}
let observer:ResizeObserver|undefined,frame:number|undefined,lastLayout='',captured:HTMLElement|undefined,pointerId:number|undefined,pending:Extract<ClaudeUiClientInput,{kind:'pointer'}>|undefined
const cell=()=>({width:Math.max(1,(measure.value?.getBoundingClientRect().width??800)/100),height:Math.max(1,measure.value?.getBoundingClientRect().height||20)})
function layout(){
 frame=undefined;const element=region.value;if(!element||!visible.value)return
 // clientWidth rounds to whole pixels: an intrinsic five-cell region can become four cells.
 const size=cell(),bounds=element.getBoundingClientRect(),style=getComputedStyle(element)
 const width=Math.max(0,bounds.width-(parseFloat(style.borderLeftWidth)||0)-(parseFloat(style.borderRightWidth)||0))
 const height=Math.max(0,bounds.height-(parseFloat(style.borderTopWidth)||0)-(parseFloat(style.borderBottomWidth)||0))
 // Blink quantizes layout to 1/64 CSS px; don't lose a whole cell at that boundary.
 const quantum=1/64
 const event={kind:'resize' as const,columns:Math.floor((width+quantum)/size.width),rows:Math.floor((height+quantum)/size.height)},encoded=JSON.stringify(event)
 if(encoded!==lastLayout){lastLayout=encoded;send?.(props.node.id,event)}
}
function schedule(){if(frame===undefined)frame=requestAnimationFrame(()=>{layout();flush()})}
function flush(){if(pending){send?.(props.node.id,pending);pending=undefined}}
function beginPointerClick(){
 if(pointerId===undefined)pointerClickSuppression=undefined
}
function capturedClick(event:MouseEvent){
 const suppression=pointerClickSuppression
 if(!suppression||event.detail===0)return
 pointerClickSuppression=undefined
 event.preventDefault()
 event.stopImmediatePropagation()
 if(suppression==='cancelled')focusClient(event)
}
function focusClient(event:MouseEvent){if(visible.value&&props.node.keys&&event.target instanceof HTMLElement&&!event.target.closest('input,textarea,select'))region.value?.focus({preventScroll:true})}
function key(event:KeyboardEvent){
 if(!visible.value||(event.target!==region.value&&event.target!==textInput.value)||composing||event.isComposing||event.key==='Process'||event.key==='Dead')return
 completedComposition=undefined
 const terminal=region.value?.closest('[data-native-placement="InfoNotice"],[data-native-placement="TurnDuration"]')
 if(event.key==='Escape'){if(terminal&&returnFocus){event.preventDefault();event.stopPropagation();returnFocus();}return}
 if(!props.node.keys)return
 if(event.ctrlKey&&['c','d'].includes(event.key.toLowerCase())){const site=region.value?.closest<HTMLElement>('.native-extension-surface');if(site)site.focus({preventScroll:true});else if(terminal&&returnFocus){event.preventDefault();event.stopPropagation();returnFocus();}else {textInput.value?.blur();region.value?.blur()}return}
 if(['Shift','Control','Alt','Meta','AltGraph','CapsLock','NumLock','ScrollLock'].includes(event.key))return
 const names:Record<string,string>={' ':'space',ArrowUp:'up',ArrowDown:'down',ArrowLeft:'left',ArrowRight:'right',Enter:'return',Tab:'tab',Backspace:'backspace',Delete:'delete',PageUp:'pageup',PageDown:'pagedown',Home:'home',End:'end'}
 const name=names[event.key]??event.key;if(name.length>32)return
 event.preventDefault();event.stopPropagation();send?.(props.node.id,{kind:'key',key:name,...(event.ctrlKey?{ctrl:true as const}:{}),...(event.shiftKey?{shift:true as const}:{}),...(event.metaKey||event.altKey?{meta:true as const}:{})})
}
function pointer(event:PointerEvent){
 if(!visible.value||!props.node.pointer||!region.value)return
 if(event.type==='pointerup'&&pointerId===undefined)return
 if(pointerId!==undefined&&event.pointerId!==pointerId)return
 const types:Record<string,Extract<ClaudeUiClientInput,{kind:'pointer'}>['type']>={pointerdown:'down',pointermove:'move',pointerup:'up',pointerenter:'enter',pointerleave:'leave'},type=types[event.type];if(!type)return
 const bounds=region.value.getBoundingClientRect(),size=cell(),x=(event.clientX-bounds.left)/size.width,y=(event.clientY-bounds.top)/size.height
 const buttons=['left','middle','right'] as const,button=(type==='down'||type==='up'||pointerId!==undefined)?buttons[event.button]??(event.buttons&1?'left':event.buttons&2?'right':event.buttons&4?'middle':undefined):undefined
 if(!['enter','leave'].includes(type))lastPointer={x:Math.floor(x),y:Math.floor(y)}
 const input:Extract<ClaudeUiClientInput,{kind:'pointer'}>={kind:'pointer',type,...lastPointer,...(!['enter','leave'].includes(type)?{fine:{x,y}}:{}),...(button?{button}:{}),...(event.ctrlKey?{ctrl:true}:{}),...(event.shiftKey?{shift:true}:{}),...(event.altKey?{alt:true}:{})}
 if(type==='down'){
  const target=event.target instanceof HTMLElement?event.target:region.value
  if(!target.closest('button,input,textarea,select,a'))region.value.focus({preventScroll:true})
  target.setPointerCapture?.(event.pointerId);captured=target;pointerId=event.pointerId
 }
 if(type==='move'){pending=input;schedule()}else{flush();send?.(props.node.id,input)}
 if(pointerId!==undefined){event.stopPropagation();if(type==='move')event.preventDefault()}
 if(type==='up'){
  const action=captured?.closest('button,a'),hit=action&&document.elementFromPoint(event.clientX,event.clientY)
  pointerClickSuppression=action&&!action.contains(hit||null)?'cancelled':undefined
  release()
 }
}
function release(){
 const target=captured,id=pointerId
 captured=undefined;pointerId=undefined
 if(id!==undefined&&target?.hasPointerCapture?.(id))target.releasePointerCapture(id)
}
function cancel(event:PointerEvent){
 if(!live||!visible.value||!props.node.pointer||pointerId!==event.pointerId)return
 if(event.type==='lostpointercapture'&&event.target!==captured)return
 pointerClickSuppression=captured?.closest('button,a')?'cancelled':undefined
 flush()
 send?.(props.node.id,{kind:'pointer',type:'up',...lastPointer})
 release()
 event.stopPropagation()
}
/** Retiring a drawing drops queued movement; only its captured Client may receive the release. */
function retirePointer(clientId=props.node.id){
 pending=undefined
 // Releasing capture can still leave a browser click queued for the control.
 if(pointerId!==undefined&&captured?.closest('button,a'))pointerClickSuppression='retired'
 if(frame!==undefined){cancelAnimationFrame(frame);frame=undefined}
 if(pointerId!==undefined)send?.(clientId,{kind:'pointer',type:'up',...lastPointer})
 release()
}
function retireClient(clientId=props.node.id){cancelComposition();retirePointer(clientId);textInput.value?.blur();region.value?.blur()}
watch(visible,value=>{
 if(value){lastLayout='';void nextTick(schedule);return}
 retireClient()
},{flush:'sync'})
onMounted(()=>{observer=typeof ResizeObserver==='undefined'?undefined:new ResizeObserver(schedule);if(region.value)observer?.observe(region.value);schedule()})
watch(()=>props.node.id,(_current,previous)=>{retireClient(previous);lastPointer={x:0,y:0};lastLayout='';void nextTick(schedule)},{flush:'sync'})
watch(()=>props.node.keys,enabled=>{
 if(!enabled){
  cancelComposition()
  // Removing a focused proxy otherwise restarts the page's Tab order at the body.
  if(visible.value&&document.activeElement===textInput.value)region.value?.focus({preventScroll:true})
 }else{
  void nextTick(()=>{
   if(live&&document.activeElement===region.value)focusKeyboard()
  })
 }
},{flush:'sync'})
watch(()=>props.node.pointer,value=>{if(!value){retirePointer();void nextTick(schedule)}},{flush:'sync'})
onBeforeUnmount(()=>{live=false;retireClient();observer?.disconnect()})
</script>
