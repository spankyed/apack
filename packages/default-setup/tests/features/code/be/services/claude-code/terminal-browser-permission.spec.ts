import vm from 'node:vm'
import { createHash, randomUUID } from 'node:crypto'
import { rewriteClaudeNativePlatformSelectors } from '#features/code/be/services/claude-code/native-platform-runtime.ts'
import { claudeTerminalBrowserPermissionRuntime } from '#features/code/be/services/claude-code/terminal-browser-permission-runtime.ts'
import { claudeTerminalPermissionOriginRuntime } from '#features/code/be/services/claude-code/terminal-permission-origin-runtime.ts'
import { ClaudeNativeNoticeSchema, isClaudeNativeNoticeDecision } from '#features/code/common/native-notice.ts'
function fixture(){
 const sessionId=randomUUID(),payload={requestId:'browser-request',toolName:'mcp__claude-in-chrome__navigate',verbPhrase:'navigate',input:{url:'https://review.example/release'},permissionResult:{behavior:'ask'},requestSource:undefined as {type:string; agentName?:string}|undefined},item={id:randomUUID(),kind:'permission_browser',payload},open=[item]
 const tCe=()=>{},Xe=()=>{},nQ=()=>{}
 const hashes=new Map([
  ['348a33f1ead463a4a6fb8cd44b40bcfc142906989dd2c78a1f7328263ed2d3d0',createHash('sha256').update(tCe.toString()).digest('hex')],
  ['e4dae558e89660907f9bba0c9481fcbc49b0b2efb6c32e5695b4799212e419a5',createHash('sha256').update(Xe.toString()).digest('hex')],
  ['4f062e0c5812db5e153e655fcf67082d44d8fda2c363f31e4892949c7c871345',createHash('sha256').update(nQ.toString()).digest('hex')],
 ])
 const control={options:[{value:'allow',label:'Allow'},{value:'allow-domain',label:'Allow all actions on review.example for this session'},{value:'deny',label:'Deny (esc)'}],onChange:vi.fn(()=>{open.splice(0)}),onCancel:vi.fn(()=>{open.splice(0)}),isDisabled:false}
 const row=Array(44).fill(undefined);row[22]='Original denial-limit explanation';row[24]='Original grant notice';row[27]='[withheld URL]';row[31]={type:Xe,props:control};row[43]={props:{title:'Claude in Chrome wants to navigate on review.example'}}
 const header={type:nQ,memoizedProps:{title:row[43].props.title,requestSource:payload.requestSource},updateQueue:{memoCache:{data:[Array(25).fill(undefined)]}}}
 const root={type:tCe,memoizedProps:{payload,answer:vi.fn(),wouldTakeAnswer:()=>true},updateQueue:{memoCache:{data:[row]}},child:undefined as typeof header|undefined},binding={surface:'terminal',toolContext:()=>({dialogStore:{getState:()=>({open})}})},n={themeRoots:{ai:()=>new Map([[undefined,{container:{current:root}}]])},questionOptions:{q:()=>sessionId}}
 let format=async(_n:unknown,value:string)=>value
 const runtime=vm.runInNewContext(rewriteClaudeNativePlatformSelectors(claudeTerminalPermissionOriginRuntime+claudeTerminalBrowserPermissionRuntime)+';({read:nativeBrowserPermission,project:projectNativeBrowserPermission,answer:answerNativeBrowserPermission})',{originalContext:binding,AbortController,process:{stdout:undefined},composerFunctionHashes:new WeakMap(),createHash,nativeFunctionName:(s:string)=>s,nativeFunctionHash:(s:string)=>hashes.get(s),configUrl:'private',readFileSync:()=>JSON.stringify({sessionId}),randomUUID,dialogRevisions:new Map(),nativeGenericPermissionText:(...args:Parameters<typeof format>)=>format(...args)})
 const request=(decision='browser_allow')=>({id:item.id,revision:runtime.read(n).revision,session_id:sessionId,decision})
 const showSource=()=>{
  const source={type:'subagent',agentName:'release-reviewer'}
  payload.requestSource=source;row[43].props.requestSource=source
  header.memoizedProps.requestSource=source
  const frame=header.updateQueue.memoCache.data[0]!
  frame[9]={props:{children:row[43].props.title}};frame[10]='from the release-reviewer agent'
  root.child=header
  return frame
 }
 return{runtime,n,open,item,payload,root,row,control,request,showSource,setFormat:(f:typeof format)=>{format=f}}
}
it.each([['browser_allow','allow'],['browser_domain','allow-domain'],['browser_deny','deny']])('delegates %s to the original browser choice without constructing permission updates',async(decision,value)=>{
 const f=fixture(),notice=ClaudeNativeNoticeSchema.parse(await f.runtime.project(f.n,f.runtime.read(f.n)));expect(notice.paragraphs).toEqual(['Original denial-limit explanation','Original grant notice','[withheld URL]']);expect(isClaudeNativeNoticeDecision(notice,decision)).toBe(true)
 const request=f.request(decision);f.runtime.answer(f.n,request);expect(f.control.onChange).toHaveBeenCalledExactlyOnceWith(value);expect(()=>f.runtime.answer(f.n,request)).toThrow('expired')
})
it('uses original cancellation without a fabricated allow/deny result',()=>{const f=fixture();f.runtime.answer(f.n,f.request('browser_cancel'));expect(f.control.onCancel).toHaveBeenCalledOnce();expect(f.control.onChange).not.toHaveBeenCalled()})
it('cannot grant a domain when the original renderer omits that option',async()=>{const f=fixture();f.control.options.splice(1,1);const notice=ClaudeNativeNoticeSchema.parse(await f.runtime.project(f.n,f.runtime.read(f.n)));expect(isClaudeNativeNoticeDecision(notice,'browser_domain')).toBe(false);expect(()=>f.runtime.answer(f.n,f.request('browser_domain'))).toThrow('unavailable');expect(f.control.onChange).not.toHaveBeenCalled()})
it('refuses a foreign session, mutated payload and replaced native control',()=>{const f=fixture(),request=f.request();expect(()=>f.runtime.answer(f.n,{...request,session_id:randomUUID()})).toThrow('expired');f.payload.verbPhrase='read';expect(()=>f.runtime.answer(f.n,request)).toThrow('expired');const current=f.request();f.row[31]={...f.row[31],props:{...f.control}};expect(()=>f.runtime.answer(f.n,current)).toThrow('expired');expect(f.control.onChange).not.toHaveBeenCalled()})
it('keeps unknown, disabled and not-yet-accepted native controls out of the desktop',()=>{const f=fixture();f.root.memoizedProps.wouldTakeAnswer=()=>false;expect(f.runtime.read(f.n).item).toBeUndefined();f.root.memoizedProps.wouldTakeAnswer=()=>true;f.control.isDisabled=true;expect(f.runtime.read(f.n).item).toBeUndefined();f.control.isDisabled=false;f.control.options[1]!.value='unknown';expect(()=>f.runtime.read(f.n)).toThrow('choices changed')})
it('rejects an unrelated tool and does not infer browser eligibility from URL-shaped input',()=>{const f=fixture();f.payload.toolName='mcp__research__navigate';expect(()=>f.runtime.read(f.n)).toThrow('payload changed')})
it('rechecks original dialog identity after formatting native URL/permission content',async()=>{const f=fixture(),d=f.runtime.read(f.n);f.setFormat(async(_n,text)=>{if(text==='[withheld URL]')f.open.splice(0);return text});await expect(f.runtime.project(f.n,d)).rejects.toThrow('changed while formatting')})
it('reports a native input refusal rather than acknowledging an unchanged dialog',()=>{const f=fixture();f.control.onChange=vi.fn();expect(()=>f.runtime.answer(f.n,f.request())).toThrow('did not accept');expect(f.control.onChange).toHaveBeenCalledOnce()})

