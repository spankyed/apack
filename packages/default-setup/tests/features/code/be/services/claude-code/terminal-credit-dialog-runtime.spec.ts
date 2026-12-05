import {createHash,randomUUID} from 'node:crypto'
import {stripVTControlCharacters} from 'node:util'
import {ClaudeNativeNoticeSchema} from '#features/code/common/native-notice.ts'
import {runInNewContext} from 'node:vm'
import {claudeTerminalModelPanelRuntime} from '#features/code/be/services/claude-code/terminal-model-panel-runtime.ts'

function fixture(){
 function wrapper(){}
 function credit(){}
 const hashes=new Map([[String(wrapper),'78992b85babbb53889dc3395168432c43d1f0d96d895324d1691d195539b0dea'],[String(credit),'385e89b554a9d862cc9899123dff7b2f50cbb75e2949cd1a0d1068428066d513']])
 const payload={overagesEnabled:false,model:'fable',modelName:'Fable'},item={id:'dialog',kind:'fable_overage_consent_prompt',payload}
 let open=[item],session='owned',store={getState:()=>({open})}
 const answer=vi.fn(),renderer={type:credit,memoizedProps:{variant:'mid-session',model:'fable',modelName:'Fable'}}
 const owner={type:wrapper,memoizedProps:{payload,answer},child:renderer}
 const notifications={current:undefined as {key:string;kind:string;text:string;jsx?:unknown}|undefined,queue:[] as unknown[]},view={kind:'main'}
 const binding={surface:'terminal',toolContext:()=>({dialogStore:store,getAppState:()=>({notifications})})}
 const n={runtime:{ey:()=>binding},questionOptions:{q:()=>session},themeRoots:{ai:()=>({get:()=>({container:{current:owner}})})}}
 const api=runInNewContext(claudeTerminalModelPanelRuntime+';({nativeCreditDialog,nativeModelPanelFrame,afterNativeModelAction,nativeCreditConsentResult})',{
  nativeViewFacts:()=>({view}),randomUUID,URL,stripVTControlCharacters,originalContext:undefined,process:{stdout:{}},AbortController,configUrl:'config',readFileSync:()=>JSON.stringify({sessionId:'owned'}),
  createHash:()=>({value:'',update(value:string){this.value=value;return this},digest(){return hashes.get(this.value)??createHash('sha256').update(this.value).digest('hex')}}),
 }) as {nativeCreditConsentResult(n:unknown):any;nativeCreditDialog(n:unknown):any;nativeModelPanelFrame(n:unknown,entry:unknown):unknown;afterNativeModelAction(n:unknown,entry:unknown,before:unknown,signal:AbortSignal):Promise<unknown>}
 return {api,n,item,owner,renderer,answer,notifications,view,read:()=>api.nativeCreditDialog(n),setOpen:(value:typeof open)=>{open=value},replaceStore:()=>{store={getState:()=>({open})}},changeSession:()=>{session='foreign'}}
}
it('admits the original mid-session root without a model command and reuses its entry',()=>{
 const f=fixture(),entry=f.read()
 expect(entry.kind).toBe('credit-dialog');expect(entry.commandName).toBeUndefined()
 expect(f.read()).toBe(entry);expect(f.api.nativeModelPanelFrame(f.n,entry)).toBe(f.owner)
 expect(f.answer).not.toHaveBeenCalled()
})
it('marks original settlement closed so native action polling can finish',()=>{
 const f=fixture(),entry=f.read();f.setOpen([]);entry.current()
 expect(entry.closed).toBe(true);expect(f.read()).toBeUndefined()
 expect(()=>f.api.nativeModelPanelFrame(f.n,entry)).toThrow('expired')
})
it.each(['session','store','replacement','answer'] as const)('rejects %s ownership changes before reusing a credit action',kind=>{
 const f=fixture(),entry=f.read()
 if(kind==='session')f.changeSession()
 if(kind==='store')f.replaceStore()
 if(kind==='replacement')f.setOpen([{...f.item}])
 if(kind==='answer')f.owner.memoizedProps.answer=vi.fn()
 expect(()=>f.api.nativeModelPanelFrame(f.n,entry)).toThrow()
 expect(f.answer).not.toHaveBeenCalled()
})
it('refuses a second dialog and foreign model renderer',()=>{
 const f=fixture(),entry=f.read();f.setOpen([f.item,{...f.item,id:'other'}])
 expect(()=>f.api.nativeModelPanelFrame(f.n,entry)).toThrow('replaced')
 f.setOpen([f.item]);f.renderer.memoizedProps.model='foreign'
 expect(()=>f.read()).toThrow('renderer changed')
})
it('does not admit an unknown wrapper or non-mid-session renderer',()=>{
 const f=fixture();f.owner.type=function unknown(){}
 expect(()=>f.read()).toThrow('not uniquely mounted')
 const g=fixture();g.renderer.memoizedProps.variant='model'
 expect(()=>g.read()).toThrow('renderer changed')
})

