import { claudeTerminalTaskRuntime } from '#features/code/be/services/claude-code/terminal-task-runtime.ts'
import vm from 'node:vm'
import { createHash } from 'node:crypto'
import { claudeTerminalToolGroupRuntime, claudeTerminalToolGroupDrawingRuntime } from '#features/code/be/services/claude-code/terminal-tool-group-runtime.ts'
function fixture(){
 const output={},component=()=>{},call={type:'tool_use',id:'one',name:'Read',input:{file_path:'original.txt'}},result={type:'user',toolUseResult:{file:'original'},interrupted:false}
 const props={message:{type:'collapsed_read_search',uuid:'native-group',messages:[{type:'assistant',message:{content:[call]}}]},lookups:{toolResultByToolUseID:new Map([['one',result]]),erroredToolUseIDs:new Set()},inProgressToolUseIDs:new Set(['one']),isActiveCollapsedGroup:true}
 const fiber:any={type:component,memoizedProps:props},state:{viewingAgentTaskId?:string}={}
 const agentTranscript: { messages: unknown[] } = { messages: [] }
 const normalizeId=vi.fn((id:string,index:number)=>id.slice(0,24)+index.toString(16).padStart(12,'0'))
 const n={runtime:{rQt:normalizeId},themeRoots:{ai:()=>new Map([[output,{container:{current:fiber}}]])},toolRendering:{h3:component},engine:{aK:{isInterruptedCall:(row:any)=>row?.interrupted===true}},nativeClients:{release:vi.fn(),suspend:vi.fn()}}
 const publish=vi.fn(),f=vm.runInNewContext(`${claudeTerminalTaskRuntime};${claudeTerminalToolGroupRuntime};({groups:nativeToolGroups,list:nativeToolGroupList,frames:toolGroupFrames,check:currentToolGroupAction,draw:toolGroupDrawing,press:runToolGroupAction,refresh:refreshNativeToolGroups})`,{process:{stdout:output},createHash,AbortController,originalContext:{toolContext:()=>({getAppState:()=>state, taskRegistry:{get:(id:string)=>id==='agent'?{id,type:'local_agent'}:undefined,getTranscript:()=>agentTranscript}}),messages:()=>[{type:'assistant',uuid:'prior-answer'},{type:'user',uuid:'notification'}]},clients:new Set(['view']),clientViewCurrent:()=>true,instanceLifetimes:{active:(_request:any,revision:number)=>revision===1},randomUUID:()=> 'scope',nativeDrawingUsesEngine:(tree:any)=>tree.type==='engine',publish})
 return{n,f,props,fiber,state,call,result,publish,agentTranscript,normalizeId}
}
it('reads original group identity, first tool blocks, running/results and refuses selected Agent fallback',()=>{
 const x=fixture(),group=x.f.groups(x.n).get('native-group')
 expect(group).toMatchObject({id:'native-group',isActive:true,calls:[{tool_use_id:'one',tool:'Read',input:x.call.input,isRunning:true,isErrored:false,isInterrupted:false,output:x.result.toolUseResult}]})
 expect(x.f.list(x.n,'view')[0]).toMatchObject({id:'native-group',members:[{toolUseId:'one',revision:expect.any(String)}],usesEngine:true,initialized:false,isExpanded:false})
 x.state.viewingAgentTaskId='agent';expect(x.f.groups(x.n).size).toBe(0)
})
it('exposes the mounted Agent group only while its calls match the selected transcript',()=>{
 const x=fixture()
 const mounted={...x.props.message.messages[0]!,uuid:'agent-assistant'}
 Object.assign(x.props.message,{messages:[mounted]})
 x.state.viewingAgentTaskId='agent'
 x.agentTranscript.messages=[mounted]
 const group=x.f.groups(x.n).get('native-group')
 expect(group.calls.map((call: { tool_use_id: string })=>call.tool_use_id)).toEqual(['one'])
 x.agentTranscript.messages=[{...mounted,uuid:'previous-assistant'}]
 expect(x.f.groups(x.n).size).toBe(0)
 x.agentTranscript.messages=[{...mounted,message:{content:[{...x.call,input:{file_path:'other.txt'}}]}}]
 expect(x.f.groups(x.n).size).toBe(0)
})
it('uses original display identities to bind a mixed selected-Agent group to its saved tool blocks',()=>{
 const x=fixture(),uuid='24be904a-3c35-4981-9793-cbe7a6c19d46'
 const narration={type:'text',text:'I will read the release notes.'}
 const other={...x.call,id:'another',input:{file_path:'second.txt'}}
 const row=(content:unknown[])=>({uuid,type:'assistant',message:{id:'native-reply',content}})
 const first={...row([x.call]),uuid:'24be904a-3c35-4981-9793-000000000001'}
 const second={...row([other]),uuid:'24be904a-3c35-4981-9793-000000000002'}
 Object.assign(x.props.message,{messages:[first,second]})
 x.state.viewingAgentTaskId='agent'
 const source=row([narration,x.call,other])
 x.agentTranscript.messages=[source]
 expect(x.f.groups(x.n).get('native-group')?.calls.map((call:{tool_use_id:string})=>call.tool_use_id)).toEqual(['one','another'])
 expect(x.normalizeId).toHaveBeenCalledWith(uuid,2)
 x.agentTranscript.messages=[row([narration,x.call,x.call])]
 expect(x.f.groups(x.n).size).toBe(0)
 x.agentTranscript.messages=[{...source,isMeta:true}]
 expect(x.f.groups(x.n).size).toBe(0)
 x.agentTranscript.messages=[row([narration,{...x.call,input:{file_path:'stale.txt'}},other])]
 expect(x.f.groups(x.n).size).toBe(0)
 x.agentTranscript.messages=[source,{...source,uuid:'24be904a-3c35-4981-9793-112233445566'}]
 expect(x.f.groups(x.n).size).toBe(0)
 x.agentTranscript.messages=[{...source,message:{...source.message,id:'foreign-reply'}}]
 expect(x.f.groups(x.n).size).toBe(0)
})
it('deduplicates identical original fibers and refuses contradictory or repeated membership',()=>{
 const x=fixture();x.fiber.sibling={...x.fiber};expect(x.f.groups(x.n).size).toBe(1)
 x.fiber.sibling.memoizedProps={...x.props,isActiveCollapsedGroup:false};expect(x.f.groups(x.n).size).toBe(0)
 delete x.fiber.sibling;x.props.message.messages.push(x.props.message.messages[0]!);expect(x.f.groups(x.n).size).toBe(0)
})
it('keeps expansion per client and consumes current disclosure actions without executing a tool',()=>{
 const x=fixture(),group=x.f.groups(x.n).get('native-group'),key=JSON.stringify(['view','native-group'])
 x.f.frames.set(key,{clientId:'view',id:'native-group',revision:group.revision,expanded:false,shownExpanded:false,needsRender:false})
 const tree=x.f.draw({client_id:'view',instance_id:'native-group'},{type:'engine'},1),button=tree.children[0],request={subtype:'ui_press',client_id:'view',component:'ToolGroup',instance_id:'native-group',instance_revision:1,key:'expand-group',...button.press}
 expect(x.f.press(x.n,{...request,client_id:'foreign'},new AbortController())).toEqual({handled:false})
 expect(x.f.press(x.n,{...request,instance_revision:2},new AbortController())).toEqual({handled:false})
 expect(x.f.press(x.n,request,new AbortController())).toEqual({handled:true})
 expect(x.f.list(x.n,'view')[0].isExpanded).toBe(true);expect(x.f.list(x.n,'other')[0].isExpanded).toBe(false)
 expect(x.f.press(x.n,request,new AbortController())).toEqual({handled:false})
 x.result.interrupted=true;expect(()=>x.f.check(x.n,request)).toThrow('changed or expired')
 x.f.refresh(x.n);expect(x.n.nativeClients.suspend).toHaveBeenCalledWith([{surface:'desktop',component:'ToolGroup',requestId:'native-group'}])
 expect(x.call.input).toEqual({file_path:'original.txt'})
})

