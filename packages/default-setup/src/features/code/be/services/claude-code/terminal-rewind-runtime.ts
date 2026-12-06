/** Read the original Rewind picker and its mounted controls within the pinned terminal host. */
export const claudeTerminalRewindRuntime = String.raw`
const nativeRewindSelectorHash='91b2e74f1152fe4a8ef0c3a7b147558d145f97c28dde57d8af69b48eccbeb6e4';
const nativeRewindChoiceHash='e4dae558e89660907f9bba0c9481fcbc49b0b2efb6c32e5695b4799212e419a5';
const nativeRewindFilePreviewHash='11c4d20ee35e0d15576f6215bb91d34acb16054c09bde8dbe64a0113d6253a2a';
const nativeRewindNoticeHash='3afc606b945d902d4132bf278be6489d1a5533fcf64f4fabafe9c35dd0dca5db';
const nativeRewindCloseScope=new AsyncLocalStorage();
let retiredBackgroundRewindDraft;
const nativeRewindResumeUnconfirmed='Claude did not confirm the previous session in time. Your draft was kept.';
const nativeRewindRestoreLabels=new Map([
 ['conversation','Restore conversation'],['code','Restore code'],['both','Restore code and conversation'],
]);
const nativeRewindSummaryChoices=new Map([
 ['from',{value:'summarize',label:'Summarize from here'}],['up_to',{value:'summarize_up_to',label:'Summarize up to here'}],
]);
// Rewind changes the controller identity but does not change the daemon's restart target.
async function prepareNativePreviousRewindPersistence(entry){
 const {a:env}=await import('/$bunfs/root/chunk-4p7z14hh.js');
 const directory=env.CLAUDE_JOB_DIR, sourceSessionId=entry.sessionId;
 if(env.CLAUDE_CODE_SESSION_KIND!=='bg'||typeof directory!=='string'||!directory)
  throw Error('Claude’s background Rewind job environment is unavailable. Your draft was kept.');
 // Stock Clear passes optional StorageV5. Its job writer uses the native filesystem route when absent.
 const {storageV5:storage}=entry.rewindBinding.toolContext(new AbortController());
 const jobs=await import('/$bunfs/root/chunk-tj6zgtfh.js');
 const journal=await import('/$bunfs/root/chunk-5mp833nq.js');
 if(nativeModelFunctionHash(jobs.nho)!=='63eb369d914db40fdf0cfd0f6409a7835044d21f313641c247014d6214a08213'
    ||nativeModelFunctionHash(journal.Hu)!=='3423f0325220acefc41cfb929f707ac9ca84ec803258d5833c6b7d020d75a9e9')
  throw Error('Claude’s background Rewind storage contract changed. Your draft was kept.');
 const read=()=>{jobs.Kp(directory);return jobs.Zr(directory,storage);};
 const before=await read();
 if(!before||before.sessionId!==config.jobSessionId||!before.daemonShort||jobs.io(before.daemonShort)!==directory||before.resumeSessionId!==sourceSessionId)
  throw Error('Claude’s background Rewind job changed. Your draft was kept.');
 return async sessionId=>{
  const current=await read(), path=journal.Hu();
  if(current?.sessionId!==before.sessionId||current.daemonShort!==before.daemonShort||
     current.resumeSessionId!==sourceSessionId||typeof path!=='string'||!path.endsWith('/'+sessionId+'.jsonl'))
   throw Error('Claude’s background Rewind target changed. Your draft was kept.');
  await jobs.nho(sessionId,path,storage);
  const persisted=await read();
  if(persisted?.sessionId!==before.sessionId||persisted.daemonShort!==before.daemonShort||
     persisted.resumeSessionId!==sessionId||persisted.linkScanPath!==path)
   throw Error('Claude resumed the conversation but did not save the restart target. Your draft was kept.');
 };
}
function observeNativeRewindController(n,controller,getEntry){
 if(!controller||typeof controller!=='object')return controller;
 const methods=new WeakMap();
 return new Proxy(controller,{get(owner,key){
  const value=Reflect.get(owner,key,owner);
  if(typeof value!=='function')return value;
  if(!methods.has(value)){
   const forwarded=key==='handleSummarize'?function(message,context,direction){
    const attempt=nativeRewindCloseScope.getStore(), entry=getEntry();
    if(attempt?.summary&&attempt===entry?.rewindAttempt){
     if(attempt.summary.accepted||message?.uuid!==attempt.target||direction!==attempt.summary.direction||context!==attempt.summary.context)
      throw Error('Claude’s summary selection or context changed. Your draft was kept.');
     entry.current();
     attempt.summary.accepted=true;
    }
    const result=Reflect.apply(value,owner,arguments);
    if(attempt?.summary&&attempt===entry?.rewindAttempt&&entry.backgroundMainRewind&&direction==='from')
     void Promise.resolve(result).then(()=>publishRetiredBackgroundRewindDraft(n,entry,attempt)).catch(()=>{});
    return result;
   }:key==='handleRestoreMessage'?async function(message,source){
    const entry=getEntry(),attempt=nativeRewindCloseScope.getStore();
    if(!attempt?.direct||attempt!==entry?.rewindAttempt)return Reflect.apply(value,owner,arguments);
    if(attempt.started||message?.uuid!==attempt.target||source!=='message_selector')
     throw Error('Claude’s conversation restore selection changed. Your draft was kept.');
    entry.current();
    attempt.started=true;
    try{
     const result=await Reflect.apply(value,owner,arguments);
     attempt.returned=true;
     return result;
    }finally{attempt.settled=true;}
   }:key==='resume'?async function(sessionId,record,reason){
    const entry=getEntry(),attempt=nativeRewindCloseScope.getStore();
    if(!attempt||attempt!==entry?.rewindResume)return Reflect.apply(value,owner,arguments);
    try{
     if(attempt.started||sessionId!==attempt.sessionId||reason!=='rewind_pre_clear'||!record)
      throw Error('Claude’s previous session selection changed. Your draft was kept.');
     function checkStart(){
      if(Date.now()>=attempt.deadline)throw Error(nativeRewindResumeUnconfirmed);
      entry.current();
     }
     checkStart();
     attempt.started=true;
     const persist=await prepareNativePreviousRewindPersistence(entry);
     checkStart();
     const result=await Reflect.apply(value,owner,arguments);
     const resumed=()=>nativeViewFacts(n,entry.rewindBinding,new AbortController());
     const resumedView=resumed();
     if(resumedView.sessionId!==attempt.sessionId||resumedView.view.kind==='agent'&&resumedView.view.taskId!==entry.taskId)
      throw Error('Claude did not resume the expected previous session. Your draft was kept.');
     await persist(sessionId);
     const facts=resumed();
     if(facts.sequence!==resumedView.sequence||facts.sessionId!==sessionId)
      throw Error('Claude’s Rewind view changed. Your draft was kept.');
     attempt.outcome={sessionId:facts.sessionId,viewRevision:facts.sequence,...(facts.view.kind==='agent'?{taskId:facts.view.taskId}:{})};
     return result;
    }catch(error){
     attempt.problem=String(error?.message??error);
     throw error;
    }
   }:value.bind(owner);
   methods.set(value,forwarded);
  }
  return methods.get(value);
 }});
}
function nativeRewindMessageLabel(n,message){
 const content=message?.message?.content;
 // Claude's original picker uses the same parser and command predicate for history and preview.
 const command=n.runtime.AFn(content);
 if(command&&n.runtime.ddt(command)){
  const {message:name,args,isSkillFormat}=command;
  return (isSkillFormat?'Skill('+name+')':message.stackedOriginalInput??('/'+name+(args?' '+args:''))).slice(0,2048);
 }
 const input=message?.stackedOriginalInput??content;
 if(typeof input==='string')return input.trim().slice(0,2048)||'(no prompt)';
 if(Array.isArray(input))return input.filter(block=>block?.type==='text'&&typeof block.text==='string').map(block=>block.text).join(' ').trim().slice(0,2048)||'(no text)';
 return '(no prompt)';
}
function nativeRewindRows(n,control){
 if(control.children.length>4096)throw Error('Native Rewind history exceeds the supported size');
 const ids=new Set(),targets=[],parents=[];
 const rows=control.children.map((item,index)=>{
  const row=item?.props?.children?.props;
  const id=item?.key;
  if(typeof id!=='string'||!id.length||id.length>256||id!==row?.message?.uuid)throw Error('Native Rewind history row changed');
  ids.add(id);targets.push(id);
  const kind=row.isCurrent?'current':row.isPreClear?'previous_session':'message';
  if(kind==='previous_session')parents[index]=row.parentSessionId;
  const text=kind==='current'?'(current)':kind==='previous_session'?'/resume '+row.parentSessionId+' (previous session)':nativeRewindMessageLabel(n,row.message);
  const metadata=row.metadata, filesChanged=metadata?.filesChanged?.length;
  return {id,text,kind,index,...(typeof row.message.timestamp==='string'&&kind==='message'?{timestamp:row.message.timestamp}:{}),
   ...(row.metadataLoaded?{filesChanged:Number.isSafeInteger(filesChanged)?filesChanged:null}:{})};
 });
 // The fullscreen summary path can keep a prefix in both the current view and the summary result.
 // The native list selects by index. Keep the original UUID separately for history evidence.
 if(ids.size!==rows.length)for(const row of rows)row.id=String(row.index);
 return {rows,targets,parents};
}
function nativeRewindFilePreview(body){
 const previews=body.filter(fiber=>nativeModelFunctionHash(fiber.type)===nativeRewindFilePreviewHash);
 if(previews.length!==1||previews[0].memoizedProps?.canRestoreCode!==true)return;
 const {filesChanged,insertions,deletions}=previews[0].memoizedProps.diffStatsForRestore??{};
 if(!Array.isArray(filesChanged)||!filesChanged.length||
    !Number.isSafeInteger(insertions)||insertions<0||!Number.isSafeInteger(deletions)||deletions<0)return;
 const names=filesChanged.slice(0,2).map(file=>typeof file==='string'?file.slice(file.lastIndexOf('/')+1):'');
 if(names.some(name=>!name||name.length>1024))return;
 return {count:filesChanged.length,names,insertions,deletions};
}
function nativeRewindFrame(n,entry,allowUnrendered=false){
 entry.current();
 if(entry.commandName!=='rewind'||entry.closed||entry.answered||!nativeRewindPicker(entry.originalType))throw Error('Native Rewind picker expired');
 if(!entry.store.getState().open.some(row=>row.id===entry.dialogId&&row.kind==='local_jsx'&&row.payload?.nodeId===entry.nodeId))throw Error('Native Rewind picker was replaced');
 const fibers=nativeModelFibers(n.themeRoots.ai().get(process.stdout)?.container?.current);
 const owners=fibers.filter(fiber=>fiber.type===entry.originalType&&fiber.memoizedProps?.onClose===entry.originalProps.onClose);
 if(owners.length===0){
  // A registered dialog can be temporarily hidden by Claude's dialog host.
  entry.rewindFrame=undefined;
  if(allowUnrendered)return;
  throw Error('Claude’s Rewind picker is not visible.');
 }
 if(owners.length!==1)throw Error('Claude has multiple matching Rewind pickers.');
 const selectors=nativeModelFibers(owners[0]).filter(fiber=>nativeModelFunctionHash(fiber.type)===nativeRewindSelectorHash);
 if(selectors.length!==1)throw Error('Native Rewind selector changed');
 const descendants=nativeModelFibers(selectors[0]);
 const wrappers=descendants.filter(fiber=>fiber.memoizedProps?.title==='Rewind'&&typeof fiber.memoizedProps.onCancel==='function');
 if(wrappers.length!==1)throw Error('Native Rewind dialog changed');
 const body=nativeModelFibers(wrappers[0]);
 const lists=body.filter(fiber=>typeof fiber.memoizedProps?.onSelect==='function'&&Array.isArray(fiber.memoizedProps.children)
  &&fiber.memoizedProps.children.some(row=>row?.props?.children?.props?.isCurrent===true));
 const choices=body.filter(fiber=>nativeModelFunctionHash(fiber.type)===nativeRewindChoiceHash&&typeof fiber.memoizedProps?.onChange==='function'&&Array.isArray(fiber.memoizedProps.options)
  &&fiber.memoizedProps.options.some(option=>option?.value==='conversation'&&option.label==='Restore conversation'));
 if(lists.length+choices.length>1)throw Error('Native Rewind controls are ambiguous');
 const control=(lists[0]??choices[0])?.memoizedProps;
 let snapshot,targets,parents;
 if(lists.length){
  const history=nativeRewindRows(n,control);
  targets=history.targets;parents=history.parents;
  snapshot={stage:'history',rows:history.rows,selectedIndex:control.defaultFocusIndex,disabled:control.isDisabled===true};
 }else if(choices.length){
  const selected=body.filter(fiber=>fiber.memoizedProps?.userMessage&&fiber.memoizedProps.isCurrent===false);
  if(selected.length!==1||control.options.length>8)throw Error('Native Rewind restore preview changed');
  const message=selected[0].memoizedProps.userMessage;
  if(typeof message.uuid!=='string')throw Error('Native Rewind restore message changed');
  const options=control.options.map(option=>{
   if(typeof option.value!=='string'||typeof option.label!=='string')throw Error('Native Rewind choice changed');
   return {value:option.value,label:option.label,input:option.type==='input'};
  });
  const files=nativeRewindFilePreview(body);
  snapshot={stage:'options',selectedId:message.uuid,text:nativeRewindMessageLabel(n,message),options,defaultChoice:control.defaultFocusValue,disabled:control.isDisabled===true,...(files?{files}:{})};
 }else{
  const notices=body.filter(fiber=>typeof fiber.memoizedProps?.error==='string'&&nativeModelFunctionHash(fiber.type)===nativeRewindNoticeHash)
   .map(fiber=>fiber.memoizedProps.error.trim()).filter(Boolean);
  const paragraphs=notices.length?notices:body.filter(fiber=>fiber.tag===6&&typeof fiber.memoizedProps==='string')
   .map(fiber=>fiber.memoizedProps.trim()).filter(Boolean);
  snapshot={stage:'notice',paragraphs:paragraphs.slice(0,32).map(text=>text.slice(0,2048))};
 }
 const encoded=JSON.stringify([snapshot,targets,parents]),cancel=wrappers[0].memoizedProps.onCancel,before=entry.rewindFrame;
 if(!before||before.encoded!==encoded||before.control!==control||before.cancel!==cancel){
  entry.rewindFrame={encoded,control,cancel,targets,parents,snapshot:{...snapshot,revision:randomUUID()}};
 }
 return entry.rewindFrame;
}
function nativeRewindTargetPresent(entry,target){
 const messages=entry.rewindBinding.messages?.();
 return Array.isArray(messages)?messages.some(message=>message.uuid===target):undefined;
}
function readNativeRewindResume(n,entry,sourceSessionId){
 const attempt=entry.rewindResume;
 if(entry.commandName!=='rewind'||!attempt||sourceSessionId!==entry.sessionId)
  throw Error('Native previous-session Rewind receipt expired');
 if(Date.now()>=attempt.deadline){
  if(attempt.outcome)throw Error('Native previous-session Rewind receipt expired');
  return {open:false,problem:nativeRewindResumeUnconfirmed};
 }
 if(attempt.problem)return {open:false,problem:attempt.problem};
 const facts=nativeViewFacts(n,entry.rewindBinding,new AbortController());
 if(facts.sessionId!==entry.sessionId&&facts.sessionId!==attempt.sessionId)
  throw Error('Native Rewind session changed. Your draft was kept.');
 const outcome=attempt.outcome;
 if(!outcome)return {open:true};
 if(facts.sessionId!==outcome.sessionId||facts.sequence!==outcome.viewRevision||
    (facts.view.kind==='agent'?facts.view.taskId:undefined)!==outcome.taskId)
  throw Error('Native Rewind selection changed. Your draft was kept.');
 return {open:false,resumed:outcome};
}
async function selectNativePreviousRewindSession(entry,frame,row){
 const parent=frame.parents?.[row.index];
 if(typeof parent!=='string'||!(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(parent))||parent===entry.sessionId)
  throw Error('Claude’s previous session is unavailable.');
 const attempt={sessionId:parent,deadline:Date.now()+30000};
 entry.current();
 frame.consumed=true;
 entry.rewindResume=attempt;
 await nativeRewindCloseScope.run(attempt,()=>frame.control.onSelect(row.index));
 return {open:true};
}
async function publishRetiredBackgroundRewindDraft(n,entry,attempt){
 if(!entry.backgroundMainRewind||!entry.rewindClientRetired||entry.retiredRecallPublished||attempt.summary.direction!=='from'
  ||!nativeRewindSummaryApplied(entry,attempt,nativeRewindTargetPresent(entry,attempt.target)))return;
 const binding=entry.rewindBinding;
 const current=()=>{const facts=nativeViewFacts(n,binding,new AbortController());return facts.sessionId===entry.sessionId&&facts.view.kind==='main';};
 if(!current())return;
 const draft=await binding.composer.read();
 if(!current()||entry.retiredRecallPublished||!draft.text||attempt.recallText!==undefined&&draft.text!==attempt.recallText)return;
 entry.retiredRecallPublished=true;
 retiredBackgroundRewindDraft={binding,sessionId:entry.sessionId,hash:createHash('sha256').update(draft.text).digest('hex')};
 publish({type:'system',subtype:'apack_background_rewind_draft'});
}
async function readRetiredBackgroundRewindDraft(n,abort){
 const recall=retiredBackgroundRewindDraft;
 if(!recall)return {available:false};
 const current=()=>nativeViewFacts(n,recall.binding,abort);
 const before=current();
 if(before.sessionId!==recall.sessionId){retiredBackgroundRewindDraft=undefined;return {available:false};}
 // A selected Agent has its own composer. Leave the main draft with the native terminal.
 if(before.view.kind!=='main')return {};
 const draft=await recall.binding.composer.read();
 abort.signal.throwIfAborted();
 if(retiredBackgroundRewindDraft!==recall||current().sequence!==before.sequence)return {};
 if(createHash('sha256').update(draft.text).digest('hex')===recall.hash)return {available:true};
 retiredBackgroundRewindDraft=undefined;
 return {available:false};
}
function nativeRewindRecallText(entry,target){
 if(!entry.backgroundMainRewind||!target)return;
 const message=entry.rewindBinding.messages?.()?.find(row=>row.uuid===target&&row.type==='user');
 const content=message?.message?.content;
 // Preserve native-only media and structured drafts. There is no byte-equivalent text upload for them.
 if(message?.imagePasteIds?.length||Array.isArray(content)&&(content.length!==1||content[0]?.type!=='text'))return;
 const text=message?.stackedOriginalInput??(Array.isArray(content)?content[0]?.text:content);
 if(typeof text==='string'&&text.trim()&&text.length<=32768)return text;
}
async function readNativeRewindRecall(entry,expected){
 entry.current();
 const composer=entry.rewindBinding.composer;
 const draft=await composer.read();
 entry.current();
 if(!draft.text)return;
 return draft.text===expected?{text:expected,expiresAt:Date.now()+8000}:true;
}
async function acknowledgeNativeRewindDraft(entry){
 const recall=entry.rewindRecall;
 if(!entry.closed||!recall||recall===true||recall.expiresAt<=Date.now())return {open:false};
 entry.rewindRecall=undefined;
 const composer=entry.rewindBinding.composer;
 const draft=await composer.read();
 entry.current();
 if(draft.text===recall.text){
  const clear=()=>composer.write('','replace');
  await (composer.attribute?composer.attribute({kind:'composer'},clear):clear());
 }
 return {open:false};
}
async function nativeRewindClosed(entry){
 if(entry.rewindRestored){
  await entry.rewindRecallReading;
  const recall=entry.rewindRecall;
  if(recall===true)return {open:false,restored:true,terminalDraftRetained:true};
  return {open:false,restored:true,...(recall&&recall.expiresAt>Date.now()?{recalledDraft:recall.text}:{})};
 }
 const attempt=entry.rewindAttempt;
 if(!attempt)return {open:false};
 const targetPresent=nativeRewindTargetPresent(entry,attempt.target);
 const nativeComplete=attempt.nativeClosed&&attempt.returned;
 const correctHistory=attempt.summary
  ?nativeComplete&&nativeRewindSummaryApplied(entry,attempt,targetPresent)
  :targetPresent===(attempt.choice==='code')&&(!attempt.direct&&attempt.choice==='conversation'||nativeComplete);
 if(correctHistory){
  entry.rewindRestored=true;
  if(entry.backgroundMainRewind&&attempt.recallsDraft){
   entry.rewindRecallReading=readNativeRewindRecall(entry,attempt.recallText).then(recall=>{entry.rewindRecall=recall;},()=>{});
  }
  return nativeRewindClosed(entry);
 }
 if(!nativeRewindActionPending(attempt))return {open:false,problem:'Claude did not confirm the rewind. Your draft was kept.'};
 return {open:true,rewind:attempt.waiting};
}
function nativeRewindSummaryApplied(entry,attempt,targetPresent){
 const {accepted,direction,context,before}=attempt.summary;
 const messages=entry.rewindBinding.messages?.();
 return accepted&&Array.isArray(messages)&&targetPresent===(direction==='up_to')
  &&messages.some(row=>row.type==='system'&&row.subtype==='compact_boundary'&&row.compactMetadata?.trigger==='manual'&&!before.has(row.uuid))
  &&messages.some(row=>row.type==='user'&&row.isCompactSummary===true&&!before.has(row.uuid)
   &&(!row.summarizeMetadata||row.summarizeMetadata.direction===direction&&row.summarizeMetadata.userContext===context));
}
function nativeRewindSummaryOption(frame,direction){
 const expected=nativeRewindSummaryChoices.get(direction);
 if(!expected||frame.snapshot.stage!=='options')return;
 return frame.control.options.find(option=>option.type==='input'&&option.value===expected.value&&option.label===expected.label&&typeof option.onChange==='function');
}
function nativeRewindActionPending(attempt){
 return attempt&&!(attempt.direct&&attempt.settled&&!attempt.returned)
  &&(Date.now()<attempt.deadline||attempt.choice!=='conversation'&&!attempt.settled);
}
async function nativeRewindPanel(n,entry,request){
 if(entry.rewindResume&&!entry.closed)throw Error('Claude is still resuming the previous session.');
 if(entry.closed){
  if(request.operation!=='rewind-read')throw Error('Native Rewind picker expired');
  return entry.rewindResume?readNativeRewindResume(n,entry,entry.sessionId):nativeRewindClosed(entry);
 }
 const inFlight=entry.rewindAttempt;
 if(nativeRewindActionPending(inFlight)){
  if(request.operation==='rewind-read')return {open:true,rewind:inFlight.waiting};
  throw Error('Claude is still restoring the conversation.');
 }
 const before=nativeRewindFrame(n,entry,request.operation==='rewind-read');
 if(!before)return {open:true};
 const snapshot=before.snapshot,action=request.action;
 if(request.operation==='rewind-read')return {open:true,rewind:snapshot};
 if(!action||action.revision!==snapshot.revision||snapshot.disabled||before.consumed)throw Error('Native Rewind controls changed; refresh before choosing.');
 const row=action.kind==='row'&&snapshot.stage==='history'?snapshot.rows.find(row=>row.id===action.id):undefined;
 const requestedChoice=action.kind==='restore'?action.choice??'conversation':undefined;
 const choice=snapshot.stage==='options'&&nativeRewindRestoreLabels.has(requestedChoice)
  ?snapshot.options.find(option=>option.value===requestedChoice&&option.label===nativeRewindRestoreLabels.get(requestedChoice)&&!option.input):undefined;
 const summaryOption=action.kind==='summarize'?nativeRewindSummaryOption(before,action.direction):undefined;
 if(action.kind!=='cancel'&&!row&&!choice&&!summaryOption)throw Error('Native Rewind action is unavailable');
 if(choice&&choice.value!=='conversation'&&!snapshot.files)throw Error('Claude’s file restore preview is unavailable.');
 if(row?.kind==='previous_session')return selectNativePreviousRewindSession(entry,before,row);
 const target=choice||summaryOption?snapshot.selectedId:row?.kind==='message'?before.targets[row.index]:undefined;
 if(target&&nativeRewindTargetPresent(entry,target)!==true)throw Error('Native Rewind history changed; refresh before choosing.');
 entry.current();
 before.consumed=true;
 entry.rewindAttempt=undefined;
 const deadline=Date.now()+2500;
 if(row){
  if(target){
   const attempt={target,direct:true,choice:'conversation',deadline:Date.now()+30000,
    recallsDraft:true,recallText:nativeRewindRecallText(entry,target),waiting:{...snapshot,revision:randomUUID(),disabled:true}};
   entry.rewindAttempt=attempt;
   try{await nativeRewindCloseScope.run(attempt,()=>before.control.onSelect(row.index));}
   finally{if(!attempt.started)entry.rewindAttempt=undefined;}
  }else await before.control.onSelect(row.index);
 }else if(choice||summaryOption){
  const recall=choice?.value==='conversation'||choice?.value==='both'||action.kind==='summarize'&&action.direction==='from';
  const attempt={target,deadline,choice:choice?.value??summaryOption.value,
   recallsDraft:recall,recallText:recall?nativeRewindRecallText(entry,target):undefined,waiting:{...snapshot,revision:randomUUID(),disabled:true}};
  entry.rewindAttempt=attempt;
  try{
   let controls=before.control;
   if(summaryOption){
    if(typeof action.context!=='string'||action.context.length>2048)throw Error('Invalid native summary context');
    const context=action.context.trim();
    const messages=entry.rewindBinding.messages?.();
    if(!Array.isArray(messages))throw Error('Claude’s summary history is unavailable.');
    attempt.summary={direction:action.direction,context:context||undefined,before:new Set(messages.map(row=>row.uuid))};
    summaryOption.onChange(context);
    await new Promise(resolve=>setImmediate(resolve));
    const afterEdit=nativeRewindFrame(n,entry);
    if(afterEdit.snapshot.selectedId!==target||afterEdit.snapshot.disabled||!nativeRewindSummaryOption(afterEdit,action.direction))
     throw Error('Claude’s summary controls changed. Your draft was kept.');
    controls=afterEdit.control;
   }
   await nativeRewindCloseScope.run(attempt,()=>controls.onChange(attempt.choice));
   attempt.returned=true;
  }finally{attempt.settled=true;}
 }else await before.cancel();
 while(Date.now()<deadline){
  entry.current();
  if(entry.closed){
   if(entry.rewindAttempt){
    const result=await nativeRewindClosed(entry);
    if(!result.open)return result;
   }else if(!target)return {open:false};
  }else if(!choice&&!summaryOption){
   const attempt=entry.rewindAttempt;
   if(attempt?.direct&&attempt.settled&&!attempt.returned)entry.rewindAttempt=undefined;
   if(!entry.rewindAttempt){
    const after=nativeRewindFrame(n,entry);
    if(after!==before)return {open:true,rewind:after.snapshot};
   }
  }
  await new Promise(resolve=>setTimeout(resolve,50));
 }
 if(entry.closed)return entry.rewindAttempt?nativeRewindClosed(entry):{open:false,problem:'Claude did not confirm the rewind. Your draft was kept.'};
 if(entry.rewindAttempt?.direct&&nativeRewindActionPending(entry.rewindAttempt))return {open:true,rewind:entry.rewindAttempt.waiting};
 const after=nativeRewindFrame(n,entry);
 if(after.snapshot.stage==='notice'&&after.snapshot.paragraphs.length)return {open:true,rewind:after.snapshot};
 return {open:true,rewind:after.snapshot,problem:'Claude has not updated the Rewind picker yet.'};
}
`
