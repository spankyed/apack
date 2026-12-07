/** Observe the receiver of the original MCP request inside the pinned print process. */
export const claudePrintMcpTranscriptRuntime = String.raw`
const printMcpTranscriptCalls=new Map();
const printMcpGuestPeer=new AsyncLocalStorage();
let printMcpBinding,printMcpSession,printMcpPolicy,printMcpDisabled;

function printMcpContext(){
 const binding=printMcpBinding?.();
 if(!binding||binding.surface==='terminal'||typeof binding.toolContext!=='function')return;
 const session=String(printMcpSession());
 const context=binding.toolContext(new AbortController());
 const state=context?.getAppState?.()?.mcp;
 if(state)return {binding,session,context,state};
}

function printMcpTool(nativeTools,serverName,toolName){
 const tools=nativeTools.filter(tool=>tool.mcpInfo?.serverName===serverName&&tool.mcpInfo?.toolName===toolName);
 if(tools.length!==1)return;
 const tool=tools[0],meta=tool.mcpInfo.uiMeta,visibility=meta?.ui?.visibility;
 const uri=meta?.ui?.resourceUri??meta?.resourceUri??meta?.['ui/resourceUri'];
 if(typeof uri!=='string'||!uri.startsWith('ui://')||uri.length>4096||
    (visibility!==undefined&&(!Array.isArray(visibility)||!visibility.includes('app'))))return;
 return {qualified:tool.name,uri};
}

async function observePrintMcpTranscript(){
 const {nXr}=await import('/$bunfs/root/chunk-9t8x3kc1.js');
 const {ey,Mc,Io}=await import('/$bunfs/root/chunk-hqtnbrjd.js');
 const {q}=await import('/$bunfs/root/chunk-hdxpvbx1.js');
 printMcpBinding=ey;
 printMcpPolicy=Mc;
 printMcpDisabled=Io;
 printMcpSession=q;
 const callTool=nXr.prototype.callTool;
 nXr.prototype.callTool=function(params,...args){
  const guest=printMcpGuestPeer.getStore();
  if(guest&&guest().row.client!==this)throw Error('The MCP server connection changed');
  // Native panel calls have no transcript tool-use ID and cannot create an offer.
  const id=params?._meta?.['claudecode/toolUseId'];
  if(typeof id==='string'&&id.length>0&&id.length<=256&&typeof params.name==='string'){
   try{
    const owner=printMcpContext();
    const peers=owner?.state.clients.filter(row=>row.type==='connected'&&row.client===this&&row.config.type==='stdio'&&!printMcpPolicy(row.name,row.config));
    if(peers?.length===1){
     const serverName=peers[0].name,toolName=params.name,tool=printMcpTool(owner.state.tools,serverName,toolName);
     const key=JSON.stringify([owner.session,id]);
     if(tool){
      // A retry or duplicate call invalidates an existing association.
      const observed=printMcpTranscriptCalls.has(key)?null:{peer:this,sessionId:owner.session,serverName,toolName,...tool};
      printMcpTranscriptCalls.set(key,observed);
      while(printMcpTranscriptCalls.size>256)printMcpTranscriptCalls.delete(printMcpTranscriptCalls.keys().next().value);
     }else if(printMcpTranscriptCalls.has(key)){
      printMcpTranscriptCalls.set(key,null);
     }
    }
   }catch{/* Missing native context must never alter the tool request. */}
  }
  return Reflect.apply(callTool,this,[params,...args]);
 };
}

function resolvePrintMcpTranscript(value){
 const owner=printMcpContext();
 if(!owner||value?.sessionId!==owner.session||typeof value.toolUseId!=='string'||
    typeof value.resultUuid!=='string'||typeof value.assistantUuid!=='string')return;
 const observed=printMcpTranscriptCalls.get(JSON.stringify([owner.session,value.toolUseId]));
 if(!observed)return;
 const peers=owner.state.clients.filter(row=>row.type==='connected'&&row.name===observed.serverName);
 if(peers.length!==1||peers[0].client!==observed.peer)return;
 if(printMcpPolicy(peers[0].name,peers[0].config)||printMcpDisabled(peers[0].name)){
  retirePrintMcpResults(owner.session,observed.serverName);
  return;
 }
 const tool=printMcpTool(owner.state.tools,observed.serverName,observed.toolName);
 if(tool?.uri!==observed.uri||tool.qualified!==observed.qualified)return;
 const messages=owner.binding.messages();
 const facts=nativeToolResultFacts(messages,value.toolUseId,value.resultUuid,value.assistantUuid);
 if(!facts||facts.props.isErrored||facts.props.tool!==observed.qualified)return;
 return {owner,row:peers[0],facts,observed};
}

function retirePrintMcpResults(session,serverName){
 for(const [key,record] of printMcpTranscriptCalls){
  if(record?.sessionId===session&&record.serverName===serverName)printMcpTranscriptCalls.set(key,null);
 }
}

function printMcpBlockedServers(){
 const owner=printMcpContext();
 if(!owner)return [];
 const blocked=new Set();
 for(const row of owner.state.clients){
  if(!row.config||printMcpPolicy(row.name,row.config)!=='managed-policy')continue;
  blocked.add(row.name);
  retirePrintMcpResults(owner.session,row.name);
 }
 return [...blocked];
}

async function printMcpTranscriptOperation(value,abort){
 if(value.operation==='policy')return printMcpBlockedServers();
 const {qp}=await import('/$bunfs/root/chunk-bx7jbfqx.js');
 const {Bvn}=await import('/$bunfs/root/chunk-gmjteq1y.js');
 const {DS}=await import('/$bunfs/root/chunk-hqtnbrjd.js');
 const current=()=>{
  abort.signal.throwIfAborted();
  const link=resolvePrintMcpTranscript(value.source);
  if(!link||link.observed.serverName!==value.source.serverName||link.observed.toolName!==value.source.toolName||
     !Bvn({redactsWhatItPersists:qp(link.owner.context.session),isRemoteTransport:false}))
   throw Error('The MCP tool result no longer belongs to this connection');
  return link;
 };
 if(value.operation==='check'){current();return {live:true};}
 if(value.operation==='claim'){
  const {facts,owner,observed}=current(),source=value.source;
  const args=owner.binding.messages().find(row=>row.uuid===source.assistantUuid)?.message?.content?.find(
   block=>block.type==='tool_use'&&block.id===source.toolUseId)?.input;
  if(!args||typeof args!=='object'||Array.isArray(args))throw Error('Invalid original MCP arguments');
  const content=typeof facts.block.content==='string'?[{type:'text',text:facts.block.content}]:facts.block.content;
  const {structuredContent,_meta}=facts.message.mcpMeta??{};
  const result={content,structuredContent,_meta};
  if(JSON.stringify([args,result]).length>262144)throw Error('The original MCP result is too large');
  return {resourceUri:observed.uri,initial:{arguments:args,result}};
 }
 if(value.operation==='read'){
  const {hZn}=await import('/$bunfs/root/chunk-7m5psxad.js');
  const {owner,row}=current();
  if(typeof value.uri!=='string'||!value.uri.startsWith('ui://')||value.uri.length>4096)throw Error('Invalid MCP App resource');
  const result=await DS(owner.context.session,()=>hZn({subtype:'mcp_read_resource',serverName:row.name,uri:value.uri},{
   mcpConnections:()=>({connections:[current().row],tools:owner.state.tools}),
   isKnownMcpServer:name=>name===row.name,redactsPersistedLane:()=>qp(owner.context.session),
  }));
  current();
  if(result.subtype!=='success')throw Error(result.error??'The native MCP App resource read was refused');
  return result.response;
 }
 if(value.operation!=='call'||typeof value.tool!=='string'||!value.args||typeof value.args!=='object'||
    Array.isArray(value.args)||JSON.stringify(value.args).length>262144)throw Error('Invalid MCP App tool call');
 const {mcpClientModule}=await import('/$bunfs/root/chunk-y0a0212f.js');
 const {cD}=await import('/$bunfs/root/chunk-sp5b4hyj.js');
 const {z$}=await import('/$bunfs/root/chunk-052h2mzv.js');
 const {row,owner}=current();
 const tools=owner.state.tools.filter(tool=>tool.name===value.tool&&tool.mcpInfo?.serverName===row.name);
 const toolName=tools[0]?.mcpInfo?.toolName;
 if(tools.length!==1||!printMcpTool(owner.state.tools,row.name,toolName))throw Error('This tool is unavailable to the MCP App');
 const result=await printMcpGuestPeer.run(current,()=>DS(owner.context.session,()=>mcpClientModule().callMCPToolWithUrlElicitationRetry({
  client:row,clientConnection:row,tool:toolName,args:value.args,imageLimits:cD,signal:abort.signal,
  storageV5:owner.context.storageV5,credentials:owner.context.credentials,disallowTasks:true,resultNotForModel:true,
 })));
 current();
 if(result.interrupted||result.urlElicitationDeclined)throw Error('The private MCP App action did not finish');
 return {content:result.content,structuredContent:result.structuredContent,_meta:z$(result._meta)};
}
`