it('retires group Client work and reports one invalidation when source traversal cannot establish ownership',()=>{
 const x=fixture();x.f.frames.set('frame',{clientId:'view',id:'native-group',revision:'old',expanded:false,shownExpanded:false})
 let node=x.fiber;for(let i=0;i<4096;i++){node.child={};node=node.child}
 x.f.refresh(x.n);expect(x.n.nativeClients.release).toHaveBeenCalledWith('view','ToolGroup','native-group');expect(x.publish).toHaveBeenCalledOnce()
 x.f.refresh(x.n);expect(x.publish).toHaveBeenCalledOnce()
})

// Native summary metadata can change without changing tool calls.
it('retires disclosure actions when original summary metadata changes with stable calls',()=>{
 const x=fixture(),message=x.props.message as typeof x.props.message & {agentCount?:number;latestThinkingSummary?:string}
 const original=x.f.groups(x.n).get('native-group'),key=JSON.stringify(['view','native-group'])
 x.f.frames.set(key,{clientId:'view',id:'native-group',revision:original.revision,expanded:false,shownExpanded:false})
 const button=x.f.draw({client_id:'view',instance_id:'native-group'},{type:'engine'},1).children[0]
 const request={subtype:'ui_press',client_id:'view',component:'ToolGroup',instance_id:'native-group',instance_revision:1,key:'expand-group',...button.press}
 message.agentCount=2;message.latestThinkingSummary='Reviewing release compatibility'
 const updated=x.f.groups(x.n).get('native-group')
 expect(updated.calls).toEqual(original.calls)
 expect(updated.revision).not.toBe(original.revision)
 expect(()=>x.f.check(x.n,request)).toThrow('changed or expired')
 expect(x.f.press(x.n,request,new AbortController())).toEqual({handled:false})
 x.f.refresh(x.n)
 expect(x.n.nativeClients.suspend).toHaveBeenCalledWith([{surface:'desktop',component:'ToolGroup',requestId:'native-group'}])
})

