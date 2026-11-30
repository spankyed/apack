/** Observe the receiver of the original MCP request inside the pinned print process. */
export const claudePrintMcpTranscriptRuntime = String.raw`
const printMcpTranscriptCalls=new Map();
let printMcpBinding,printMcpSession;

function printMcpContext(){
 const binding=printMcpBinding?.();
 if(!binding||binding.surface==='terminal'||typeof binding.toolContext!=='function')return;
 const session=String(printMcpSession());
 const context=binding.toolContext(new AbortController());
 return {binding,session,clients:context.getAppState().mcp.clients};
}

function printMcpTool(binding,serverName,toolName){
 const tools=binding.tools().filter(tool=>tool.mcpInfo?.serverName===serverName&&tool.mcpInfo?.toolName===toolName);
 if(tools.length!==1)return;
 const tool=tools[0],meta=tool.mcpInfo.uiMeta,visibility=meta?.ui?.visibility;
 const uri=meta?.ui?.resourceUri??meta?.resourceUri??meta?.['ui/resourceUri'];
 if(typeof uri!=='string'||!uri.startsWith('ui://')||uri.length>4096||
    (visibility!==undefined&&(!Array.isArray(visibility)||!visibility.includes('app'))))return;
 return {qualified:tool.name,uri};
}

async function observePrintMcpTranscript(){
 const {nXr}=await import('/$bunfs/root/chunk-9t8x3kc1.js');
 const {ey}=await import('/$bunfs/root/chunk-hqtnbrjd.js');
 const {q}=await import('/$bunfs/root/chunk-hdxpvbx1.js');
 printMcpBinding=ey;
 printMcpSession=q;
 const callTool=nXr.prototype.callTool;
 nXr.prototype.callTool=function(params,...args){
  // Native panel calls have no transcript tool-use ID and cannot create an offer.
  const id=params?._meta?.['claudecode/toolUseId'];
  if(typeof id==='string'&&id.length>0&&id.length<=256&&typeof params.name==='string'){
   try{
    const owner=printMcpContext();
    const peers=owner?.clients.filter(row=>row.type==='connected'&&row.client===this&&row.config.type==='stdio');
    if(peers?.length===1){
     const serverName=peers[0].name,toolName=params.name,tool=printMcpTool(owner.binding,serverName,toolName);
     const key=JSON.stringify([owner.session,id]);
     if(tool){
      // A retry or duplicate call invalidates an existing association.
      const observed=printMcpTranscriptCalls.has(key)?null:{peer:this,serverName,toolName,...tool};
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
 const peers=owner.clients.filter(row=>row.type==='connected'&&row.name===observed.serverName);
 if(peers.length!==1||peers[0].client!==observed.peer)return;
 const tool=printMcpTool(owner.binding,observed.serverName,observed.toolName);
 if(tool?.uri!==observed.uri||tool.qualified!==observed.qualified)return;
 const messages=owner.binding.messages();
 const facts=nativeToolResultFacts(messages,value.toolUseId,value.resultUuid,value.assistantUuid);
 if(!facts||facts.props.isErrored||facts.props.tool!==observed.qualified)return;
 return {serverName:observed.serverName,toolName:observed.toolName,resourceUri:observed.uri};
}
`