it('accepts original settlement discovered during the post-action read',async()=>{
 const f=fixture(),entry=f.read(),snapshot={revision:'last-native-frame'}
 f.setOpen([])
 await expect(f.api.afterNativeModelAction(f.n,entry,{snapshot},new AbortController().signal)).resolves.toEqual({snapshot})
 expect(entry.closed).toBe(true)
})
it('revalidates mid-session renderer ownership on every action frame',()=>{
 const f=fixture(),entry=f.read();f.renderer.memoizedProps.variant='model'
 expect(()=>f.api.nativeModelPanelFrame(f.n,entry)).toThrow('renderer changed')
})

it('shows only original current credit feedback without inventing persistence success or replaying queues',()=>{
 const f=fixture();f.setOpen([])
 f.notifications.current={key:'fable-consent-result',kind:'feedback',text:'Original credit result'}
 const result=f.api.nativeCreditConsentResult(f.n);expect(result).toMatchObject({kind:'credit_consent_result',paragraphs:['Original credit result']});expect(f.api.nativeCreditConsentResult(f.n).revision).toBe(result.revision)
 f.notifications.queue=[f.notifications.current];f.notifications.current=undefined;expect(f.api.nativeCreditConsentResult(f.n)).toBeUndefined()
 f.notifications.current={key:'fable-consent-result',kind:'feedback',text:'Original result',jsx:{}};expect(f.api.nativeCreditConsentResult(f.n)).toBeUndefined()
 delete f.notifications.current.jsx;f.view.kind='agent';expect(f.api.nativeCreditConsentResult(f.n)).toBeUndefined()
 f.view.kind='main';f.setOpen([f.item]);expect(f.api.nativeCreditConsentResult(f.n)).toBeUndefined()
})
it('fences payload mutations even when the original item object is reused',()=>{
 const f=fixture(),entry=f.read();f.item.payload.overagesEnabled=true
 expect(()=>f.api.nativeModelPanelFrame(f.n,entry)).toThrow('replaced')
})

it('reissues the native drawing when the original host renews its answer callback',()=>{
 const f=fixture(),old=f.read();f.owner.memoizedProps.answer=vi.fn()
 expect(()=>f.api.nativeModelPanelFrame(f.n,old)).toThrow('not uniquely mounted')
 const fresh=f.read();expect(fresh.revision).not.toBe(old.revision);expect(fresh.answer).toBe(f.owner.memoizedProps.answer)
 expect(f.api.nativeModelPanelFrame(f.n,fresh)).toBe(f.owner)
 expect(f.answer).not.toHaveBeenCalled()
})

it('preserves original external credit feedback and exposes only native HTTP links',()=>{
 const f=fixture();f.setOpen([]);const url='https://claude.ai/settings/usage?from=cc_cli_limit_message',text='Visit '+url+' to turn on usage credits.';f.notifications.current={key:'fable-consent-result',kind:'feedback',text};const result=f.api.nativeCreditConsentResult(f.n);expect(result.paragraphs).toEqual([text]);expect(result.links).toEqual([url]);expect(ClaudeNativeNoticeSchema.safeParse({...result,sessionId:randomUUID()}).success).toBe(true);
 for(const links of [['javascript:alert(1)'],['file:///tmp/credits'],Array(17).fill(url)])expect(ClaudeNativeNoticeSchema.safeParse({...result,sessionId:randomUUID(),links}).success).toBe(false)
})

it('retires a mounted model frame on policy change and remounts the original component', () => {
  const {wrapNativeModelPolicy, refreshNativeModelPolicy, checkNativeModelPolicy} = runInNewContext(
    claudeTerminalModelPanelRuntime + ';({wrapNativeModelPolicy,refreshNativeModelPolicy,checkNativeModelPolicy})',
  )
  const notify = vi.fn()
  let unsubscribe: (() => void) | undefined
  const n = {
    jsx: {e: (type: unknown, props: unknown, key: string) => ({type, props, key})},
    modelPolicyStore: {Ht(subscribe: (fn: () => void) => () => void, read: () => string) {
      unsubscribe ??= subscribe(notify)
      return read()
    }},
  }
  const original = {type: () => undefined, props: {onDone: vi.fn()}, key: 'original'}
  const wrapped = wrapNativeModelPolicy(n, original)
  const entry = {modelPolicyWrapped: true}
  const before = wrapped.type(wrapped.props)
  expect(before.type).toBe(original.type)
  expect(before.props).toBe(original.props)
  expect(() => checkNativeModelPolicy(entry, before)).not.toThrow()

  refreshNativeModelPolicy()
  expect(notify).toHaveBeenCalledTimes(1)
  expect(() => checkNativeModelPolicy(entry, before)).toThrow('policy is changing')
  const after = wrapped.type(wrapped.props)
  expect(after.key).not.toBe(before.key)
  expect(() => checkNativeModelPolicy(entry, after)).not.toThrow()

  unsubscribe?.()
  refreshNativeModelPolicy()
  expect(notify).toHaveBeenCalledTimes(1)
})