it('keeps original notification-only group identity and preceding canonical anchors without inventing calls',()=>{
 const x=fixture();x.props.message.messages.splice(0)
 x.props.message.messages.push({type:'user',uuid:'notification',message:{content:[]}} as any)
 const group=x.f.groups(x.n).get('native-group')
 expect(group.calls).toEqual([])
 expect(group.anchorIds).toEqual(['prior-answer'])
 expect(x.f.list(x.n,'view')[0]).toMatchObject({id:'native-group',members:[],anchorIds:['prior-answer']})
 ;(x.props.message.messages[0] as any).uuid='unknown'
 expect(x.f.groups(x.n).size).toBe(0)
})

it('leaves the terminal-only disclosure hint out of the Agent desktop summary', async ()=>{
 const runtime=claudeTerminalToolGroupDrawingRuntime.slice(claudeTerminalToolGroupDrawingRuntime.indexOf('async function formatNativeToolGroup'))
 const format=vm.runInNewContext(runtime+';formatNativeToolGroup',{
  nativeToolGroupDefaultDrawing:()=>({}),nativeThemeProvider:()=>({}),process:{stdout:{}},
 })
 const native={jsx:{e:()=>({})},staticRender:{v6e:async()=>'Read 2 files (ctrl+o to expand)'}}
 await expect(format(native,{inAgentView:true})).resolves.toBe('Read 2 files')
 await expect(format(native,{inAgentView:false})).resolves.toBe('Read 2 files (ctrl+o to expand)')
})
