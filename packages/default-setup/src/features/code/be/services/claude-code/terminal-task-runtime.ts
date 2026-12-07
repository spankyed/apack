import { CLAUDE_BACKGROUND_AGENT_TEXT_MAX_LENGTH } from '../../../common/native-prompt-limits.ts'
import { ClaudeNativeManagedTaskTypeSchema } from '../../../common/native-managed-task.ts'

/** Authored task ownership adapter; callbacks and transcript readers remain native. */
export const claudeTerminalTaskRuntime = String.raw`function nativeWorkflowTaskFlags(n,task){const settled=n.transcriptState.AE(task.id);return {settled,canPause:task.status==='running',canResume:task.status==='paused'&&!!task.scriptPath&&!!task.workflowRunId,canStop:task.status==='running'||['completed','failed','killed'].includes(task.status)&&!settled};}
function nativeWorkflowTasks(n,registry){return Object.values(registry.all()).filter(task=>task.type==='local_workflow').slice(0,256).map(task=>({id:task.id,name:String(task.description??task.summary??task.workflowName??'Workflow').slice(0,256),status:task.status,...nativeWorkflowTaskFlags(n,task)}));}
function nativeTeammateName(task){
 return task.type==='in_process_teammate'&&typeof task.identity?.agentName==='string'?task.identity.agentName.trim().slice(0,256):'';
}
function nativeExternalTmuxPane(context,task){
 if(task?.type!=='in_process_teammate'||task.status!=='running'||typeof task.paneTeardown!=='function')return;
 const member=context.getAppState().teamContext?.teammates?.[task.identity.agentId];
 // An existing host tmux uses "current"; iTerm2 pane IDs do not have tmux's %number form.
 if(member?.tmuxSessionName==='claude-swarm'&&/^%[0-9]+$/.test(member.tmuxPaneId))return member.tmuxPaneId;
}
function nativeTeammateTasks(n,registry){
 const observations=new Map();
 for(const task of Object.values(registry.all())){
  if(task.type!=='in_process_teammate')continue;
  const id=n.runtime.flt(task)?.id,name=nativeTeammateName(task);
  if(typeof id!=='string'||!id||id.length>256)continue;
  observations.set(id,observations.has(id)||!name?null:{id,name,canStop:task.status==='running'});
 }
 return [...observations.values()].filter(Boolean).slice(0,256);
}
function nativeManagedTaskCanStop(task){return ['dream','auto_mode_scan','local_memory_import','monitor_mcp','monitor_ws'].includes(task.type)&&task.status==='running'&&!(task.isBackgrounded===false);}
function nativeManagedTasks(registry){
 const kinds=new Set(${JSON.stringify(ClaudeNativeManagedTaskTypeSchema.options)});
 // The original non-V3 task manager lists these families through Oh/hgo.
 return Object.values(registry.all()).filter(task=>kinds.has(task.type)&&['running','pending'].includes(task.status)&&!('isBackgrounded' in task&&task.isBackgrounded===false)).slice(0,256).map(task=>({id:task.id,nativeTaskType:task.type,name:String(task.type==='remote_agent'?task.title??task.description??'Remote Agent':task.description??task.type).slice(0,256),status:task.status,canStop:nativeManagedTaskCanStop(task)}));
}
function nativeMcpTaskInfo(n,task){
 let truncated=false;const text=(value,limit)=>{if(typeof value!=='string')return;const clean=n.taskOutputText.stripVTControlCharacters(value);if(clean.length>limit)truncated=true;let shown=clean.slice(0,limit);const last=shown.charCodeAt(shown.length-1);if(last>=0xd800&&last<=0xdbff)shown=shown.slice(0,-1);return shown;};
 if(typeof task.mcpStatus!=='string'||!task.mcpStatus)throw Error('Native MCP task status is unavailable');
 return {serverName:text(task.serverName,512),toolName:text(task.toolName,512),serverTaskId:text(task.mcpTaskId,512),status:task.mcpStatus.slice(0,64),statusMessage:text(task.statusMessage,4096),...(task.parked===true&&{parked:true}),pollIntervalMs:task.pollIntervalMs,startTime:task.startTime,endTime:task.endTime,protocol:text(task.protocol,64),truncated};
}
function nativeMcpTaskVisible(task){return task.type==='mcp_task'&&['running','pending'].includes(task.status)&&!('isBackgrounded' in task&&task.isBackgrounded===false);}
function nativeMcpTasks(n,registry){
 // Original task-manager visibility for MCP tasks: running/pending in this build's non-V3 list.
 const tasks=Object.values(registry.all()).filter(nativeMcpTaskVisible).slice(0,256).map(task=>({id:task.id,name:String(task.description??'MCP task').slice(0,256),status:task.status,canStop:task.status==='running',mcp:nativeMcpTaskInfo(n,task)}));
 if(Buffer.byteLength(JSON.stringify(tasks),'utf8')>524288)throw Error('Native MCP task list exceeds the activity transport limit');return tasks;
}
function nativeShellTasks(registry){return Object.values(registry.all()).filter(task=>task.type==='local_bash'&&!task.elsewhere&&task.isBackgrounded===true).slice(0,256).map(task=>({id:task.id,name:String(task.description??task.command??'Background command').slice(0,256),status:task.status,canStop:task.status==='running'}));}
const workflowControllerIds=new WeakMap();
function nativeWorkflowWorker(task,event){
 if(task.status!=='running'||!['start','progress'].includes(event?.state)||typeof event.agentId!=='string')return;
 const controller=task.agentControllers?.get(event.agentId);if(!controller||controller.signal.aborted)return;
 let id=workflowControllerIds.get(controller);if(!id){id=randomUUID();workflowControllerIds.set(controller,id);}
 return createHash('sha256').update(JSON.stringify([task.id,task.workflowRunId,event.index,event.agentId,id])).digest('hex');
}
function nativeWorkflowProgress(n,task){
 let budget=65536,truncated=false;
 const text=value=>{if(typeof value!=='string')return;const limit=Math.min(4096,budget);if(value.length>limit)truncated=true;const shown=value.slice(0,limit);budget-=shown.length;return shown;};
 const raw=Array.isArray(task.workflowProgress)?task.workflowProgress:[],withheld=task.withholdScriptFromSdkEvents===true;
 const visible=withheld?n.workflowTasks.$ar(raw.filter(n.workflowTasks.mAn)):raw;
 if(visible.length>100)truncated=true;
 const progress=visible.slice(-100).flatMap(event=>{
  if(!['workflow_phase','workflow_agent','workflow_log'].includes(event.type))return [];
  const item={type:event.type};
  if(event.type==='workflow_agent'){const token=nativeWorkflowWorker(task,event);if(token)item.controlToken=token;}
  for(const key of ['index','phaseIndex','tokens','toolCalls'])if(Number.isSafeInteger(event[key])&&event[key]>=0)item[key]=event[key];
  for(const key of ['title','kind','label','state','phaseTitle','agentId','model','error','resultPreview','message']){const value=text(event[key]);if(value!==undefined)item[key]=value;}
  for(const key of ['cached','skipped'])if(typeof event[key]==='boolean')item[key]=event[key];
  return [item];
 });
 let output,outputUnavailable=false;
 if(task.result!==undefined){try{let nodes=0;const encoded=JSON.stringify(task.result,(_key,value)=>{if(++nodes>10000)throw Error('Workflow result preview exceeds node limit');return value;});if(typeof encoded==='string'){const limit=Math.min(32768,budget);output=encoded.slice(0,limit);if(output.length<encoded.length)truncated=true;budget-=output.length;}}catch{outputUnavailable=true;}}
 const logs=withheld?[]:(Array.isArray(task.logs)?task.logs:[]).slice(-100).flatMap(line=>typeof line==='string'?[text(line)]:[]);
 if(!withheld&&Array.isArray(task.logs)&&task.logs.length>100)truncated=true;
 return {progress,logs,...(output!==undefined?{output}:{}),outputUnavailable,truncated};
}
async function resumeNativeWorkflow(n,binding,task,abort,current){
 if(!nativeWorkflowTaskFlags(n,task).canResume)throw Error('Native Workflow is not paused or has no resume source');
 const candidates=[...clients].filter(clientId=>clientViewCurrent(n,clientId));
 if(candidates.length!==1||nativeViewFacts(n,binding,abort).view.kind!=='main')throw Error('Return to the app main conversation before resuming a Workflow');
 const command=n.engine.Rs('workflows',binding.commands());
 if(command?.type!=='local-jsx'||command!==n.workflowCommand.default)throw Error('Original Workflow command is unavailable');
 current();const text=n.workflowTasks.Bar(task);if(typeof text!=='string'||text.length>32768)throw Error('Native Workflow resume request exceeds the app preview limit');
 const clientId=candidates[0],prepared=await nativeParentCommand(n,{operation:'prepare',client_id:clientId,text:'/workflows'});
 if(prepared.kind!=='prepared')throw Error('Original Workflow command was not admitted');
 const ticket=parentCommands.get(prepared.id);ticket.workflowResumeTaskId=task.id;
 let panel,invoked=false;
 try{
  await nativeParentCommand(n,{operation:'start',client_id:clientId,command_id:prepared.id});
  const deadline=Date.now()+3500;let state;
  while(Date.now()<deadline){current();state=await nativeParentCommand(n,{operation:'read',client_id:clientId,command_id:prepared.id});if(state.kind==='failed')throw Error(state.message??'Native Workflow command failed');if(state.kind==='finished')break;await new Promise(resolve=>setTimeout(resolve,20));}
  panel=agentCommandDialogs.get(state?.result?.id);
  if(state?.kind!=='finished'||state.result?.kind!=='panel'||!panel||typeof panel.workflowDone!=='function')throw Error('Original Workflow resume callback is unavailable');
  current();const latest=binding.toolContext(abort).taskRegistry.get(task.id);
  if(latest?.workflowRunId!==task.workflowRunId||!nativeWorkflowTaskFlags(n,latest).canResume||n.workflowTasks.Bar(latest)!==text)throw Error('Native Workflow changed before resuming');
  invoked=true;panel.workflowDone(text,{shouldQuery:true,display:'system',metaMessages:[text]});await panel.done;current();
  return {resume:{taskId:task.id,runId:task.workflowRunId,requested:true}};
 }finally{if(panel&&!invoked&&!panel.closed){panel.cancel();await panel.done;}}
}
function nativeAgentAncestors(n,registry,task){
 if(task?.type!=='local_agent'||!n.transcriptState.Ldt(task))return [];
 const ancestors=[],seen=new Set([task.id]);
 let parentId=task.parentAgentId;
 // The pinned terminal keeps an eligible completed ancestor in the selected branch until eviction.
 while(parentId&&!seen.has(parentId)&&ancestors.length<32){
  seen.add(parentId);
  const parent=registry.get(parentId);
  if(!n.transcriptState.Ldt(parent)&&!(n.transcriptState.xp(parent)&&parent.evictAfter!==0))break;
  const identity=n.runtime.flt(parent);
  if(typeof identity?.id!=='string'||!identity.id||identity.id.length>256||ancestors.some(item=>item.taskId===identity.id))break;
  const name=String(nativeTeammateName(parent)||parent.description||parent.agentType||identity.id).slice(0,256);
  ancestors.push({taskId:identity.id,name});
  parentId=parent.type==='local_agent'?parent.parentAgentId:undefined;
 }
 return ancestors.reverse();
}
async function nativeAgentTranscript(n,binding,registry,task,taskId,current){
 const live=registry.getTranscript(task.id)?.messages??[];
 // The running teammate publishes its own display rows. Its journal records the same inputs with different UUIDs.
 const hasLiveTeammateTranscript=task.type==='in_process_teammate'&&task.status==='running'&&live.length>0;
 const saved=!hasLiveTeammateTranscript&&typeof binding.savedAgentMessages==='function'?await binding.savedAgentMessages(taskId):[];
 current();
 const liveIds=new Set(live.map(row=>row?.uuid));
 const unique=new Map();for(const row of [...(saved??[]).filter(row=>!liveIds.has(row?.uuid)),...live])if(row?.uuid)unique.set(row.uuid,row);
 const visibleHumanEnvelopes=new Set(live.filter(row=>row?.type==='user'&&row.origin?.kind==='human'&&row.isMeta!==true&&typeof row.message?.content==='string').map(row=>n.runtime.Ewe(row.message.content,{kind:'human'},{isMeta:true,wholeMessage:true})));
 const rows=[...unique.values()].filter(row=>!(row.type==='user'&&row.isMeta===true&&row.origin?.kind==='human'&&visibleHumanEnvelopes.has(row.message?.content)));
 if(rows.every(row=>typeof row.timestamp==='string'&&Number.isFinite(Date.parse(row.timestamp))))rows.sort((a,b)=>Date.parse(a.timestamp)-Date.parse(b.timestamp));
 return rows;
}
function nativeAgentToolBlock(block){
 return block?.type==='tool_use'&&typeof block.id==='string'&&block.id.length>0&&block.id.length<=256&&
  typeof block.name==='string'&&block.name.length>0&&block.name.length<=256;
}
function nativeAgentToolUse(row,id){
 if(row?.type!=='assistant'||row.isVirtual===true||row.isMeta===true||!Array.isArray(row.message?.content))return;
 const content=row.message.content;
 const matches=id===undefined?content:content.filter(block=>block?.type==='tool_use'&&block.id===id);
 return matches.length===1&&nativeAgentToolBlock(matches[0])?matches[0]:undefined;
}
function nativeAgentAssistantBlocks(row){
 const content=row.message?.content;
 if(row.type!=='assistant'||row.isMeta===true||!Array.isArray(content)||content.length<2||content.length>100)return;
 const ids=new Set();
 for(const block of content){
  if(block?.type==='text'&&typeof block.text==='string')continue;
  if(!nativeAgentToolBlock(block)||ids.has(block.id))return;
  ids.add(block.id);
 }
 return ids.size?content:undefined;
}
function nativeAgentTextToolResult(row,messagesByUuid){
 if(row.type!=='user'||row.isMeta===true||typeof row.sourceToolAssistantUUID!=='string'||
   !Array.isArray(row.message?.content)||row.message.content.length!==1)return;
 const [result]=row.message.content;
 if(result?.type!=='tool_result'||typeof result.tool_use_id!=='string'||!result.tool_use_id||result.tool_use_id.length>256)return;
 const assistant=messagesByUuid.get(row.sourceToolAssistantUUID);
 const call=nativeAgentToolUse(assistant,result.tool_use_id);
 if(!call)return;
 const tool=call.name;
 const text=typeof result.content==='string'?result.content:Array.isArray(result.content)&&result.content.every(block=>block.type==='text'&&typeof block.text==='string')
  ?result.content.map(block=>block.text).join('\n'):undefined;
 if(!text||text.length>65536)return;
 const isErrored=result.is_error===true;
 const metadata=row.toolUseResult;
 const file=metadata?.persistedOutputPath,size=metadata?.persistedOutputSize;
 const persistedOutput=tool==='Bash'&&!isErrored&&typeof file==='string'&&file.length<=4096&&Number.isSafeInteger(size)&&size>0
  ?{persistedOutputPath:file,persistedOutputSize:size}:undefined;
 return {text,toolUseId:result.tool_use_id,assistantUuid:assistant.uuid,tool,isErrored,...(persistedOutput?{persistedOutput}:{})};
}
let backgroundAgentInputPending=false;
// The worker transport authenticates the process. This binds the operation to
// the original selected view within that process, including during saved reads.
async function nativeBackgroundAgentControl(n,binding,request,abort,readConfig,hasDesktopClients,inputClientCurrent){
 const current=()=>{
  abort.signal.throwIfAborted();
  const config=readConfig();
  if(typeof config.jobSessionId!=='string'||request.session_id!==config.sessionId||request.session_id!==String(n.questionOptions.q()))throw Error('Native background worker changed');
 };
 current();
 const facts=()=>nativeViewFacts(n,binding,abort);
 const source=facts();
 if(request.operation==='view')return {selection:source};
 if(request.operation==='list'){
  const registry=binding.toolContext(abort).taskRegistry;
  const agents=Object.values(registry.all()).flatMap(task=>{
   const id=n.transcriptState.Ldt(task)?n.runtime.flt(task)?.id:undefined;
   return typeof id==='string'&&id&&id.length<=256?[{taskId:id,name:String(task.description??task.agentType??id).slice(0,256),status:String(task.status??'').slice(0,64)}]:[];
  }).slice(0,256);
  return {selection:source,agents};
 }
 if(!['foreground','background','inspect','input'].includes(request.operation))throw Error('Invalid native background Agent operation');
 const requireSource=()=>{
  current();
  const {view,sequence}=facts();
  if(sequence!==request.view_revision||
    (request.operation==='foreground'?view.kind!=='main':view.kind!=='agent'||view.taskId!==request.task_id))
   throw Error('The native background Agent view changed');
 };
 requireSource();
 if(request.operation==='input'){
  if(backgroundAgentInputPending||nativeAgentCommandPending())throw Error('A background Agent submission is already pending');
  const requireInputOwner=()=>{
   requireSource();
   if(inputClientCurrent?.()!==true)throw Error('Native background Agent UI client is detached');
  };
  requireInputOwner();
  const context=binding.toolContext(abort),task=context.taskRegistry.get(source.view.registryId);
  if(task?.type!=='local_agent')throw Error('No local background Agent is selected');
  if(context.dialogStore.getState().open.length)throw Error('Respond to the open Claude Code prompt before sending input.');
  const previousStatus=task.status;
  if(typeof request.text!=='string'||!request.text.trim()||request.text.length>${CLAUDE_BACKGROUND_AGENT_TEXT_MAX_LENGTH})throw Error('Agent input must contain 1 to ${CLAUDE_BACKGROUND_AGENT_TEXT_MAX_LENGTH} characters');
  const prepared=n.runtime.GYt(request.text,{});
  if(prepared.removed.removedTotal>0)return {kind:'review',text:prepared.input,removed:prepared.removed.removedTotal};
  const parsed=n.commandInput.IS(prepared.input.trimEnd());
  backgroundAgentInputPending=true;
  try{
   if(parsed){
    if(typeof request.client_id!=='string')throw Error('Open the native session to run this Agent command.');
    const command=n.engine.Rs(parsed.commandName,binding.commands());
    // The original prompt owns the Model and Fast guards and the Compact confirmation.
    if(!command||!['local','local-jsx'].includes(command.type)||!['status','help','usage','config','theme','permissions','model','fast','compact','clear','rewind'].includes(command.name))
     throw Error('Open the native session to run this Agent command.');
    return await dispatchNativeAgentInput(n,{client_id:request.client_id,text:prepared.input},abort);
   }
   const {input}=await nativeTaskControl(n,binding,{operation:'input',task_id:request.task_id,text:prepared.input},abort,requireInputOwner);
   if(!input?.messageId)throw Error('Claude did not acknowledge the background Agent message');
   return {kind:'input',messageId:input.messageId,previousStatus};
  }finally{backgroundAgentInputPending=false;}
 }
 if(request.operation==='background'&&(backgroundAgentInputPending||nativeAgentCommandPending()))throw Error('Wait for the background Agent submission before returning.');
 if(request.operation==='foreground'){
  const context=binding.toolContext(abort);
  if(hasDesktopClients()||context.dialogStore.getState().open.length)throw Error('Finish the background prompt or dialog before opening an Agent');
  const matches=Object.values(context.taskRegistry.all()).filter(task=>task.type==='local_agent'&&n.runtime.flt(task)?.id===request.task_id);
  if(matches.length!==1)throw Error('Local Agent is no longer owned by this background worker');
  if(!n.transcriptState.Ldt(matches[0]))throw Error('Claude does not show this Agent in its task list.');
 }
 const result=await nativeTaskControl(n,binding,{
  operation:request.operation,task_id:request.task_id,
  ...(request.operation==='background'?{from_agent:{taskId:request.task_id,revision:request.view_revision}}:{}),
  ...(request.operation==='inspect'&&request.before!==undefined?{history:{before:request.before,viewRevision:request.view_revision}}:{}),
 },abort,request.operation==='inspect'?requireSource:current);
 if(request.operation==='inspect')requireSource();
 const selected=facts();
 if(request.operation==='foreground'&&(selected.view.kind!=='agent'||selected.view.taskId!==request.task_id)||
    request.operation==='background'&&selected.view.kind!=='main')throw Error('The native background Agent view changed');
 return {...result,selection:selected};
}
async function nativeTaskControl(n,binding,request,abort,current){
 current();
 if(typeof request.task_id!=='string'||!request.task_id||request.task_id.length>256||!['inspect','stop','send','input','foreground','background','skip_worker','retry_worker','pause_workflow','resume_workflow'].includes(request.operation))throw Error('Invalid native task operation');
 const context=binding.toolContext(abort),registry=context.taskRegistry;
 if(request.operation==='background'){
  const requireSource=()=>{
   const {view,sequence}=nativeViewFacts(n,binding,abort),source=request.from_agent;
   const matches=source?view.kind==='agent'&&sequence===source.revision&&
     (view.taskId??view.registryId)===source.taskId&&source.taskId===request.task_id:
     view.kind==='main'&&request.task_id==='@main-view';
   if(!matches)throw Error('The native view changed; return again');
  };
  requireSource();
  await retireNativeAgentCommands(n);current();requireSource();
  if(typeof binding.view?.show!=='function'||await binding.view.show({})!=='shown')throw Error('Native main view is unavailable');
  current();if(context.getAppState().viewingAgentTaskId!==undefined)throw Error('Native view moved during selection');
  return {view:{taskId:null}};
 }
 const matches=Object.values(registry.all()).filter(task=>['local_workflow','local_bash','mcp_task',...${JSON.stringify(ClaudeNativeManagedTaskTypeSchema.options)}].includes(task.type)?task.id===request.task_id:n.runtime.flt(task)?.id===request.task_id);
 if(matches.length!==1)throw Error('Native task is no longer owned by this session');
 const task=matches[0];
 const history=request.history;
 const requireHistoryOwner=()=>{
  if(history===undefined)return;
  const {view,sequence}=nativeViewFacts(n,binding,abort);
  if(request.operation!=='inspect'||typeof history?.before!=='string'||!history.before||history.before.length>256||
    !Number.isSafeInteger(history.viewRevision)||sequence!==history.viewRevision||view.kind!=='agent'||view.registryId!==task.id)
   throw Error('Native Agent history view changed');
 };
 requireHistoryOwner();
 if(request.from_agent!==undefined){
  const source=request.from_agent,facts=nativeViewFacts(n,binding,abort);
  const active=facts.view.kind==='agent'?registry.get(facts.view.registryId):undefined;
  if(request.operation!=='foreground'||facts.view.kind!=='agent'||facts.sequence!==source?.revision||
    facts.view.taskId!==source.taskId||!nativeAgentAncestors(n,registry,active).some(item=>item.taskId===request.task_id))
   throw Error('Native Agent breadcrumb expired');
 }
 if(${JSON.stringify(ClaudeNativeManagedTaskTypeSchema.options)}.includes(task.type)){
  if(request.operation!=='stop')throw Error('Use the original native task manager for this task detail');
  if(!nativeManagedTaskCanStop(task))throw Error('This native task cannot be stopped directly; it may have ended or require confirmation');
  await n.taskControls.gAe(task.id,{taskRegistry:registry,setAppState:context.setAppState,getAppState:context.getAppState,session:context.session,storageV5:context.storageV5,source:'user'});current();return {stopped:true};
 }
 if(task.type==='mcp_task'){
  if(!nativeMcpTaskVisible(task))throw Error('MCP task is no longer listed by the native task manager');
  if(!['inspect','stop'].includes(request.operation))throw Error('MCP tasks support details and Stop only');
  if(request.operation==='stop'){
   if(task.status!=='running')throw Error('MCP task is no longer running');
   await n.taskControls.gAe(task.id,{taskRegistry:registry,setAppState:context.setAppState,getAppState:context.getAppState,session:context.session,storageV5:context.storageV5,source:'user'});
   current();
   // Native Stop also returns normally when a task already ended or was removed.
   // The registry confirms a local stop, independently of any remote cancellation.
   const latest=registry.get(task.id);
   if(latest?.type!=='mcp_task'||latest.mcpTaskId!==task.mcpTaskId||latest.serverName!==task.serverName
     ||latest.status!=='killed'||latest.stoppedByUser!==true)throw Error('Claude MCP task did not confirm Stop');
   return {stopped:true};
  }
  return {details:{taskId:task.id,name:String(task.description??'MCP task').slice(0,256),status:task.status,canInput:false,canMessage:false,mcp:nativeMcpTaskInfo(n,task),messages:[],truncated:false}};
 }
 if(task.type==='local_bash'){
  if(task.elsewhere||task.isBackgrounded!==true)throw Error('This shell is not a background command of this session');
  if(!['inspect','stop'].includes(request.operation))throw Error('Background commands support inspection and Stop only');
  if(request.operation==='stop'){
   if(task.status!=='running')throw Error('Background command is no longer running');
   await n.taskControls.gAe(task.id,{taskRegistry:registry,setAppState:context.setAppState,getAppState:context.getAppState,session:context.session,storageV5:context.storageV5,source:'user'});current();return {stopped:true};
  }
  const output=await n.taskOutput.X8e(task.id);current();
  if(registry.get(task.id)!==task)throw Error('Background command changed while reading output; refresh its details');
  return {details:{taskId:task.id,name:String(task.description??task.command??'Background command').slice(0,256),status:task.status,canInput:false,canMessage:false,shell:{command:String(task.command??'').slice(0,16384),commandTruncated:(task.command?.length??0)>16384,cwd:typeof task.cwd==='string'?task.cwd.slice(0,4096):undefined,output:n.taskOutputText.stripVTControlCharacters(output.content),totalBytes:output.bytesTotal,truncated:output.bytesRead<output.bytesTotal},messages:[],truncated:false}};
 }
 if(task.type==='local_workflow'){
  if(request.operation==='pause_workflow'){
   if(task.status!=='running'||n.workflowTasks.UAe(task.id,registry)!==true)throw Error('Native Workflow pause refused');
   current();return {paused:true};
  }
  if(request.operation==='resume_workflow')return resumeNativeWorkflow(n,binding,task,abort,current);
  if(['skip_worker','retry_worker'].includes(request.operation)){
   const worker=request.worker;if(typeof worker?.agentId!=='string'||worker.agentId.length>256||typeof worker.token!=='string'||!/^[a-f0-9]{64}$/.test(worker.token))throw Error('Invalid Workflow worker target');
   const event=(task.workflowProgress??[]).find(event=>event.type==='workflow_agent'&&event.agentId===worker.agentId&&nativeWorkflowWorker(task,event)===worker.token);
   if(!event)throw Error('Workflow worker changed or expired');
   const operation=request.operation,accepted=operation==='skip_worker'?n.workflowTasks._ot(task.id,worker.agentId,registry):n.workflowTasks.Sot(task.id,worker.agentId,registry);
   current();if(accepted!==true)throw Error('Native Workflow worker action refused');
   return {worker:{agentId:worker.agentId,operation,accepted:true}};
  }
  if(!['inspect','stop'].includes(request.operation))throw Error('Workflow tasks support inspection and native stop only');
  if(request.operation==='stop'){
   if(!nativeWorkflowTaskFlags(n,task).canStop)throw Error('Workflow can no longer be stopped');
   const runId=task.workflowRunId;
   await n.taskControls.gAe(task.id,{taskRegistry:registry,setAppState:context.setAppState,getAppState:context.getAppState,session:context.session,storageV5:context.storageV5,source:'user'});
   current();
   // Claude can return normally for a task that already ended. Require the original user-stop marker.
   const latest=registry.get(task.id);
   if(latest?.type!=='local_workflow'||latest.workflowRunId!==runId||latest.stoppedByUser!==true)throw Error('Claude Workflow did not confirm Stop');
   return {stopped:true};
  }
  const numeric=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:undefined,start=numeric(task.startTime),end=numeric(task.endTime);
  current();return {details:{taskId:task.id,name:String(task.description??task.summary??task.workflowName??'Workflow').slice(0,256),status:task.status,canInput:false,canMessage:false,workflow:{...nativeWorkflowProgress(n,task),...nativeWorkflowTaskFlags(n,task),...(typeof task.workflowName==='string'?{name:task.workflowName.slice(0,256)}:{}),...(typeof task.workflowRunId==='string'?{runId:task.workflowRunId.slice(0,256)}:{}),agentCount:numeric(task.agentCount)??0,phaseCount:Array.isArray(task.phases)?task.phases.length:0},metadata:{promptTruncated:false,errorTruncated:(task.error?.length??0)>16384,...(typeof task.error==='string'?{error:task.error.slice(0,16384)}:{}),...(start===undefined?{}:{elapsedMs:Math.max(0,(end??Date.now())-start)}),tokenCount:numeric(task.totalTokens),toolUseCount:numeric(task.totalToolCalls)},messages:[],truncated:false}};
 }
 if(request.operation==='foreground'){
  if(typeof binding.view?.show!=='function')throw Error('Claude has not made the Agent view available.');
  const shown=await binding.view.show({agentId:request.task_id});
  current();
  switch(shown){
   case 'shown':break;
   case 'unknown':throw Error('Claude no longer lists this Agent.');
   case 'hidden':throw Error('Claude does not show this Agent in its task list.');
   case 'ended':throw Error('This Agent has ended.');
   case 'moved':throw Error('The native view moved while Claude was opening this Agent.');
   case 'elsewhere':throw Error('This Agent’s transcript is in another session.');
   default:throw Error('Claude did not open this Agent.');
  }
  if(context.getAppState().viewingAgentTaskId!==task.id)throw Error('Native view moved during selection');
  return {view:{taskId:request.task_id}};
 }
 if(['skip_worker','retry_worker','pause_workflow','resume_workflow'].includes(request.operation))throw Error('Worker controls require a native Workflow');
 const liveTeammate=task.type==='in_process_teammate'&&!['completed','failed','killed'].includes(task.status);
 const endedTeammateAddress=task.type==='in_process_teammate'&&!liveTeammate&&request.task_id.includes('@');
 const canMessage=!endedTeammateAddress&&typeof binding.tools==='function'&&binding.tools().some(tool=>tool.name==='SendMessage');
 const canUseLocalInput=task.type==='local_agent'&&!task.resuming&&['running','completed','failed','killed'].includes(task.status);
 const externalPane=task.type==='in_process_teammate'&&typeof task.paneTeardown==='function';
 const canFocusInput=task.type==='in_process_teammate'?task.status==='running'&&!externalPane:undefined;
 if(request.operation==='input'){
  if(!canUseLocalInput)throw Error('This Agent cannot accept user input now');
  if(typeof request.text!=='string'||!request.text.trim()||request.text.length>${CLAUDE_BACKGROUND_AGENT_TEXT_MAX_LENGTH})throw Error('Agent input must contain 1 to ${CLAUDE_BACKGROUND_AGENT_TEXT_MAX_LENGTH} characters');
  if(task.status!=='running'&&(typeof context.messageQueue?.getCommandQueueSnapshot!=='function'||typeof context.getMessages!=='function'))throw Error('Native live transcript context is unavailable');
  n.runtime.Dhs(task.id,registry);
  const message=n.runtime.Ae({content:request.text,origin:{kind:'human'}});
  n.runtime.WXt(task.id,message,registry);
  let mode='queued';
  if(task.status==='running')n.runtime.jXt(task.id,request.text,registry,{isMeta:true,origin:{kind:'human'},shownAs:message.uuid});
  else{
   try{
    const result=await n.taskResume.MQ({agentId:task.id,prompt:request.text,promptIsMeta:true,promptOrigin:{kind:'human'},toolUseContext:context,liveTranscript:n.taskInputGate.ekt(context.messageQueue,context.getMessages),canUseTool:binding.canUseTool,userInitiated:true});
    if(n.taskResume.Y$(result))throw Error('Native Agent resume refused: '+result.deniedByPlugin);
    mode='resumed';
   }catch(error){
    if(!(error instanceof n.taskResume.OQ||error instanceof n.taskResume.uSe)||!n.runtime.CZ(task.id,request.text,registry,{isMeta:true,origin:{kind:'human'},userInitiated:true,shownAs:message.uuid}))throw error;
   }
  }
  current();return {input:{messageId:message.uuid,mode}};
 }
 if(request.operation==='send'){
  if(endedTeammateAddress)throw Error('No live teammate of this session has that address');
  if(!canMessage)throw Error('Agent messaging is not available in this session');
  if(typeof request.text!=='string'||!request.text.trim()||request.text.length>16384)throw Error('Agent message must contain 1 to 16384 characters');
  const to=liveTeammate?task.identity.agentName:request.task_id;
  const call={type:'tool_use',id:'toolu_apack_'+randomUUID().replaceAll('-',''),name:'SendMessage',input:{to,message:request.text}};
  const assistant=n.runtime._d({content:[call],isVirtual:true});let result,error;
  for await(const value of n.runtime.Z2(call,assistant,binding.canUseTool,context,()=>new Date().toISOString())){
   const row=value?.message;if(row?.type!=='user')continue;
   for(const block of row.message?.content??[])if(block.type==='tool_result'&&block.tool_use_id===call.id){result=row.toolUseResult;error=block.is_error===true||row.toolDenialKind!==undefined?block.content:undefined;}
  }
  current();if(error!==undefined||result?.success!==true)throw Error(typeof error==='string'?error:'The native SendMessage tool did not confirm delivery');
  return {sent:true};
 }
 if(request.operation==='stop'){
  if(task.status!=='running')throw Error('This Agent is no longer running');
  await n.taskControls.gAe(task.id,{taskRegistry:registry,setAppState:context.setAppState,getAppState:context.getAppState,session:context.session,storageV5:context.storageV5,source:'user'});
  current();return {stopped:true};
 }
 const rows=await nativeAgentTranscript(n,binding,registry,task,request.task_id,()=>{current();requireHistoryOwner();});
 const messagesByUuid=new Map(rows.map(row=>[row.uuid,row]));
 const toolResults=new Map();
 const toolResultKey=(assistantUuid,id)=>JSON.stringify([assistantUuid,id]);
 for(const row of rows){
  if(row.type!=='user'||typeof row.sourceToolAssistantUUID!=='string'||!Array.isArray(row.message?.content))continue;
  const assistant=messagesByUuid.get(row.sourceToolAssistantUUID);
  for(const block of row.message.content){
   if(block?.type!=='tool_result'||typeof block.tool_use_id!=='string'||!nativeAgentToolUse(assistant,block.tool_use_id))continue;
   const key=toolResultKey(row.sourceToolAssistantUUID,block.tool_use_id);
   toolResults.set(key,toolResults.has(key)?null:row.uuid);
  }
 }
 const activeTools=n.transcriptState.vws?context.getAppState().transcripts?.[n.transcriptState.vws(task)]?.inProgressToolUseIDs:undefined;
 const pageEnd=history===undefined?rows.length:rows.findIndex(row=>row.uuid===history.before);
 if(pageEnd<0)throw Error('The earlier Agent messages are no longer available');
 let budget=131072,hasEarlier=false,textTruncated=false;const messages=[];
 // Hidden rows do not spend the preview's row allowance.
 for(let index=pageEnd-1;index>=0;index--){
  const row=rows[index];
  if(row.isVirtual===true)continue;
  if(row.type==='system'&&row.subtype==='compact_boundary'){
   if(messages.length===100){hasEarlier=true;break;}
   messages.push({uuid:row.uuid,role:'system',compaction:'boundary',text:''});
   continue;
  }
  const compactSummary=row.type==='user'&&row.isCompactSummary===true;
  if(!['user','assistant'].includes(row.type)||!compactSummary&&row.isMeta===true&&!(row.type==='user'&&['coordinator','human'].includes(row.origin?.kind)))continue;
  const content=row.message?.content;let parts=[];
  const toolUse=task.type==='local_agent'?nativeAgentToolUse(row):undefined;
  const assistantBlocks=task.type==='local_agent'?nativeAgentAssistantBlocks(row):undefined;
  if(toolUse)parts=[toolUse.name];
  else if(assistantBlocks)parts=assistantBlocks.map(block=>block.type==='text'?block.text:block.name);
  else if(typeof content==='string')parts=[content];
  else if(Array.isArray(content))for(const block of content){
   if(block.type==='text'&&typeof block.text==='string')parts.push(block.text);
   else if(compactSummary)continue;
   else if(block.type==='thinking'&&typeof block.thinking==='string')parts.push('Thinking: '+block.thinking);
   else if(block.type==='tool_use')parts.push(String(block.name)+' '+JSON.stringify(block.input));
   else if(block.type==='tool_result')parts.push(typeof block.content==='string'?block.content:JSON.stringify(block.content));
  }
  const paired=task.type==='local_agent'?nativeAgentTextToolResult(row,messagesByUuid):undefined;
  const toolResult=paired&&toolResults.get(toolResultKey(paired.assistantUuid,paired.toolUseId))===row.uuid?paired:undefined;
  let text=toolResult?.text??parts.join('\n');if(!text)continue;
  if(messages.length===100||text.length>budget&&messages.length){hasEarlier=true;break;}
  const exactText=text.length<=budget;
  if(!exactText){text=text.slice(-budget);if(/^[\uDC00-\uDFFF]/.test(text))text=text.slice(1);textTruncated=true;}
  const renderable=row.isMeta!==true&&(typeof content==='string'||Array.isArray(content)&&content.every(block=>block.type==='text'))&&exactText;
  const describeTool=block=>({id:block.id,running:activeTools?.has(block.id)===true,
    resultUuid:toolResults.get(toolResultKey(row.uuid,block.id))??undefined});
  if(compactSummary)messages.push({uuid:row.uuid,role:'system',compaction:'summary',text});
  else messages.push({uuid:row.uuid,role:row.type,text,...(renderable?{renderText:text,origin:n.runtime.Jgr(row.origin),...(typeof row.message?.id==='string'?{apiMessageId:row.message.id}:{})}:{}),
   ...(toolUse?{toolUse:describeTool(toolUse)}:{}),
   ...(assistantBlocks&&exactText?{...(typeof row.message?.id==='string'?{apiMessageId:row.message.id}:{}),assistantBlocks:assistantBlocks.map(block=>block.type==='text'
    ?{kind:'text',text:block.text}:{kind:'tool',tool:block.name,...describeTool(block)})}:{}),
   ...(toolResult&&exactText?{toolResult:{toolUseId:toolResult.toolUseId,assistantUuid:toolResult.assistantUuid,tool:toolResult.tool,isErrored:toolResult.isErrored,...(toolResult.persistedOutput?{persistedOutput:toolResult.persistedOutput}:{})}}:{})});
  budget=exactText?budget-text.length:0;
 }
 messages.reverse();
 const olderBefore=hasEarlier?messages[0]?.uuid:undefined;
 const numeric=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:undefined;
 const prompt=typeof task.prompt==='string'?task.prompt:undefined,error=typeof task.error==='string'?task.error:undefined;
 const start=numeric(task.startTime),end=numeric(task.endTime),paused=numeric(task.totalPausedMs)??0;
 const metadata={prompt:prompt?.slice(0,16384),promptTruncated:(prompt?.length??0)>16384,
  model:typeof task.model==='string'?task.model:undefined,effort:typeof task.effort==='string'?task.effort:numeric(task.effort)!==undefined?String(task.effort):undefined,
  elapsedMs:start===undefined?undefined:Math.max(0,(end??Date.now())-start-paused),
  tokenCount:numeric(task.result?.totalTokens??task.progress?.tokenCount),toolUseCount:numeric(task.result?.totalToolUseCount??task.progress?.toolUseCount),
  error:error?.slice(0,16384),errorTruncated:(error?.length??0)>16384};
 const handback=task.type==='local_agent'&&typeof task.handbackReport?.text==='string'?{taskId:request.task_id,text:task.handbackReport.text,...(typeof task.handbackReport.warning==='string'?{warning:task.handbackReport.warning}:{})}:undefined;
 const teammateName=nativeTeammateName(task);
 const canAttach=!!nativeExternalTmuxPane(context,task);
 const ancestors=context.getAppState().viewingAgentTaskId===task.id?nativeAgentAncestors(n,registry,task):[];
 return {details:{...(ancestors.length?{ancestors}:{}),...(handback?{handback}:{}),...(teammateName?{teammateName}:{}),taskId:request.task_id,name:task.description??task.agentType??request.task_id,status:task.status,canMessage,canInput:canUseLocalInput,...(canFocusInput===undefined?{}:{canFocusInput}),...(externalPane?{externalPane:true}:{}),...(canAttach?{canAttach:true}:{}),metadata,messages,truncated:hasEarlier||textTruncated,...(olderBefore?{olderBefore}:{}),...(textTruncated?{textTruncated:true}:{})}};
}`
