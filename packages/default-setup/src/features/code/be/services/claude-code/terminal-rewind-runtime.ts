/** Read the original Rewind picker and its mounted controls within the pinned terminal host. */
export const claudeTerminalRewindRuntime = String.raw`
const nativeRewindSelectorHash='486f0ede84af808daea9d610d913310c0aa1a77be856f8b1ce3d093b9eefbe9c';
const nativeRewindChoiceHash='0b150b8f2b7cf9d0b6626c3c9bb48f124bfa8e660bd23a8d9251e24fdfd699e3';
const nativeRewindFilePreviewHash='5fc9193a26820edff18f8568582d3d2966a2a3043a78f2b4df77fcc19cce057f';
const nativeRewindCloseScope=new AsyncLocalStorage();
const nativeRewindRestoreLabels=new Map([
 ['conversation','Restore conversation'],['code','Restore code'],['both','Restore code and conversation'],
]);
const nativeRewindSummaryChoices=new Map([
 ['from',{value:'summarize',label:'Summarize from here'}],['up_to',{value:'summarize_up_to',label:'Summarize up to here'}],
]);
function observeNativeRewindController(controller,getEntry){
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
    return Reflect.apply(value,owner,arguments);
   }:value.bind(owner);
   methods.set(value,forwarded);
  }
  return methods.get(value);
 }});
}
function nativeRewindMessageLabel(message){
 const input=message?.stackedOriginalInput??message?.message?.content;
 if(typeof input==='string')return input.trim().slice(0,2048)||'(no prompt)';
 if(Array.isArray(input))return input.filter(block=>block?.type==='text'&&typeof block.text==='string').map(block=>block.text).join(' ').trim().slice(0,2048)||'(no text)';
 return '(no prompt)';
}
function nativeRewindRows(control){
 if(control.children.length>4096)throw Error('Native Rewind history exceeds the supported size');
 const ids=new Set(),targets=[];
 const rows=control.children.map((item,index)=>{
  const row=item?.props?.children?.props;
  const id=item?.key;
  if(typeof id!=='string'||!id.length||id.length>256||id!==row?.message?.uuid)throw Error('Native Rewind history row changed');
  ids.add(id);targets.push(id);
  const kind=row.isCurrent?'current':row.isPreClear?'previous_session':'message';
  const text=kind==='current'?'(current)':kind==='previous_session'?'/resume '+row.parentSessionId+' (previous session)':nativeRewindMessageLabel(row.message);
  const metadata=row.metadata, filesChanged=metadata?.filesChanged?.length;
  return {id,text,kind,index,...(typeof row.message.timestamp==='string'&&kind==='message'?{timestamp:row.message.timestamp}:{}),
   ...(row.metadataLoaded?{filesChanged:Number.isSafeInteger(filesChanged)?filesChanged:null}:{})};
 });
 // The fullscreen summary path can keep a prefix in both the current view and the summary result.
 // The native list selects by index. Keep the original UUID separately for history evidence.
 if(ids.size!==rows.length)for(const row of rows)row.id=String(row.index);
 return {rows,targets};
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
function nativeRewindFrame(n,entry){
 entry.current();
 if(entry.commandName!=='rewind'||entry.closed||entry.answered||!nativeRewindPicker(entry.originalType))throw Error('Native Rewind picker expired');
 if(!entry.store.getState().open.some(row=>row.id===entry.dialogId&&row.kind==='local_jsx'&&row.payload?.nodeId===entry.nodeId))throw Error('Native Rewind picker was replaced');
 const fibers=nativeModelFibers(n.themeRoots.ai().get(process.stdout)?.container?.current);
 const owners=fibers.filter(fiber=>fiber.type===entry.originalType&&fiber.memoizedProps?.onClose===entry.originalProps.onClose);
 if(owners.length===0)throw Error('Claude’s Rewind picker is not visible.');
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
 let snapshot,targets;
 if(lists.length){
  const history=nativeRewindRows(control);
  targets=history.targets;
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
  snapshot={stage:'options',selectedId:message.uuid,text:nativeRewindMessageLabel(message),options,defaultChoice:control.defaultFocusValue,disabled:control.isDisabled===true,...(files?{files}:{})};
 }else{
  const paragraphs=body.filter(fiber=>fiber.tag===6&&typeof fiber.memoizedProps==='string')
   .map(fiber=>fiber.memoizedProps.trim()).filter(Boolean);
  snapshot={stage:'notice',paragraphs:paragraphs.slice(0,32).map(text=>text.slice(0,2048))};
 }
 const encoded=JSON.stringify([snapshot,targets]),cancel=wrappers[0].memoizedProps.onCancel,before=entry.rewindFrame;
 if(!before||before.encoded!==encoded||before.control!==control||before.cancel!==cancel){
  entry.rewindFrame={encoded,control,cancel,targets,snapshot:{...snapshot,revision:randomUUID()}};
 }
 return entry.rewindFrame;
}
function nativeRewindTargetPresent(entry,target){
 const messages=entry.rewindBinding.messages?.();
 return Array.isArray(messages)?messages.some(message=>message.uuid===target):undefined;
}
function nativeRewindClosed(entry){
 if(entry.rewindRestored)return {open:false,restored:true};
 const attempt=entry.rewindAttempt;
 if(!attempt)return {open:false};
 const targetPresent=nativeRewindTargetPresent(entry,attempt.target);
 const nativeComplete=attempt.nativeClosed&&attempt.returned;
 const correctHistory=attempt.summary
  ?nativeComplete&&nativeRewindSummaryApplied(entry,attempt,targetPresent)
  :targetPresent===(attempt.choice==='code')&&(attempt.choice==='conversation'||nativeComplete);
 if(correctHistory){entry.rewindRestored=true;return {open:false,restored:true};}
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
 return attempt&&(Date.now()<attempt.deadline||attempt.choice!=='conversation'&&!attempt.settled);
}
async function nativeRewindPanel(n,entry,request){
 if(entry.closed){
  if(request.operation!=='rewind-read')throw Error('Native Rewind picker expired');
  return nativeRewindClosed(entry);
 }
 const before=nativeRewindFrame(n,entry),snapshot=before.snapshot,action=request.action;
 if(nativeRewindActionPending(entry.rewindAttempt)){
  if(request.operation==='rewind-read')return {open:true,rewind:entry.rewindAttempt.waiting};
  throw Error('Claude is still restoring the conversation.');
 }
 if(request.operation==='rewind-read')return {open:true,rewind:snapshot};
 if(!action||action.revision!==snapshot.revision||snapshot.disabled||before.consumed)throw Error('Native Rewind controls changed; refresh before choosing.');
 const row=action.kind==='row'&&snapshot.stage==='history'?snapshot.rows.find(row=>row.id===action.id):undefined;
 const requestedChoice=action.kind==='restore'?action.choice??'conversation':undefined;
 const choice=snapshot.stage==='options'&&nativeRewindRestoreLabels.has(requestedChoice)
  ?snapshot.options.find(option=>option.value===requestedChoice&&option.label===nativeRewindRestoreLabels.get(requestedChoice)&&!option.input):undefined;
 const summaryOption=action.kind==='summarize'?nativeRewindSummaryOption(before,action.direction):undefined;
 if(action.kind!=='cancel'&&!row&&!choice&&!summaryOption)throw Error('Native Rewind action is unavailable');
 if(choice&&choice.value!=='conversation'&&!snapshot.files)throw Error('Claude’s file restore preview is unavailable.');
 if(row?.kind==='previous_session')throw Error('Open the native terminal to resume the previous session.');
 const target=choice||summaryOption?snapshot.selectedId:row?.kind==='message'?before.targets[row.index]:undefined;
 if(target&&nativeRewindTargetPresent(entry,target)!==true)throw Error('Native Rewind history changed; refresh before choosing.');
 entry.current();
 before.consumed=true;
 entry.rewindAttempt=undefined;
 const deadline=Date.now()+2500;
 if(row)await before.control.onSelect(row.index);
 else if(choice||summaryOption){
  const attempt={target,deadline,choice:choice?.value??summaryOption.value,waiting:{...snapshot,revision:randomUUID(),disabled:true}};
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
    const result=nativeRewindClosed(entry);
    if(!result.open)return result;
   }else if(!target)return {open:false};
   else if(nativeRewindTargetPresent(entry,target)===false){entry.rewindRestored=true;return {open:false,restored:true};}
  }else if(!choice&&!summaryOption){
   const after=nativeRewindFrame(n,entry);
   if(after!==before)return {open:true,rewind:after.snapshot};
  }
  await new Promise(resolve=>setTimeout(resolve,50));
 }
 if(entry.closed)return entry.rewindAttempt?nativeRewindClosed(entry):{open:false,problem:'Claude did not confirm the rewind. Your draft was kept.'};
 const after=nativeRewindFrame(n,entry);
 if(after.snapshot.stage==='notice'&&after.snapshot.paragraphs.length)return {open:true,rewind:after.snapshot};
 return {open:true,rewind:after.snapshot,problem:'Claude has not updated the Rewind picker yet.'};
}
`
