/** Runs inside the pinned CLI. Each desktop attachment gets its own native hook and register. */
export const claudeTerminalVimRuntime = String.raw`
function createNativeVimBridge(current) {
 const editors=new Map();
 let dependencies;
 function release(id){
  const entry=editors.get(id);if(!entry)return;
  editors.delete(id);
  entry.lifetime.abort();
  entry.root?.unmount();
 }
 function clear(){for(const id of editors.keys())release(id);}
 async function open(n,entry){
  dependencies??=(async()=>{
   const hook=await import('/$bunfs/root/chunk-cenq37bz.js');
   const react=await import('/$bunfs/root/chunk-ged0ft2g.js');
   const scratch=await import('/$bunfs/root/chunk-hdxpvbx1.js');
   const streams=await import('node:stream');
   return {useVim:hook.Lqr,layoutEffect:react.Jt,readScratch:scratch.W6o,replaceScratch:scratch.G6o,PassThrough:streams.PassThrough};
  })();
  const {useVim,layoutEffect,readScratch,replaceScratch,PassThrough}=await dependencies;
  entry.lifetime.signal.throwIfAborted();
  const stdout=new PassThrough();
  stdout.resume();
  const stdin=new PassThrough();
  // The original renderer supplies the hook's contexts and commits its state updates.
  // Its isolated streams never receive terminal input and never paint the real terminal.
  function Editor({box,commit}){
   const shared=readScratch();
   replaceScratch(entry.scratch);
   let vim;
   try{
    vim=useVim({value:box.text,onChange:text=>{entry.edit.text=text;},
     columns:box.columns,isActive:false,disableEscapeDoublePress:false,
     onUndo:()=>{entry.edit.undo=true;}});
   }finally{replaceScratch(shared);}
   layoutEffect(()=>{commit(vim);},[commit,vim]);
   return null;
  }
  entry.element=(box,commit)=>n.jsx.e(Editor,{box,commit});
  const root=await n.terminalComponents.fce({stdout,stderr:stdout,stdin,patchConsole:false,exitOnCtrlC:false});
  if(entry.lifetime.signal.aborted){root.unmount();entry.lifetime.signal.throwIfAborted();}
  entry.root=root;
 }
 async function draw(entry,box,signal){
  return await new Promise((resolve,reject)=>{
   const finish=()=>signal.removeEventListener('abort',abort);
   const abort=()=>{finish();reject(signal.reason);};
   if(signal.aborted){abort();return;}
   signal.addEventListener('abort',abort,{once:true});
   try{
    entry.root.render(entry.element(box,vim=>{finish();resolve(vim);}));
   }catch(error){finish();reject(error);}
  });
 }
 function project(vim,box,consumed,undo=false){
  return {enabled:true,mode:vim.mode,pending:vim.isCommandPending,consumed,undo,
   text:box.text,cursor:box.cursor,...(vim.visualAnchor!==null?{anchor:vim.visualAnchor}:{})};
 }
 async function operate(n,request,signal){
  const {client_id:id,operation}=request;
  if(!current(n,id))throw Error('Native Vim composer is detached');
  if(n.questionVim.f8()!==true){
   release(id);
   return {enabled:false};
  }
  let entry=editors.get(id);
  if(operation==='state')return {enabled:true,mode:entry?.state?.mode??'INSERT',pending:entry?.state?.pending??false};
  const {text,cursor,columns}=request;
  if(!['key','insert'].includes(operation)||typeof text!=='string'||text.length>nativeUiTextMaxLength
   ||!Number.isSafeInteger(cursor)||cursor<0||cursor>text.length||!Number.isSafeInteger(columns)||columns<1||columns>500)
   throw Error('Invalid native Vim prompt');
  const key=request.key;
  if(operation==='key'&&(!key||typeof key.name!=='string'||!key.name||key.name.length>32||typeof key.sequence!=='string'
   ||key.sequence.length>32||!['ctrl','shift','alt','super'].every(name=>typeof key[name]==='boolean')))
   throw Error('Invalid native Vim key');
  if(operation==='insert'&&(typeof request.inserted!=='string'||request.inserted.length>8192))
   throw Error('Invalid native Vim insertion');
  if(!entry){
   entry={lifetime:new AbortController(),scratch:{lastFind:null,register:'',registerIsLinewise:false},queue:Promise.resolve()};
   editors.set(id,entry);
   entry.ready=open(n,entry);
  }
  const task=entry.queue.then(async()=>{
   const lifetime=AbortSignal.any([signal,entry.lifetime.signal]);
   await entry.ready;
   lifetime.throwIfAborted();
   if(!current(n,id)||n.questionVim.f8()!==true)throw Error('Native Vim composer changed');
   let vim=await draw(entry,{text,cursor,columns},lifetime);
   lifetime.throwIfAborted();
   let consumed=false;
   const edit={text,cursor,undo:false};
   entry.edit=edit;
   try{
    if(operation==='insert')vim.recordInsert(request.inserted);
    else{
     const event=new n.nativeKeyEvents.zDe({name:key.name,sequence:key.sequence,ctrl:key.ctrl,shift:key.shift,
      meta:key.alt,option:key.alt,super:key.super,fn:false},{soloKeypress:true});
     vim.handleKeyDown(event,{offset:cursor,setOffset:offset=>{edit.cursor=offset;},handleKeyDown(){}});
     consumed=event.defaultPrevented;
    }
   }finally{entry.edit=undefined;}
   if(edit.text.length>nativeUiTextMaxLength)throw Error('Native Vim result exceeds the prompt limit');
   edit.cursor=Math.max(0,Math.min(edit.text.length,edit.cursor));
   vim=await draw(entry,{...edit,columns},lifetime);
   if(!current(n,id)||n.questionVim.f8()!==true)throw Error('Native Vim composer changed');
   const result=project(vim,edit,consumed,edit.undo);
   entry.state={mode:result.mode,pending:result.pending};
   return result;
  });
  entry.queue=task.catch(()=>{if(editors.get(id)===entry)release(id);});
  return task;
 }
 return {operate,release,clear};
}
`
