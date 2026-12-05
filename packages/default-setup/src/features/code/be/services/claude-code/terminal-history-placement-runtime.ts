/** Mirror committed terminal-only placements without redispatching their native hooks. */
export const claudeTerminalHistoryPlacementRuntime = String.raw`const terminalPlacementFrames=new Map(),terminalPlacementSeen=new Map();
const terminalPlacementSignatures={
 Pg:{component:'TurnDuration',hash:'53b5427fec9b423983b721ed3152f419c62aab735d8d0fc50a797d92c80c40a8',slot:9},
 Uo:{component:'InfoNotice',hash:'32790fda3445a2da7f59d62c7e62ea9ecdb8602f82e5ab51b0497e192d687ef1',slot:8}
};
const terminalDefaultSignatures={
 TurnDuration:{name:'Eg',hash:'bae302522b9c14ab6c8c71b843f47f1c52e70b334e7a32d51b1f9e8c4132e451',slot:33},
 InfoNotice:{name:'yd',hash:'b9e8fced6d2763d7e2373765523e8c6219f677ea5cdd8473f5c292ed9639787f',slot:2}
};
const terminalRasterHashes=new Set([
 // Original Raster renderer on the pinned Darwin and Linux ARM64 executables.
 '9fe4ec364bc48360c58e39ad74ab15845f1b216c88d215710fa6e28b631bfd44',
 'ff19888f40b74052f8e7506b7b1c11b1103a0ce1a11b2009c83b1ab3ef841441'
]);
function isToolRasterPlacement(component){return component==='ToolUse'||component==='ToolResult';}
function isNativeRasterRenderer(fiber){
 if(typeof fiber.type!=='function'||fiber.type.name!=='$o')return false;
 let hash=composerFunctionHashes.get(fiber.type);
 if(!hash){hash=createHash('sha256').update(Function.prototype.toString.call(fiber.type)).digest('hex');composerFunctionHashes.set(fiber.type,hash);}
 return terminalRasterHashes.has(hash);
}
function rasterParentPlacement(fiber){
 let parent=fiber.return,remaining=128;
 while(parent&&remaining--){
  const value=parent.memoizedProps?.value;
  if(value&&typeof value.component==='string'&&typeof value.requestId==='string')return value;
  parent=parent.return;
 }
}
function isMountedNativeRaster(n,registry,requestId,plugin,key,columns,rows){
 if(n.engine.FPe(plugin)===false)return false;
 const records=registry.get(n.engine.htn(requestId,key,plugin))?.rasters;
 return [...records??[]].some(mount=>mount.plugin===plugin&&mount.requestId===requestId&&mount.key===key&&mount.columns===columns&&mount.rows===rows);
}
// The original Raster renderer's ref points to the host node updated by native paint.
function nativeMountedRasterPaint(fiber,columns,rows){
 let hook=fiber.memoizedState,remaining=16;
 while(hook&&remaining--){
  const node=hook.memoizedState?.current,attributes=node?.attributes;
  if(node?.nodeName==='ink-raw-ansi'&&node.isHidden!==true&&attributes?.rawWidth===columns&&attributes?.rawHeight===rows)
   return typeof attributes.rawText==='string'?attributes.rawText:undefined;
  hook=hook.next;
 }
}
function nativeToolRasterSources(n){
 const registry=n.nativeHost.Le().mountedRasters,sources=new Map();
 if(!registry.size)return sources;
 const root=n.themeRoots.ai().get(process.stdout)?.container?.current,pending=root?[root]:[],seen=new Set(),rejected=new Set();
 while(pending.length){
  const fiber=pending.pop();if(seen.has(fiber))continue;if(seen.size>=8192)return new Map();seen.add(fiber);
  if(fiber.sibling)pending.push(fiber.sibling);if(fiber.child)pending.push(fiber.child);
  if(!isNativeRasterRenderer(fiber))continue;
  const placement=rasterParentPlacement(fiber);
  if(!isToolRasterPlacement(placement?.component)||placement.requestId.length<1||placement.requestId.length>256)continue;
  const {plugin,elementKey:key,columns,rows,cells}=fiber.memoizedProps??{};
  if(typeof plugin!=='string'||typeof key!=='string'||typeof cells!=='string'||cells.length>65536
   ||!Number.isInteger(columns)||columns<1||columns>512||!Number.isInteger(rows)||rows<1||rows>256)continue;
  if(!isMountedNativeRaster(n,registry,placement.requestId,plugin,key,columns,rows))continue;
  const site=JSON.stringify([placement.component,placement.requestId]);if(rejected.has(site))continue;
  const source=sources.get(site)??{nodes:[],keys:new Set(),paints:new WeakMap(),bytes:0};
  const identity=JSON.stringify([plugin,key]);
  source.bytes+=cells.length;
  if(source.keys.has(identity)||source.nodes.length>=32||source.bytes>65536){sources.delete(site);rejected.add(site);continue;}
  source.keys.add(identity);
  const node={type:'Raster',props:{key,columns,rows,cells},raster:{plugin}};
  const paint=nativeMountedRasterPaint(fiber,columns,rows);
  if(paint!==undefined)source.paints.set(node,paint);
  source.nodes.push(node);
  sources.set(site,source);
 }
 for(const [site,source] of sources){
  const tree={type:'Box',props:{flexDirection:'column'},children:source.nodes};
  sources.set(site,{tree,paints:source.paints,fingerprint:createHash('sha256').update(JSON.stringify(tree)).digest('hex')});
 }
 return sources;
}
function nativeToolRasterSource(n,scope){return nativeToolRasterSources(n).get(JSON.stringify([scope.component,scope.instance_id]));}
function refreshToolRasterPlacements(n){
 if(!toolUseFrames.size&&!toolResultFrames.size)return;
 if(!n.nativeHost.Le().mountedRasters.size&&![...toolUseFrames.values(),...toolResultFrames.values()].some(frame=>frame.rasterObserved))return;
 const sources=nativeToolRasterSources(n),updates=new Map();
 for(const [component,frames] of [['ToolUse',toolUseFrames],['ToolResult',toolResultFrames]])for(const [key,frame] of frames){
  const [client,id]=JSON.parse(key);
  if(!clients.has(client)||!clientViewCurrent(n,client))continue;
  const revision=sources.get(JSON.stringify([component,id]))?.fingerprint;
  if(revision===frame.rasterObserved)continue;
  frame.rasterObserved=revision;
  const updatesForClient=updates.get(client)??[];
  updatesForClient.push({surface:'desktop',component,instance_id:id});updates.set(client,updatesForClient);
 }
 for(const [client_id,instances] of updates)publish({type:'system',subtype:'ui_invalidate',event:'ui.render',client_snapshot:true,client_id,instances});
}
function isTerminalPlacement(component){return component==='TurnDuration'||component==='InfoNotice';}
function terminalPlacementRasterPaints(n,source,tree){
 const expected=new Map(),pending=[tree],paints=new WeakMap();let count=0;
 while(pending.length){
  if(++count>2048)return new WeakMap();
  const node=pending.pop(),plugin=node?.raster?.plugin,key=node?.props?.key;
  if(node?.type==='Raster'&&typeof plugin==='string'&&typeof key==='string'){
   const identity=JSON.stringify([plugin,key]);if(expected.has(identity))return new WeakMap();
   expected.set(identity,node);
  }
  if(Array.isArray(node?.children))pending.push(...node.children);
 }
 if(!expected.size)return paints;
 const registry=n.nativeHost.Le().mountedRasters,requestId=source.input.requestId;
 if(!registry.size)return paints;
 const fibers=source.fiber.child?[source.fiber.child]:[],seen=new Set(),matched=new Set();
 while(fibers.length){
  const fiber=fibers.pop();if(seen.has(fiber))continue;if(seen.size>=4096)return new WeakMap();seen.add(fiber);
  if(fiber.sibling)fibers.push(fiber.sibling);if(fiber.child)fibers.push(fiber.child);
  if(!isNativeRasterRenderer(fiber))continue;
  const {plugin,elementKey:key,columns,rows,cells}=fiber.memoizedProps??{};
  const node=expected.get(JSON.stringify([plugin,key])),placement=rasterParentPlacement(fiber);
  if(!node||placement?.component!==source.component||placement.requestId!==requestId||node.props.columns!==columns||node.props.rows!==rows||node.props.cells!==cells
   ||!isMountedNativeRaster(n,registry,requestId,plugin,key,columns,rows))continue;
  if(matched.has(node)){paints.delete(node);continue;}
  matched.add(node);
  const paint=nativeMountedRasterPaint(fiber,columns,rows);
  if(paint!==undefined)paints.set(node,paint);
 }
 return paints;
}

function terminalDefaultDrawing(source,props){
 const spec=terminalDefaultSignatures[source.component],pending=source.fiber.child?[source.fiber.child]:[],seen=new Set();
 while(pending.length){
  const fiber=pending.pop();if(!fiber||seen.has(fiber))continue;if(seen.size>=4096)throw Error('Native default drawing traversal exceeded bound');seen.add(fiber);
  if(typeof fiber.type==='function'&&fiber.type.name===spec.name){
   let hash=composerFunctionHashes.get(fiber.type);if(!hash){hash=createHash('sha256').update(Function.prototype.toString.call(fiber.type)).digest('hex');composerFunctionHashes.set(fiber.type,hash);}
   if(hash===spec.hash){
    const current=fiber.memoizedProps;
    if(source.component==='TurnDuration'&&(current?.verb!==props.word||current?.message?.durationMs!==props.durationMs))continue;
    if(source.component==='InfoNotice'&&(current?.command!==(props.command??undefined)||current?.children!==(props.text===source.props.text?source.fiber.memoizedProps?.children:props.text)))continue;
    const cache=fiber.updateQueue?.memoCache?.data?.[0];if(!cache||!(spec.slot in cache))throw Error('Original terminal drawing cache changed');return cache[spec.slot];}
  }
  if(fiber.sibling)pending.push(fiber.sibling);if(fiber.child)pending.push(fiber.child);
 }
}
function terminalAnchorIds(n,source){
 if(source.component!=='TurnDuration')return [];
 const rows=(originalContext??n.runtime.ey()).messages?.()??[],index=rows.findIndex(row=>row.uuid===source.id&&row.type==='system'&&row.subtype==='turn_duration');
 if(index<0)return [];
 const ids=[];for(let i=index-1;i>=0&&ids.length<256;i--){const row=rows[i];if(row.type==='system'&&row.subtype==='turn_duration')break;if((row.type==='assistant'||row.type==='user')&&typeof row.uuid==='string'&&row.uuid.length<=256)ids.push(row.uuid);}
 return ids;
}
function terminalClientLeases(source,tree){
 const expected=new Map(),collect=[tree];let nodes=0;
 while(collect.length){if(++nodes>2048)throw Error('Native Client drawing exceeds limit');const node=collect.pop();
  if(node?.type==='Client'){
   const plugin=node.client?.plugin,key=node.props?.key,module=node.props?.module;
   if(typeof plugin!=='string'||typeof key!=='string'||typeof module!=='string')throw Error('Original terminal Client identity changed');
   const identity=JSON.stringify([plugin,key]);if(expected.has(identity))throw Error('Duplicate terminal Client key');expected.set(identity,node);
  }
  if(Array.isArray(node?.children))collect.push(...node.children);
 }
 if(!expected.size)return new Map();
 const leases=new Map(),pending=source.fiber.child?[source.fiber.child]:[],seen=new Set();
 while(pending.length){
  const fiber=pending.pop();if(!fiber||seen.has(fiber))continue;if(seen.size>=4096)throw Error('Native terminal Client traversal exceeds bound');seen.add(fiber);
  if(typeof fiber.type==='function'&&fiber.type.name==='bo'){
   let hash=composerFunctionHashes.get(fiber.type);if(!hash){hash=createHash('sha256').update(Function.prototype.toString.call(fiber.type)).digest('hex');composerFunctionHashes.set(fiber.type,hash);}
   if(hash==='f612e6600d8ec2d378c7bd5894c3cc2ebe49626b792959c3fe69e78745b527fc'){
    const host=fiber.memoizedProps?.host,instance=fiber.memoizedProps?.instance,identity=JSON.stringify([host?.plugin,host?.elementKey]),node=expected.get(identity);
    if(node&&host.module===node.props.module&&JSON.stringify(host.props)===JSON.stringify(node.props.props)&&instance?.id===[host.plugin,'terminal',source.input.requestId,host.elementKey].join(' ')&&instance.plugin===host.plugin&&instance.module===host.module){
     if(leases.has(identity))throw Error('Original terminal Client lease is ambiguous');
     for(const method of ['getSnapshot','subscribe','acceptsKeys','acceptsPointer','key','pointer'])if(typeof instance[method]!=='function')throw Error('Original terminal Client lease contract changed');
     leases.set(identity,instance);
    }
   }
  }
  if(fiber.sibling)pending.push(fiber.sibling);if(fiber.child)pending.push(fiber.child);
 }
 return leases.size===expected.size?leases:undefined;
}
function borrowTerminalClient(n,request){
 if(!isTerminalPlacement(request.component))return;
 const facts=currentTerminalPlacementAction(n,{client_id:request.client,component:request.component,instance_id:request.requestId});
 const instance=facts.clients.get(JSON.stringify([request.plugin,request.key]));
 if(!instance||instance.module!==request.module)throw Error('Original terminal Client is no longer mounted');
 // The terminal owns this sandbox, its clocks and its measured size. Borrow input/subscription only.
 // Input continuity follows this exact sandbox, not the enclosing placement viewport fingerprint.
 return{id:instance.id,isCurrent:()=>{const current=terminalPlacementFacts(n,request.component,request.requestId);return current?.clients.get(JSON.stringify([request.plugin,request.key]))===instance&&instance.module===request.module;},surface:'terminal',callbackRequestId:n.clientRuntime.R3r(facts.input.requestId,request.key),subscribe:fn=>instance.subscribe(fn),getSnapshot:()=>instance.getSnapshot(),acceptsPointer:()=>instance.acceptsPointer(),acceptsKeys:()=>instance.acceptsKeys(),key:event=>instance.key(event),pointer:event=>instance.pointer(event),setProps(){},resize(){},laidOut(){},release(){}};
}
function terminalHostedDrawing(n,source,tree){
 let count=0;
 const visit=node=>{
  if(typeof node==='string'||!node||typeof node!=='object')return node;
  if(++count>2048)throw Error('Native hosted drawing exceeds limit');
  let press=node.press;
  if(press){
   const matches=n.engine.r5.hostedButtonsOf(press.plugin,node.props?.key).filter(item=>item.button.handle===press.handle&&item.button.tag===node.type&&item.button.surface==='terminal'&&item.button.component===source.component&&item.button.requestId===source.input.requestId);
   if(matches.length!==1)throw Error('Original terminal action is not uniquely hosted');
   press={...press,handle:matches[0].hosted};
  }
  return{...node,...(press?{press}:{}),...(Array.isArray(node.children)?{children:node.children.map(visit)}:{})};
 };
 return visit(tree);
}
function nativeTerminalPlacements(n){
 const result=new Map(),sources=nativeComposerInputs(n,terminalPlacementSignatures,65536,128);
 for(const source of sources.values()){
  const onScreen=n.engine.vfe.askedOnScreen(source.input),input=onScreen===undefined?source.input:{...source.input,props:{...source.input.props,onScreen}};
  const hooked=n.engine.aK.hasRenderHooksFor(input),settled=hooked?n.engine.vfe.settled(input):undefined;if(hooked&&settled===undefined)continue;
  const tree=settled??{type:'engine',ref:0},raw=JSON.stringify(tree);if(raw.length>65536)throw Error('Native terminal placement drawing exceeds limit');
  let props=input.props,foundInput=false,hasIneligiblePart=false;const pending=[tree];let nodes=0;
  while(pending.length){if(++nodes>2048)throw Error('Native terminal drawing exceeds node limit');const node=pending.pop();
   if(node?.part?.plugin&&n.engine.FPe(node.part.plugin)===false)hasIneligiblePart=true;
   if(!foundInput&&node?.type==='engine'&&node.ref){const held=n.engine.aK.heldRenderInput(tree,node.ref);if(held?.component===source.component){props=held.props;foundInput=true}}
   if(Array.isArray(node?.children))pending.push(...[...node.children].reverse());
  }
  if(hasIneligiblePart)continue;
  const clientLeases=terminalClientLeases(source,tree);if(!clientLeases)continue;
  const clientIdentities=[...clientLeases].map(([key,instance])=>{if(!composerFactoryIds.has(instance))composerFactoryIds.set(instance,++composerFactorySequence);return[key,composerFactoryIds.get(instance)]});
  let hosted;try{hosted=terminalHostedDrawing(n,source,tree)}catch{continue}
  const drawing=nativeDrawingUsesEngine(tree)?terminalDefaultDrawing(source,props):undefined;
  if(nativeDrawingUsesEngine(tree)&&drawing===undefined)continue;
  let drawingId=0;if(drawing&&typeof drawing==='object'){if(!composerFactoryIds.has(drawing))composerFactoryIds.set(drawing,++composerFactorySequence);drawingId=composerFactoryIds.get(drawing);}
  const id=source.component==='InfoNotice'?'notice-'+createHash('sha256').update(source.id).digest('hex'):source.id,anchorIds=terminalAnchorIds(n,source);
  const fingerprint=createHash('sha256').update(JSON.stringify([source.fingerprint,input.viewport,input.props,raw,hosted,props,drawingId,anchorIds,clientIdentities,nativeImageFingerprint(n,tree,{component:source.component,requestId:input.requestId})])).digest('hex');
  result.set(JSON.stringify([source.component,id]),{...source,id,input,props,tree:hosted,drawing,hooked,anchorIds,clients:clientLeases,fingerprint});
 }
 return result;
}
const terminalTimestampSeen=new Map();
let terminalTimestampRoot,terminalTimestampView,terminalTimestampRows=[];
function nativeTranscriptTimestamps(n){
 const binding=originalContext??n.runtime.ey();
 if(binding?.surface!=='terminal'||binding.toolContext(new AbortController()).getAppState().showMessageTimestamps!==true){
  terminalTimestampRoot=undefined;terminalTimestampView=undefined;terminalTimestampRows=[];return terminalTimestampRows;
 }
 const root=n.themeRoots.ai().get(process.stdout)?.container?.current;
 const view=clientViewKey(n);
 if(root===terminalTimestampRoot&&view===terminalTimestampView)return terminalTimestampRows;
 const pending=root?[root]:[],seen=new Set(),labels=new Map(),ambiguous=new Set();
 while(pending.length){
  const fiber=pending.pop();
  if(seen.has(fiber))continue;
  if(seen.size>=16384){labels.clear();break;}
  seen.add(fiber);
  const props=fiber.memoizedProps,row=fiber.updateQueue?.memoCache?.data?.[0],message=props?.message;
  if(typeof fiber.type==='function'&&fiber.type.name==='ul'&&props?.showMessageTimestamps===true&&message===row?.[0]&&row[1]===true&&row[7]?.props?.children===row[3]&&row[11]?.props?.children===row[7]){
   let hash=composerFunctionHashes.get(fiber.type);
   if(!hash){hash=createHash('sha256').update(Function.prototype.toString.call(fiber.type)).digest('hex');composerFunctionHashes.set(fiber.type,hash);}
   const label=row[3],uuid=message?.uuid,raw=message?.type==='attachment'&&message.attachment?.type==='queued_command'?(message.attachment.timestamp??message.timestamp):message?.timestamp;
   if(hash==='322c1d6c6c77b53deab4e99856a2d8502181ae0ad07f707bcf904aeb34861662'&&typeof uuid==='string'&&uuid.length>0&&uuid.length<=256&&typeof label==='string'&&label.trim()&&label.length<=256&&typeof raw==='string'){
    const time=new Date(raw);
    if(Number.isFinite(time.getTime())){
     const datetime=time.toISOString(),prior=labels.get(uuid);
     if(prior&&(prior.datetime!==datetime||prior.label!==label))ambiguous.add(uuid);
     labels.set(uuid,{uuid,datetime,label});
    }
   }
  }
  if(fiber.sibling)pending.push(fiber.sibling);
  if(fiber.child)pending.push(fiber.child);
 }
 terminalTimestampRoot=root;terminalTimestampView=view;
 terminalTimestampRows=[...labels.values()].filter(row=>!ambiguous.has(row.uuid)).slice(-512);
 return terminalTimestampRows;
}
function terminalPlacementList(n){return [...nativeTerminalPlacements(n).values()].map(source=>({component:source.component,id:source.id,revision:source.fingerprint,anchorIds:source.anchorIds}));}
function terminalPlacementFacts(n,component,id){return nativeTerminalPlacements(n).get(JSON.stringify([component,id]));}
function currentTerminalPlacementAction(n,request){
 if(!isTerminalPlacement(request.component))return;
 const frame=terminalPlacementFrames.get(JSON.stringify([request.client_id,request.component,request.instance_id])),source=frame&&terminalPlacementFacts(n,request.component,request.instance_id);
 if(!source||source.fingerprint!==frame.fingerprint)throw Error('Native terminal placement changed or expired');
 return source;
}
function refreshTerminalPlacements(n){
 if(!clients.size)return;
 let list;try{list=terminalPlacementList(n)}catch{list=[]}
 let timestamps;try{timestamps=JSON.stringify(nativeTranscriptTimestamps(n));}catch{timestamps='[]';}

 for(const client of clients){if(!clientViewCurrent(n,client))continue;
  if(terminalTimestampSeen.get(client)!==timestamps){
   terminalTimestampSeen.set(client,timestamps);
   publish({type:'system',subtype:'ui_invalidate',event:'ui.render',terminal_timestamps:true,client_id:client,instances:[]});
  }
  const next=new Map(list.map(item=>[JSON.stringify([item.component,item.id]),item.revision])),prior=terminalPlacementSeen.get(client),changed=[];
  for(const[key,revision]of next)if(!prior||prior.get(key)!==revision){const[component,id]=JSON.parse(key);n.nativeClients.suspendInstance(client,component,id);changed.push({surface:'desktop',component,instance_id:id});}
  for(const key of prior?.keys()??[])if(!next.has(key)){const[component,id]=JSON.parse(key);n.nativeClients.release(client,component,id);terminalPlacementFrames.delete(JSON.stringify([client,component,id]));changed.push({surface:'desktop',component,instance_id:id});}
  terminalPlacementSeen.set(client,next);if(changed.length)publish({type:'system',subtype:'ui_invalidate',event:'ui.render',terminal_placements:true,client_id:client,instances:changed});
 }
}
async function renderTerminalPlacement(n,value,clientId,instanceRevision,abort){
 const facts=terminalPlacementFacts(n,value.component,value.instance_id);if(!facts||facts.fingerprint!==value.props?.source_revision)throw Error('Native terminal placement changed before rendering');
 let engineOutput;
 if(nativeDrawingUsesEngine(facts.tree)){
  if(facts.drawing===null||facts.drawing===false)engineOutput='';else{
   const theme=nativeThemeProvider(n),tree=n.jsx.e(theme.type,{value:theme.value,children:facts.drawing});
   // This is the already-computed native default, with no live task store or viewport ref attached.
   engineOutput=await n.staticRender.v6e(tree,{columns:Math.max(20,Math.min(240,value.viewport?.columns??80))});
   if(typeof engineOutput!=='string'||engineOutput.length>65536)throw Error('Native terminal output exceeds limit');
  }
 }
 abort.signal.throwIfAborted();if(!clientViewCurrent(n,clientId)||instanceRevision!==undefined&&!instanceLifetimes.active({client_id:clientId,component:value.component,instance_id:value.instance_id},instanceRevision)||terminalPlacementFacts(n,value.component,value.instance_id)?.fingerprint!==facts.fingerprint)throw Error('Native terminal placement expired while rendering');
 terminalPlacementFrames.set(JSON.stringify([clientId,value.component,value.instance_id]),{fingerprint:facts.fingerprint});
 const rendered=n.nativeClients.render(clientId,value.component,value.instance_id,facts.tree,instanceRevision,facts.fingerprint);
 const rasterPaints=terminalPlacementRasterPaints(n,facts,rendered);
 const drawingWithLivePaint=nativeRasterMirrors.draw(n,{client_id:clientId,component:value.component,instance_id:value.instance_id,instance_revision:instanceRevision,source_revision:facts.fingerprint,native_request_id:facts.input.requestId},rendered);
 const documentTree=await nativeDocumentTree(n,drawingWithLivePaint,{signal:abort.signal,columns:value.viewport?.columns,terminalScope:{component:value.component,requestId:facts.input.requestId},rasterPaints});
 abort.signal.throwIfAborted();if(!clientViewCurrent(n,clientId)||instanceRevision!==undefined&&!instanceLifetimes.active({client_id:clientId,component:value.component,instance_id:value.instance_id},instanceRevision)||terminalPlacementFacts(n,value.component,value.instance_id)?.fingerprint!==facts.fingerprint)throw Error('Native terminal placement expired while formatting');
 return{tree:nativeThemeTree(n,documentTree),props:facts.props,rewritten:JSON.stringify(facts.props)!==JSON.stringify(facts.input.props),hooked:facts.hooked,...(engineOutput!==undefined?{engine_output:engineOutput}:{}),drawn_by:[]};
}
`
