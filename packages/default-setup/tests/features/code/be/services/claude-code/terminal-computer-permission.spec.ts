import vm from 'node:vm'
import { createHash, randomUUID } from 'node:crypto'
import { rewriteClaudeNativePlatformSelectors } from '#features/code/be/services/claude-code/native-platform-runtime.ts'
import { claudeTerminalComputerPermissionRuntime } from '#features/code/be/services/claude-code/terminal-computer-permission-runtime.ts'
import { ClaudeNativeNoticeSchema, isClaudeNativeNoticeDecision } from '#features/code/common/native-notice.ts'
function fixture(os=false){
 const sessionId=randomUUID(),payload={apps:[],requestedFlags:{clipboardRead:true},...(os?{tccState:{accessibility:false,screenRecording:false}}:{})},item={id:randomUUID(),kind:'computer_use_approval',payload},open=[item]
 const gke=()=>{},hke=()=>{},Xe=()=>{},hashes=new Map([['78ec867cab44009bbbf455f7b5213729232bf0728e3a2ddeb9253328ab793d57',createHash('sha256').update(gke.toString()).digest('hex')],['77608fdd68458defcd0a0162882bcc1275263731ac952f2fbef47086653fce16',createHash('sha256').update(hke.toString()).digest('hex')],['e4dae558e89660907f9bba0c9481fcbc49b0b2efb6c32e5695b4799212e419a5',createHash('sha256').update(Xe.toString()).digest('hex')]])
 const control={options:os?[{value:'open_accessibility',label:'Open Accessibility'},{value:'open_screen_recording',label:'Open Screen Recording'},{value:'retry',label:'Try again'}]:[{value:'deny',label:'Deny'},{value:'allow_all',label:'Allow for this session (1 app)'}],refuseInput:vi.fn(()=>false),onChange:vi.fn((value:string)=>{if(!value.startsWith('open_'))open.splice(0)}),onCancel:vi.fn(()=>{open.splice(0)}),isDisabled:false}
 const row=Array(os?39:79).fill(undefined),selectorSlot=os?32:69,panelSlot=os?38:78
 row[selectorSlot]={type:Xe,props:control};row[panelSlot]={props:{title:os?'Computer Use needs macOS permissions':'Computer Use wants to control these apps'}}
 if(os){row[26]='Accessibility not granted / Screen Recording not granted';row[27]='Original restart guidance'}else{row[46]='Original reason';row[56]='Original visible apps and hidden-app warning';row[58]='Original requested clipboard flags';row[60]='Original apps hidden while Claude works'}
 const root={type:os?gke:hke,memoizedProps:{request:payload,tccState:payload.tccState,onDone:vi.fn(),wouldTakeAnswer:()=>true},updateQueue:{memoCache:{data:[row]}}},binding={surface:'terminal',toolContext:()=>({dialogStore:{getState:()=>({open})}})},n={themeRoots:{ai:()=>new Map([[undefined,{container:{current:root}}]])},questionOptions:{q:()=>sessionId}}
 let format=async(_n:unknown,value:string)=>value
 const runtime=vm.runInNewContext(rewriteClaudeNativePlatformSelectors(claudeTerminalComputerPermissionRuntime)+';({read:nativeComputerPermission,project:projectNativeComputerPermission,answer:answerNativeComputerPermission})',{originalContext:binding,AbortController,process:{stdout:undefined},composerFunctionHashes:new WeakMap(),createHash,nativeFunctionName:(s:string)=>s,nativeFunctionHash:(s:string)=>hashes.get(s),configUrl:'private',readFileSync:()=>JSON.stringify({sessionId}),randomUUID,dialogRevisions:new Map(),nativeGenericPermissionText:(...args:Parameters<typeof format>)=>format(...args)})
 const request=(decision='computer_allow')=>({id:item.id,revision:runtime.read(n).revision,session_id:sessionId,decision})
 return{runtime,n,open,item,payload,root,row,control,selectorSlot,request,setFormat:(f:typeof format)=>{format=f}}
}
it.each([['computer_allow','allow_all'],['computer_deny','deny']])('delegates %s and preserves all original app warnings and deny default',async(decision,value)=>{
 const f=fixture(),notice=ClaudeNativeNoticeSchema.parse(await f.runtime.project(f.n,f.runtime.read(f.n)));expect(notice.kind).toBe('computer_use_approval');expect(notice.paragraphs).toEqual(['Original reason','Original visible apps and hidden-app warning','Original requested clipboard flags','Original apps hidden while Claude works']);expect('preferredChoice'in notice&&notice.preferredChoice).toBe('computer_deny');expect(isClaudeNativeNoticeDecision(notice,decision)).toBe(true);expect(isClaudeNativeNoticeDecision(notice,'computer_accessibility')).toBe(false)
 const request=f.request(decision);f.runtime.answer(f.n,request);expect(f.control.onChange).toHaveBeenCalledExactlyOnceWith(value);expect(()=>f.runtime.answer(f.n,request)).toThrow('expired')
})
it.each([['computer_accessibility','open_accessibility'],['computer_screen_recording','open_screen_recording']])('delegates %s without pretending OS consent settled',async(decision,value)=>{
 const f=fixture(true),notice=ClaudeNativeNoticeSchema.parse(await f.runtime.project(f.n,f.runtime.read(f.n)));expect(notice.paragraphs).toEqual(['Accessibility not granted / Screen Recording not granted','Original restart guidance']);expect(isClaudeNativeNoticeDecision(notice,'computer_allow')).toBe(false)
 f.runtime.answer(f.n,f.request(decision));expect(f.control.onChange).toHaveBeenCalledExactlyOnceWith(value);expect(f.open).toHaveLength(1)
 f.runtime.answer(f.n,f.request('computer_retry'));expect(f.open).toHaveLength(0)
})
it.each([false,true])('delegates original Cancel in OS phase=%s',os=>{const f=fixture(os);f.runtime.answer(f.n,f.request('computer_cancel'));expect(f.control.onCancel).toHaveBeenCalledOnce();expect(f.control.onChange).not.toHaveBeenCalled()})
it('never offers an OS permission already granted and rejects a foreign-phase choice',async()=>{const f=fixture(true);f.payload.tccState!.accessibility=true;f.control.options.shift();const notice=ClaudeNativeNoticeSchema.parse(await f.runtime.project(f.n,f.runtime.read(f.n)));expect(isClaudeNativeNoticeDecision(notice,'computer_accessibility')).toBe(false);expect(()=>f.runtime.answer(f.n,f.request('computer_accessibility'))).toThrow('unavailable');expect(f.control.onChange).not.toHaveBeenCalled()})
it('does not consume input grace during polling and refuses both choice and Cancel while native blocks input',()=>{const f=fixture();const request=f.request();expect(f.control.refuseInput).not.toHaveBeenCalled();f.control.refuseInput.mockReturnValue(true);expect(()=>f.runtime.answer(f.n,request)).toThrow('not ready');expect(()=>f.runtime.answer(f.n,{...request,decision:'computer_cancel'})).toThrow('not ready');expect(f.control.onChange).not.toHaveBeenCalled();expect(f.control.onCancel).not.toHaveBeenCalled()})
it('refuses foreign-session, changed-payload and replaced-control decisions',()=>{const f=fixture(),request=f.request();expect(()=>f.runtime.answer(f.n,{...request,session_id:randomUUID()})).toThrow('expired');f.payload.requestedFlags.clipboardRead=false;expect(()=>f.runtime.answer(f.n,request)).toThrow('expired');const fresh=f.request();f.row[f.selectorSlot]={...f.row[f.selectorSlot],props:{...f.control}};expect(()=>f.runtime.answer(f.n,fresh)).toThrow('expired');expect(f.control.onChange).not.toHaveBeenCalled()})
it('refuses retired native admission and unknown choices',()=>{const f=fixture();f.root.memoizedProps.wouldTakeAnswer=()=>false;expect(f.runtime.read(f.n).item).toBeUndefined();f.root.memoizedProps.wouldTakeAnswer=()=>true;f.control.options[1]!.value='unknown';expect(()=>f.runtime.read(f.n)).toThrow('choices changed')})
it('rechecks lifetime after asynchronous native text formatting',async()=>{const f=fixture(),d=f.runtime.read(f.n);f.setFormat(async(_n,text)=>{f.open.splice(0);return text});await expect(f.runtime.project(f.n,d)).rejects.toThrow('changed while formatting')})
it('does not acknowledge a refused settling action',()=>{const f=fixture();f.control.onChange=vi.fn();expect(()=>f.runtime.answer(f.n,f.request())).toThrow('did not accept')})

it.each([
 [false,'input guard'],[false,'native selector'],[true,'input guard'],[true,'native selector'],
] as const)('retires a computer consent choice after native withdrawal (OS phase %s, %s)',(os,reason)=>{
 const f=fixture(os),decision=os?'computer_retry':'computer_allow',stale=f.request(decision)
 if(reason==='input guard')f.root.memoizedProps.wouldTakeAnswer=()=>false
 else f.control.isDisabled=true
 expect(f.runtime.read(f.n).item).toBeUndefined()
 f.root.memoizedProps.wouldTakeAnswer=()=>true;f.control.isDisabled=false
 expect(()=>f.runtime.answer(f.n,stale)).toThrow('expired')
 expect(f.control.onChange).not.toHaveBeenCalled()
 f.runtime.answer(f.n,f.request(decision))
 expect(f.control.onChange).toHaveBeenCalledExactlyOnceWith(os?'retry':'allow_all')
})
