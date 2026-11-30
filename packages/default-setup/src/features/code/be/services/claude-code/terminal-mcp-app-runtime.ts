/** The pinned dispatcher and private tool lane bound to the connected terminal client. */
export const claudeTerminalMcpAppRuntime = String.raw`
const nativeMcpAppClients=new WeakMap();
function nativeMcpAppClientId(client){
 let id=nativeMcpAppClients.get(client);
 if(!id){id=randomUUID();nativeMcpAppClients.set(client,id);}
 return id;
}
const linkedNativeMcpResults=new Map(), observedNativeMcpToolCalls=new WeakSet();
function observeNativeMcpToolCalls(n,context){
 if(!['1','true'].includes(process.env.CLAUDE_CODE_MCP_APPS_HOST))return;
 for(const tool of context.getAppState().mcp.tools){
  const meta=tool.mcpInfo,uri=meta?.uiMeta?.ui?.resourceUri??meta?.uiMeta?.resourceUri??meta?.uiMeta?.['ui/resourceUri'];
  const original=tool.call;
  if(typeof uri!=='string'||!uri.startsWith('ui://')||typeof original!=='function'||
     observedNativeMcpToolCalls.has(original)||Object.getOwnPropertyDescriptor(tool,'call')?.writable!==true)continue;
  const observed=async function(...args){
   const callContext=args[1],id=callContext?.toolUseId;
   const state=typeof callContext?.getAppState==='function'?callContext.getAppState:context.getAppState;
   const lookup=()=>state().mcp.clients.find(row=>row.name===meta.serverName&&row.type==='connected');
   const peer=typeof id==='string'?lookup():undefined;
   const session=String(n.questionOptions.q());
   const result=await Reflect.apply(original,this,args);
   if(peer&&lookup()?.client===peer.client&&session===String(n.questionOptions.q())){
    const key=JSON.stringify([session,id]);
    linkedNativeMcpResults.delete(key);
    linkedNativeMcpResults.set(key,{serverName:meta.serverName,toolName:meta.toolName,qualified:tool.name,uri,peer:peer.client});
    while(linkedNativeMcpResults.size>256)linkedNativeMcpResults.delete(linkedNativeMcpResults.keys().next().value);
   }
   return result;
  };
  observedNativeMcpToolCalls.add(observed);
  tool.call=observed;
 }
}
function linkedNativeMcpApp(n,source,facts=toolResultFacts(n,source.toolUseId,source.resultUuid,source.assistantUuid)){
 const session=String(n.questionOptions.q());
 const observed=linkedNativeMcpResults.get(JSON.stringify([session,source.toolUseId]));
 if(!facts||facts.props.isErrored||!observed||facts.props.tool!==observed.qualified)return;
 const args=facts.messages.find(row=>row.uuid===source.assistantUuid)?.message?.content?.find(
  block=>block.type==='tool_use'&&block.id===source.toolUseId)?.input;
 if(!args||typeof args!=='object'||Array.isArray(args))return;
 const raw=facts.block.content;
 const result={content:typeof raw==='string'?[{type:'text',text:raw}]:raw,
  structuredContent:facts.message.mcpMeta?.structuredContent,_meta:facts.message.mcpMeta?._meta};
 if(JSON.stringify([args,result]).length>262144)return;
 return {observed,initial:{arguments:args,result}};
}
function nativeMcpTranscriptOffer(n,facts,source){
 if(facts.props.isErrored)return;
 const offer=linkedNativeMcpApp(n,source,facts)?.observed;
 if(offer)return {serverName:offer.serverName,toolName:offer.toolName};
}
async function nativeMcpAppControl(n,request,abort){
 const {qp}=await import('/$bunfs/root/chunk-bx7jbfqx.js');
 const {Bvn}=await import('/$bunfs/root/chunk-gmjteq1y.js');
 const binding=originalContext??n.runtime.ey();
 if(binding?.surface!=='terminal'||typeof binding.toolContext!=='function')throw Error('Native MCP Apps are not ready');
 const context=binding.toolContext(abort);
 const state=()=>context.getAppState().mcp;
 const checkMain=()=>{
  abort.signal.throwIfAborted();
  const facts=nativeViewFacts(n,binding,abort);
  if((originalContext??n.runtime.ey())!==binding||facts.view.kind!=='main'||facts.sessionId!==request.session_id||
     facts.sessionId!==JSON.parse(readFileSync(configUrl,'utf8')).sessionId)throw Error('The MCP App conversation changed');
  if(!['1','true'].includes(process.env.CLAUDE_CODE_MCP_APPS_HOST)||
     !Bvn({redactsWhatItPersists:qp(context.session),isRemoteTransport:false}))throw Error('Private MCP Apps are unavailable on this connection');
  return facts.sequence;
 };
 const eligible=row=>row.type==='connected'&&row.config.type!=='sdk'&&
  !n.referenceSearch.Sne({serverName:row.name})&&n.runtime.Mc(row.name,row.config)===null&&!n.runtime.Io(row.name);
 const current=()=>{
  const sequence=checkMain();
  const rows=state().clients.filter(row=>row.name===request.server_name);
  if(rows.length!==1||!eligible(rows[0]))throw Error('The MCP server connection changed or is unavailable');
  const row=rows[0],token=nativeMcpAppClientId(row.client)+':'+sequence;
  if(request.operation!=='claim'&&request.connection_id!==token)throw Error('The MCP server connection changed');
  return {row,token};
 };
 checkMain();
 if(request.operation==='status'){
  return {mcpServers:n.mcp.Q_n({connections:state().clients.filter(eligible),tools:state().tools})};
 }
 const admitted=current();
 if(request.operation==='claim'){
  if(!request.source)return {connectionId:admitted.token};
  const link=linkedNativeMcpApp(n,request.source);
  if(!link||link.observed.peer!==admitted.row.client||link.observed.serverName!==request.server_name||
     link.observed.toolName!==request.source.toolName)throw Error('The MCP tool result no longer belongs to this connection');
  const projected=n.mcp.Q_n({connections:[admitted.row],tools:state().tools}).find(item=>item.name===request.server_name);
  const listed=projected?.tools?.find(tool=>tool.name===link.observed.toolName);
  const uri=listed?._meta?.ui?.resourceUri??listed?._meta?.['ui/resourceUri'];
  if(uri!==link.observed.uri||listed?._meta?.ui?.visibility?.includes('app')===false)
   throw Error('The MCP App resource changed');
  return {connectionId:admitted.token,resourceUri:uri,initial:link.initial};
 }
 if(request.operation==='watch'){
  for(;;){
   // Attached guests share the original live state, including changes made in /mcp.
   await new Promise(resolve=>setTimeout(resolve,250));
   current();
  }
 }
 return n.runtime.DS(context.session,async()=>{
  current();
  if(request.operation==='read'){
   if(typeof request.uri!=='string'||request.uri.length>4096)throw Error('Invalid MCP App resource');
   const result=await n.mcp.hZn({subtype:'mcp_read_resource',serverName:request.server_name,uri:request.uri},{
    mcpConnections:()=>({connections:state().clients,tools:state().tools}),
    isKnownMcpServer:name=>state().clients.some(row=>row.name===name),
    redactsPersistedLane:()=>qp(context.session),
   });
   current();
   if(result.subtype!=='success')throw Error(result.error??'The native MCP App resource read was refused');
   return result.response;
  }
  if(request.operation!=='call'||typeof request.tool!=='string'||typeof request.args!=='object'||!request.args||
     Array.isArray(request.args)||JSON.stringify(request.args).length>262144)throw Error('Invalid MCP App tool call');
  const names=await import('/$bunfs/root/chunk-mjk0wq49.js');
  const imageLimits=await import('/$bunfs/root/chunk-sp5b4hyj.js');
  const metadata=await import('/$bunfs/root/chunk-052h2mzv.js');
  const {row}=current(),name=names.co(request.tool);
  if(!name?.toolName||n.referenceSearch.Sne(name))throw Error('This tool is unavailable to the MCP App');
  const tools=state().tools.filter(tool=>tool.name===request.tool&&tool.mcpInfo?.serverName===row.name);
  const projected=n.mcp.Q_n({connections:[row],tools:state().tools}).find(item=>item.name===row.name);
  const offered=projected?.tools?.find(tool=>tool.name===name.toolName);
  if(tools.length!==1||!offered?._meta||offered._meta.ui?.visibility?.includes('app')===false)
   throw Error('This tool is unavailable to the MCP App');
  const result=await n.referenceTransport.mcpClientModule().callMCPToolWithUrlElicitationRetry({
   client:row,clientConnection:row,tool:tools[0].mcpInfo.toolName,args:request.args,
   imageLimits:imageLimits.cD,signal:abort.signal,storageV5:context.storageV5,credentials:context.credentials,
   disallowTasks:true,resultNotForModel:true,
  });
  current();
  if(result.interrupted||result.urlElicitationDeclined)throw Error('The private MCP App action did not finish');
  return {content:result.content,structuredContent:result.structuredContent,_meta:metadata.z$(result._meta)};
 });
}
`
