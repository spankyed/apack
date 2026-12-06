import { claudeTerminalRewindRuntime } from './terminal-rewind-runtime.ts'

/** Authored correlation around the original terminal dispatcher; no copied command policy. */
export const claudeTerminalAgentInputRuntime = String.raw`
${claudeTerminalRewindRuntime}
let agentDispatch;
const agentCommandOutcomeTimeoutMs=90000;
const agentResetReceiptLifetimeMs=30000;
const nativeRewindPanelHash='f4db7ccab9408cf65ebfc6dd5b49ce4af93a784a7073fd690da9b79d7b74de34';
function nativeRewindPicker(type){return nativeModelFunctionHash(type)===nativeRewindPanelHash;}
const agentCommandHosts=new WeakMap(),agentCommandDialogs=new Map();
function installAgentCommandObserver(context){
 const host=context.localJsx;if(!host||typeof host.show!=='function'||agentCommandHosts.has(host))return;
 const original=host.show;
 host.show=function(element,options,...rest){
  const request=agentDispatch,props=element?.props,matching=request?.commandName!==undefined&&request.commandName===options?.commandName;
  const confirmation=request?.dialog;
  const directRewind=request?.backgroundMainRewind&&!request.dialog;
  const confirmedRewind=confirmation?.kind==='confirmation'&&confirmation.effectOutcome?.pending&&!request.successor;
  const rewindPicker=matching&&options.commandName==='rewind'&&(directRewind||confirmedRewind)&&nativeRewindPicker(element?.type);
  const capture=matching&&!request.dialog&&typeof props?.title==='string'&&typeof props?.confirmLabel==='string'&&typeof props?.onConfirm==='function'&&typeof props?.onCancel==='function';
  const model=matching&&!request.dialog&&options.commandName==='model'&&nativeModelPanelHashes.root.includes(nativeModelFunctionHash(element?.type));
  let mountedElement=element,rewindEntry;
  if(rewindPicker&&typeof props.onClose==='function'){
   function observeRewindClose(...args){
    const result=Reflect.apply(props.onClose,this,args);
    // The native file callback closes only after success. Unrelated dismissal has a different scope.
    const attempt=nativeRewindCloseScope.getStore();
    if(attempt&&attempt===rewindEntry?.rewindAttempt)attempt.nativeClosed=true;
    return result;
   }
   mountedElement=request.native.jsx.e(element.type,{...props,onClose:observeRewindClose,
    sessionController:observeNativeRewindController(request.native,props.sessionController,()=>rewindEntry)},element.key??undefined);
  }else if(model)mountedElement=wrapNativeModelPolicy(request.native,element);
  const handle=Reflect.apply(original,this,mountedElement===element?arguments:[mountedElement,options,...rest]);
  const dialog=context.dialogStore?.getState?.().open?.find(item=>item.kind==='local_jsx'&&item.payload?.nodeId===handle?.nodeId);
  const panel=matching&&(!request.dialog||rewindPicker)&&!capture&&typeof options?.commandName==='string'&&dialog&&typeof context.dialogStore.dismiss==='function';
  if(capture||panel){
   const entry={context,originalProps:rewindPicker?mountedElement.props:props,originalType:element.type,modelPolicyWrapped:model,kind:panel?'panel':'confirmation',id:randomUUID(),nodeId:handle.nodeId,dialogId:dialog?.id,store:context.dialogStore,clientId:request.clientId,taskId:request.taskId,sessionId:request.sessionId,sequence:request.sequence,title:props.title,confirmLabel:props.confirmLabel,commandName:options?.commandName,confirm:props.onConfirm,cancel:panel?()=>context.dialogStore.dismiss(dialog.id):props.onCancel,closed:false,current:request.current,restore:request.restore};
   if(panel&&options.commandName==='workflows'&&request.parentTicket?.workflowResumeTaskId&&typeof props?.onDone==='function')entry.workflowDone=props.onDone;
   if(capture&&request.effectTicket)entry.effectOperation=request;
   if(rewindPicker){
    rewindEntry=entry;
    entry.rewindBinding=request.binding;
    entry.backgroundMainRewind=request.backgroundMainRewind;
    if(confirmedRewind){request.successor=entry;entry.restore=async()=>{};}
    else request.dialog=entry;
   }else request.dialog=entry;
   agentCommandDialogs.set(entry.id,entry);
   entry.done=Promise.resolve(handle.closed).then(async()=>{await entry.restore();entry.closed=true;if(entry.kind!=='panel'&&!entry.effectOutcome)agentCommandDialogs.delete(entry.id);});
   for(const [id,old] of agentCommandDialogs)if(agentCommandDialogs.size>16&&old.closed&&!old.effectOutcome?.pending&&!(old.rewindResume&&Date.now()<old.rewindResume.deadline))agentCommandDialogs.delete(id);
   if(request.backgroundAgent||request.backgroundMainRewind){
    try{request.current();}catch{
     // The original callback can finish after its desktop host has detached.
     entry.answered=true;agentCommandDialogs.delete(entry.id);entry.cancel();
    }
   }
   void entry.done.catch(()=>{});
  }
  return handle;
 };
 agentCommandHosts.set(host,original);
}
async function answerNativeAgentCommand(n,request){
 const entry=agentCommandDialogs.get(request.command_id);
 if(!entry||entry.kind!=='confirmation'||entry.clientId!==request.client_id)throw Error('Native command confirmation expired');
 if(request.operation==='read'){
  if(entry.commandName==='clear'&&entry.effectOperation)return readNativeAgentReset(n,entry,request);
  entry.current();
  if(!entry.effectOutcome)throw Error('Native command has no pending confirmation');
  if(entry.effectOutcome.problem)throw Error(entry.effectOutcome.problem);
  if(entry.effectOutcome.panel){
   const successor=agentCommandDialogs.get(entry.effectOutcome.panel.id);
   if(!successor||successor.closed||successor.answered)throw Error('Native Rewind picker expired');
  }
  return entry.effectOutcome;
 }
 if(entry.closed||entry.answered||!['confirm','cancel'].includes(request.decision))throw Error('Native command confirmation expired');
 entry.current();
 if(request.decision==='confirm')await n.gate._Jo('desktop');
 if(agentCommandDialogs.get(entry.id)!==entry||entry.closed||entry.answered)throw Error('Native command confirmation expired');
 entry.current();
 if(request.decision==='confirm'&&entry.effectOperation){
  if(agentDispatch)throw Error('A native Agent submission or command is pending');
  entry.answered=true;entry.effectOutcome={pending:true};
  entry.effectDeadline=Date.now()+agentCommandOutcomeTimeoutMs;
  void settleNativeAgentCommand(entry);
  return {pending:true};
 }
 entry.answered=true;
 try{await (request.decision==='confirm'?entry.confirm:entry.cancel)();await entry.done;return {answered:true};}
 catch(error){if(!entry.closed)entry.answered=false;throw error;}
}
async function settleNativeAgentCommand(entry){
 const operation=entry.effectOperation,ticket=operation.effectTicket;
 const clear=entry.commandName==='clear',rewind=entry.commandName==='rewind';
 // The confirmation closes before Claude finishes the asynchronously submitted command.
 agentDispatch=operation;
 try{
  await entry.confirm();
  while(Date.now()<entry.effectDeadline){
   const run=ticket.lifecycle;
   if(rewind){
    entry.current();
    const panel=operation.successor;
    if(panel&&!panel.answered&&!panel.closed){
     entry.effectOutcome={panel:{id:panel.id,commandName:panel.commandName}};return;
    }
    if(run?.failed)throw Error('Claude did not open the Rewind picker. Your draft was kept.');
   }else if(clear){
    // Reset can retire the old attachment before the original loader returns.
    if(run?.failed||run?.returned&&(!run.reset||run.sessionAfter===entry.sessionId||!run.emptyText))throw Error('Claude did not clear the conversation. Your draft was kept.');
    if(run?.returned&&run.reset){
     entry.resetSequence=run.sequenceAfter;
     entry.effectOutcome={answered:true,sessionId:run.sessionAfter,conversationId:run.reset.conversationId,viewRevision:run.sequenceAfter};return;
    }
    if(!run)entry.current();
   }else{
    entry.current();
    if(run?.failed||run?.returned&&!run.boundaryId)throw Error('Claude did not compact the conversation. Your draft was kept.');
    if(entry.closed&&run?.boundaryId&&nativeManualCompactBoundary(ticket.binding,run.boundaryId)){
     entry.effectOutcome={answered:true,boundaryId:run.boundaryId};return;
    }
   }
   await new Promise(resolve=>setTimeout(resolve,100));
  }
  throw Error('Claude did not confirm the command result in time. Your draft was kept.');
 }catch(error){entry.effectOutcome={problem:String(error?.message??error)};}
 finally{
  if(clear)entry.effectDeadline=Date.now()+agentResetReceiptLifetimeMs;
  if(agentDispatch===operation)agentDispatch=undefined;
 }
}
function readNativeAgentReset(n,entry,request){
 // A reset receipt is read-only. The old client never regains control of the new session.
 if(!entry.effectOutcome||Date.now()>=entry.effectDeadline||request.source_session_id!==entry.sessionId)throw Error('Native reset confirmation expired');
 const outcome=entry.effectOutcome;
 if(outcome.problem)throw Error(outcome.problem);
 if(outcome.pending)return outcome;
 const current=nativeViewFacts(n,originalContext??n.runtime.ey(),new AbortController());
 if(current.sessionId!==outcome.sessionId||current.sequence!==entry.resetSequence||current.view.kind!=='agent'||current.view.taskId!==entry.taskId)throw Error('Native reset selection changed');
 return outcome;
}
function nativeAgentCommandPending(){return agentDispatch?.dialog?.effectOutcome?.pending===true;}
async function nativeAgentPanel(n,request){
 await n.gate._Jo('desktop');
 const entry=agentCommandDialogs.get(request.panel_id);
 if(!entry||entry.kind!=='panel'||entry.clientId!==request.client_id)throw Error('Native command panel expired');
 if(request.operation==='rewind-resume-result')return readNativeRewindResume(n,entry,request.source_session_id);
 entry.current();
 if(request.operation==='read')return {open:!entry.closed};
 if(request.operation==='rewind-read'||request.operation==='rewind-action')return nativeRewindPanel(n,entry,request);
 if(request.operation==='rewind-draft-adopted')return acknowledgeNativeRewindDraft(entry);
 if(entry.closed||entry.answered)throw Error('Native command panel expired');
 const shown=entry.store.getState().open.some(item=>item.id===entry.dialogId&&item.kind==='local_jsx'&&item.payload?.nodeId===entry.nodeId);
 if(!shown)throw Error('Native command panel is no longer shown');
 if(request.operation==='close'&&entry.commandName==='permissions')return closeNativePermissionsPanel(n,entry);
 if(request.operation==='close'&&entry.commandName==='ide')return closeNativeIdePanel(n,entry);
 if(request.operation==='close'&&entry.commandName==='rewind'&&nativeRewindActionPending(entry.rewindAttempt))
  throw Error('Claude is still restoring the conversation.');
 if(request.operation==='close'){
  const cancel=entry.commandName==='help'?nativeHelpDismissCallback(n,entry):nativeAgentPanelCancel(n,entry);
  entry.answered=true;
  try{await cancel();await entry.done;}catch(error){if(!entry.closed)entry.answered=false;throw error;}
  return {open:false};
 }
 if(request.operation!=='input'||typeof request.text!=='string'||!request.text.length||request.text.length>4096)throw Error('Invalid native panel input');
 if(entry.modelPolicyWrapped)nativeModelPanelFrame(n,entry);
 // Deliver synchronously to the original mounted terminal listeners after checking its live dialog.
 process.stdin.unshift(request.text);process.stdin.emit('readable');
 return {open:!entry.closed};
}
function nativeAgentPanelCancel(n,entry){
 if(entry.commandName==='theme'){
  try{return nativeThemeDismissCallback(n,entry)??entry.cancel;}catch{/* The native dialog may not have its theme frame yet. */}
 }
 return entry.cancel;
}
async function retireNativeAgentCommands(n,clientId){
 const retired=[];
 for(const entry of agentCommandDialogs.values()){
  if(clientId!==undefined&&entry.clientId!==clientId)continue;
  if(clientId!==undefined&&entry.rewindAttempt?.summary?.accepted){
   entry.rewindClientRetired=true;
   void publishRetiredBackgroundRewindDraft(n,entry,entry.rewindAttempt).catch(()=>{});
  }
  if(entry.answered||entry.closed)continue;
  const cancel=nativeAgentPanelCancel(n,entry);
  entry.answered=true;
  try{cancel();retired.push(entry.done);}catch{entry.closed=true;agentCommandDialogs.delete(entry.id);}
 }
 await Promise.allSettled(retired);
 for(const [id,entry] of agentCommandDialogs)if((clientId===undefined||entry.clientId===clientId)&&entry.closed
   &&!(entry.commandName==='clear'&&entry.effectOutcome&&Date.now()<entry.effectDeadline)
   &&!(entry.rewindResume&&Date.now()<entry.rewindResume.deadline))agentCommandDialogs.delete(id);
}
// An inline local-jsx callback emits adjacent native user rows instead of a system local_command row.
function inlineParentCommandOutput(n,rows,before,run){
 const envelope=n.runtime.Xse(run.command,run.args);
 const isNewOriginal=row=>row?.type==='user'&&row.origin===undefined&&row.isMeta!==true
  &&typeof row.uuid==='string'&&!before.has(row.uuid)&&typeof row.message?.content==='string';
 const opening='<local-command-stdout>',closing='</local-command-stdout>';
 let result;
 for(let index=1;index<rows.length;index++){
  const invocation=rows[index-1],output=rows[index];
  if(!isNewOriginal(invocation)||invocation.message.content!==envelope||!isNewOriginal(output)
    ||(output.parentUuid!==undefined&&output.parentUuid!==invocation.uuid))continue;
  const content=output.message.content;
  if(!content.startsWith(opening)||!content.endsWith(closing))continue;
  const text=content.slice(opening.length,-closing.length);
  if(text.length>65536)continue;
  if(result)return;
  result=text===''||text===n.questionOptions.gu
   ?{kind:'command_complete',messageId:invocation.uuid,commandName:run.command}
   :{kind:'command_output',messageId:output.uuid,commandName:run.command,text,isErrored:false};
 }
 return result;
}
function submitNativeBackgroundDraft(n,binding,text){
 const seen=new Set(),pending=[n.themeRoots.ai().get(process.stdout)?.container?.current],drafts=[];
 while(pending.length){
  const fiber=pending.pop();if(!fiber||seen.has(fiber))continue;
  if(seen.size>=4096)throw Error('The native background prompt is unavailable');
  seen.add(fiber);
  const {type,memoizedProps:props}=fiber;
  if(typeof type==='function'&&type.name==='kXe'&&props?.scope?.sessionBinding===binding){
   const draft=props.draft,controller=draft?.constructor;
   if(typeof controller==='function'&&controller.name==='zG'
     &&nativeModelFunctionHash(type)==='fcb880428b48a7fdab71b3ed98bb9d9318d9fcce63640d79836ee5ecaa2c267d'
     &&nativeModelFunctionHash(controller)==='c0082689cd3824513d6a348d4e40988de563671bf052d880f382f483f72771f3')drafts.push(draft);
  }
  if(fiber.sibling)pending.push(fiber.sibling);
  if(fiber.child)pending.push(fiber.child);
 }
 const [draft]=drafts;
 if(drafts.length!==1||draft.mode!=='prompt'||draft.value!==text||typeof draft.submit!=='function'||draft.submit(text)!==true)
  throw Error('Claude did not acknowledge the background prompt');
}
async function dispatchNativeAgentInput(n,request,abort){return dispatchNativeInput(n,request,abort,false);}
async function dispatchNativeInput(n,request,abort,main,parentTicket){
 await n.gate._Jo('desktop');
 if(!clients.has(request.client_id)||!clientViewCurrent(n,request.client_id))throw Error('Native Agent UI client is detached');
 if(agentDispatch||[...agentCommandDialogs.values()].some(entry=>!entry.closed))throw Error('A native Agent submission or command is pending');
 const binding=originalContext??n.runtime.ey(),facts=nativeViewFacts(n,binding,abort);
 if(main?facts.view.kind!=='main':facts.view.kind!=='agent'||!facts.view.taskId)throw Error(main?'Return to the native main view before running a parent command':'No native Agent is selected');
 const identityCurrent=()=>{const now=nativeViewFacts(n,binding,new AbortController());if(now.sessionId!==facts.sessionId||now.sequence!==facts.sequence)throw Error('Native Agent selection changed');};
 const viewCurrent=()=>{identityCurrent();if(!clients.has(request.client_id)||!clientViewCurrent(n,request.client_id))throw Error('Native Agent UI client is detached');};
 const current=()=>{abort.signal.throwIfAborted();viewCurrent();};
 if(typeof request.text!=='string'||request.text.length>(main?32768:nativeUiTextMaxLength)||!request.text.trim())throw Error('Native input is empty or too long');
 const prepared=n.runtime.GYt(request.text,{});
 const text=prepared.input.trimEnd(),context=binding.toolContext(abort),composer=binding.composer;
 const parsed=n.commandInput.IS(text),command=parsed&&n.engine.Rs(parsed.commandName,binding.commands());
 const expectedRun=command&&['local','local-jsx'].includes(command.type)?n.engine.Cie(command,parsed.args):undefined;
 const addressed=parentTicket?.addressed;
 const requireAddress=()=>{if(addressed&&!sameNativeTeamAddress(addressed,nativeTeamAddress(n,context,text)))throw Error('Claude teammate changed; your draft was retained');};
 requireAddress();
 if(main&&!expectedRun&&!addressed)return {kind:'not_command'};
 if(prepared.removed.removedTotal>0)return {kind:'review',text:prepared.input,removed:prepared.removed.removedTotal};
 const task=main?undefined:Object.values(context.taskRegistry.all()).find(value=>n.runtime.flt(value)?.id===facts.view.taskId);
 // Pane-backed task records belong to a separate Claude process, which reads its own terminal.
 const acceptsInput=task?.type==='local_agent'&&!task.resuming||task?.type==='in_process_teammate'&&task.status==='running'&&typeof task.paneTeardown!=='function';
 if(!main&&!acceptsInput)throw Error('This Agent cannot accept input now');
 const original=await composer.read();current();
 if(original.text)throw Error('The native terminal has an unsent draft; your app draft was retained');
 const saved=main?[]:await binding.savedAgentMessages(facts.view.taskId);current();
 const before=new Set([...(saved??[]),...(task?context.taskRegistry.getTranscript(task.id)?.messages??[]:[])].map(row=>row.uuid));
 const notices=()=>{const state=context.getAppState();return [state.notifications?.current,...(state.notifications?.queue??[])].filter(Boolean);};
 const priorNotices=new Set(notices());
 const parentBefore=new Set((binding.messages?.()??[]).map(row=>row.uuid));
 // Preparing and restoring the hidden terminal draft are composer operations. The desktop fill already reported its change.
 const writeDraft=value=>{
  const write=()=>composer.write(value,'replace');
  return composer.attribute?composer.attribute({kind:'composer'},write):write();
 };
 const restore=async()=>{try{identityCurrent();const draft=await composer.read();identityCurrent();if(draft.text.trimEnd()===text)await writeDraft(original.text);}catch{} };
 const backgroundAgent=!main&&typeof config.jobSessionId==='string';
 const backgroundMainRewind=main&&typeof config.jobSessionId==='string'&&text==='/rewind'&&command?.name==='rewind';
 const effectTicket=backgroundAgent&&command?.type==='local'&&['compact','clear','rewind'].includes(command.name)?{binding}:undefined;
 if(effectTicket||parentTicket&&(command?.type==='local'||command?.type==='local-jsx'&&command.name==='ultraplan'))observeNativeParentCommand(command);
 const operation={native:n,binding,parentTicket,effectTicket,backgroundAgent,backgroundMainRewind,commandDefinition:command,clientId:request.client_id,taskId:facts.view.taskId,sessionId:facts.sessionId,sequence:facts.sequence,commandName:expectedRun?.command,current:viewCurrent,restore,dialog:undefined};
 agentDispatch=operation;installAgentCommandObserver(context);
 try{
  const fill=await writeDraft(text);current();
  if(fill?.isFilled===false&&fill.refusal==='dialog'){
   throw Error(expectedRun?'Respond to the open Claude Code prompt before running this command.':'Respond to the open Claude Code prompt before sending input.');
  }
  if((await composer.read()).text!==text)throw Error('Original native draft preparation was not acknowledged');
  current();requireAddress();
  if(backgroundAgent||backgroundMainRewind)submitNativeBackgroundDraft(n,binding,text);
  else await ownerPost('/view-enter',{pid:process.pid,kind:facts.view.kind,taskId:facts.view.taskId,revision:facts.sequence});
  const deadline=Date.now()+4000;
  while(parentTicket&&!addressed||Date.now()<deadline){
   if(parentTicket){
    abort.signal.throwIfAborted();
    const run=parentTicket.lifecycle;
    if(run?.failed)throw Error('Original native command failed after dispatch; do not retry automatically');
    if(run?.reset&&!run.returned){await new Promise(resolve=>setTimeout(resolve,20));continue;}
    parentCommandScope(n,parentTicket,true);
    if(run?.returned&&run.ultraplan){
     const draft=run.ultraplan.draft;
     if(!draft)return {kind:'ultraplan_settled'};
     const nativeDraft=await composer.read();current();
     if(nativeDraft.text===draft){
      // Transfer the exact returned draft out of the hidden native composer.
      await writeDraft(original.text);current();
      return {kind:'ultraplan_settled',draft};
     }
     if(Date.now()>=run.ultraplanDeadline)throw Error('Claude did not return the expected Ultraplan draft');
    }

    if(run?.returned&&run.commandMessageId){
     if(run.reset&&run.sessionAfter!==facts.sessionId)return {kind:'command_complete',commandName:expectedRun.command,messageId:run.commandMessageId,sessionId:run.sessionAfter,conversationId:run.reset.conversationId};
     if(run.resultType==='compact'&&run.boundaryId&&nativeManualCompactBoundary(binding,run.boundaryId))return {kind:'command_complete',commandName:expectedRun.command,messageId:run.commandMessageId,boundaryId:run.boundaryId};
     if(run.emptyText)return {kind:'command_complete',commandName:expectedRun.command,messageId:run.commandMessageId};
    }
   }else current();
   if(operation.dialog){const value=operation.dialog;if(value.kind==='panel')return {kind:'panel',id:value.id,commandName:value.commandName};return {kind:'confirmation',id:value.id,title:value.title,confirmLabel:value.confirmLabel,commandName:value.commandName};}
   const rows=task?context.taskRegistry.getTranscript(task.id)?.messages??[]:[];
   const row=rows.find(row=>!before.has(row.uuid)&&row.type==='user'&&row.isMeta!==true&&row.origin?.kind==='human'&&row.message?.content===text);
   if(row)return {kind:'input',messageId:row.uuid,previousStatus:task.status};
   if(expectedRun){
    const outputs=(binding.messages?.()??[]).filter(row=>!parentBefore.has(row.uuid)&&row.type==='system'&&row.subtype==='local_command'&&row.commandRun?.command===expectedRun.command&&row.commandRun?.args===expectedRun.args&&row.commandRun?.plugin===expectedRun.plugin);
    if(outputs.length===1){
     const row=outputs[0],result=n.commandOutput.s4t(row.content,row.uuid,row.timestamp,row.contextUsage,row.commandRun,row.usageReport,row.commandOutcome),content=result?.message?.content;
     const output=typeof content==='string'?content:Array.isArray(content)?content.filter(block=>block.type==='text').map(block=>block.text).join('\n'):undefined;
     if(typeof output==='string'&&output.length>0&&output.length<=65536)return {kind:'command_output',messageId:row.uuid,commandName:expectedRun.command,text:output,isErrored:(n.commandTags.Ms(row.content,'local-command-stderr')??'').trim()!=='',...(typeof row.commandOutcome?.kind==='string'?{outcome:row.commandOutcome.kind}:{})};
    }
   }
   if(main&&expectedRun&&command.type==='local-jsx'){
    const inline=inlineParentCommandOutput(n,binding.messages?.()??[],parentBefore,expectedRun);
    if(inline)return inline;
   }
   if(parentTicket?.lifecycle?.ultraplanDeadline&&Date.now()>=parentTicket.lifecycle.ultraplanDeadline)throw Error('Claude did not report the Ultraplan command outcome');
   if(addressed){
    const receipt=notices().find(value=>!priorNotices.has(value)&&(
     value.key==='direct-message-sent'&&value.text==='Sent to @'+addressed.name||
     value.key==='direct-message-failed'&&value.text?.startsWith("Couldn't write to @"+addressed.name+"'s inbox")));
    if(receipt?.key==='direct-message-failed')return {kind:'blocked',message:receipt.text};
    if(receipt&&!(await composer.read()).text){current();return {kind:'direct_message',recipient:addressed.name};}
   }
   const notice=notices().find(value=>!priorNotices.has(value)&&value.key==='agent-view-command-notice');
   if(notice){await restore();return {kind:'blocked',message:notice.text??notice.segments?.map(segment=>segment.text??'').join('')??'Native command was blocked'};}
   await new Promise(resolve=>setTimeout(resolve,20));
  }
  throw Error('Original native submission had no acknowledged outcome; your app draft was retained');
 }finally{if(agentDispatch===operation)agentDispatch=undefined;if(!operation.dialog)await restore();}
}
`
