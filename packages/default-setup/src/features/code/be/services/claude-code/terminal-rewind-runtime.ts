/** Read the original Rewind picker and its mounted controls within the pinned terminal host. */
export const claudeTerminalRewindRuntime = String.raw`
const nativeRewindSelectorHash='486f0ede84af808daea9d610d913310c0aa1a77be856f8b1ce3d093b9eefbe9c';
function nativeRewindMessageLabel(message){
 const input=message?.stackedOriginalInput??message?.message?.content;
 if(typeof input==='string')return input.trim().slice(0,2048)||'(no prompt)';
 if(Array.isArray(input))return input.filter(block=>block?.type==='text'&&typeof block.text==='string').map(block=>block.text).join(' ').trim().slice(0,2048)||'(no text)';
 return '(no prompt)';
}
function nativeRewindRows(control){
 if(control.children.length>4096)throw Error('Native Rewind history exceeds the supported size');
 const ids=new Set();
 return control.children.map((item,index)=>{
  const row=item?.props?.children?.props;
  const id=item?.key;
  if(typeof id!=='string'||id.length>256||id!==row?.message?.uuid||ids.has(id))throw Error('Native Rewind history row changed');
  ids.add(id);
  const kind=row.isCurrent?'current':row.isPreClear?'previous_session':'message';
  const text=kind==='current'?'(current)':kind==='previous_session'?'/resume '+row.parentSessionId+' (previous session)':nativeRewindMessageLabel(row.message);
  const metadata=row.metadata, filesChanged=metadata?.filesChanged?.length;
  return {id,text,kind,index,...(typeof row.message.timestamp==='string'&&kind==='message'?{timestamp:row.message.timestamp}:{}),
   ...(row.metadataLoaded?{filesChanged:Number.isSafeInteger(filesChanged)?filesChanged:null}:{})};
 });
}
function nativeRewindFrame(n,entry){
 entry.current();
 if(entry.commandName!=='rewind'||entry.closed||entry.answered||!nativeRewindPicker(entry.originalType))throw Error('Native Rewind picker expired');
 if(!entry.store.getState().open.some(row=>row.id===entry.dialogId&&row.kind==='local_jsx'&&row.payload?.nodeId===entry.nodeId))throw Error('Native Rewind picker was replaced');
 const fibers=nativeModelFibers(n.themeRoots.ai().get(process.stdout)?.container?.current);
 const owners=fibers.filter(fiber=>fiber.type===entry.originalType&&fiber.memoizedProps?.onClose===entry.originalProps.onClose);
 if(owners.length!==1)throw Error('Native Rewind picker is not uniquely mounted');
 const selectors=nativeModelFibers(owners[0]).filter(fiber=>nativeModelFunctionHash(fiber.type)===nativeRewindSelectorHash);
 if(selectors.length!==1)throw Error('Native Rewind selector changed');
 const descendants=nativeModelFibers(selectors[0]);
 const wrappers=descendants.filter(fiber=>fiber.memoizedProps?.title==='Rewind'&&typeof fiber.memoizedProps.onCancel==='function');
 if(wrappers.length!==1)throw Error('Native Rewind dialog changed');
 const body=nativeModelFibers(wrappers[0]);
 const lists=body.filter(fiber=>typeof fiber.memoizedProps?.onSelect==='function'&&Array.isArray(fiber.memoizedProps.children)
  &&fiber.memoizedProps.children.some(row=>row?.props?.children?.props?.isCurrent===true));
 const choices=body.filter(fiber=>typeof fiber.memoizedProps?.onChange==='function'&&Array.isArray(fiber.memoizedProps.options)
  &&fiber.memoizedProps.options.some(option=>option?.value==='conversation'&&option.label==='Restore conversation'));
 if(lists.length+choices.length>1)throw Error('Native Rewind controls are ambiguous');
 const control=(lists[0]??choices[0])?.memoizedProps;
 let snapshot;
 if(lists.length){
  snapshot={stage:'history',rows:nativeRewindRows(control),selectedIndex:control.defaultFocusIndex,disabled:control.isDisabled===true};
 }else if(choices.length){
  const selected=body.filter(fiber=>fiber.memoizedProps?.userMessage&&fiber.memoizedProps.isCurrent===false);
  if(selected.length!==1||control.options.length>8)throw Error('Native Rewind restore preview changed');
  const message=selected[0].memoizedProps.userMessage;
  if(typeof message.uuid!=='string')throw Error('Native Rewind restore message changed');
  const options=control.options.map(option=>{
   if(typeof option.value!=='string'||typeof option.label!=='string')throw Error('Native Rewind choice changed');
   return {value:option.value,label:option.label,input:option.type==='input'};
  });
  snapshot={stage:'options',selectedId:message.uuid,text:nativeRewindMessageLabel(message),options,defaultChoice:control.defaultFocusValue,disabled:control.isDisabled===true};
 }else{
  const paragraphs=body.filter(fiber=>fiber.tag===6&&typeof fiber.memoizedProps==='string')
   .map(fiber=>fiber.memoizedProps.trim()).filter(Boolean);
  snapshot={stage:'notice',paragraphs:paragraphs.slice(0,32).map(text=>text.slice(0,2048))};
 }
 const encoded=JSON.stringify(snapshot),cancel=wrappers[0].memoizedProps.onCancel,before=entry.rewindFrame;
 if(!before||before.encoded!==encoded||before.control!==control||before.cancel!==cancel){
  entry.rewindFrame={encoded,control,cancel,snapshot:{...snapshot,revision:randomUUID()}};
 }
 return entry.rewindFrame;
}
`