it('includes the mounted native browser approval source in the disclosure',async()=>{
 const f=fixture();f.showSource()
 const notice=ClaudeNativeNoticeSchema.parse(await f.runtime.project(f.n,f.runtime.read(f.n)))
 expect(notice.paragraphs).toEqual(['from the release-reviewer agent','Original denial-limit explanation','Original grant notice','[withheld URL]'])
})
it('withholds a sourced offer before the original header mounts and refuses its old decision after origin changes',()=>{
 const f=fixture(),frame=f.showSource(),request=f.request()
 frame[10]='from the replacement agent'
 expect(()=>f.runtime.answer(f.n,request)).toThrow('expired')
 f.root.child=undefined
 expect(f.runtime.read(f.n).item).toBeUndefined()
 expect(f.control.onChange).not.toHaveBeenCalled()
})

it.each(['input guard', 'native selector', 'request-source header'] as const)('retires the old browser choice when the %s withdraws and returns', reason => {
 const f=fixture();f.showSource()
 const stale=f.request(),header=f.root.child
 if(reason==='input guard')f.root.memoizedProps.wouldTakeAnswer=()=>false
 if(reason==='native selector')f.control.isDisabled=true
 if(reason==='request-source header')f.root.child=undefined
 expect(f.runtime.read(f.n).item).toBeUndefined()
 f.root.memoizedProps.wouldTakeAnswer=()=>true;f.control.isDisabled=false;f.root.child=header
 expect(()=>f.runtime.answer(f.n,stale)).toThrow('expired')
 expect(f.control.onChange).not.toHaveBeenCalled()
 f.runtime.answer(f.n,f.request())
 expect(f.control.onChange).toHaveBeenCalledExactlyOnceWith('allow')
})

it('retires the old browser decision when the mounted source becomes ambiguous', () => {
 const f = fixture(), frame = f.showSource(), stale = f.request()
 const rows = f.root.child!.updateQueue.memoCache.data
 rows.push([...frame])
 expect(() => f.runtime.read(f.n)).toThrow('permission header is ambiguous')
 rows.pop()
 expect(() => f.runtime.answer(f.n, stale)).toThrow('expired')
 expect(f.control.onChange).not.toHaveBeenCalled()
 f.runtime.answer(f.n, f.request())
 expect(f.control.onChange).toHaveBeenCalledExactlyOnceWith('allow')
})
