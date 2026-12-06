import { claudeManagedSettingsDiagnosticRuntime } from './native-managed-settings-runtime.ts'
import { claudeNativeToolResultRuntime } from './native-tool-result-runtime.ts'
import { withClaudeNativePlatformRuntime } from './native-platform-runtime.ts'
import { claudeNativeThemeRuntime } from './native-theme-runtime.ts'
import { claudePrintMcpTranscriptRuntime } from './print-mcp-transcript-runtime.ts'
import { claudeTerminalClientRuntime } from './terminal-client-runtime.ts'
import { claudeTerminalVimRuntime } from './terminal-vim-runtime.ts'
import { CLAUDE_UI_TEXT_MAX_LENGTH } from './ui-text-limits.ts'

/** Runs inside the original print CLI; authored UI modules stay in its original sandbox. */
export function createClaudePrintClientRuntime(config: { socketPath: string; token: string; epoch: string; launcherPid?: number; originalBunOptions?: string; costProof?: string }): string {
  return withClaudeNativePlatformRuntime(`import {createServer} from 'node:http';import {randomUUID,createHash} from 'node:crypto';import {readFileSync} from 'node:fs';import {AsyncLocalStorage} from 'node:async_hooks';
const config=${JSON.stringify(config)};
${claudeTerminalClientRuntime}
const nativeUiTextMaxLength=${CLAUDE_UI_TEXT_MAX_LENGTH};
${claudeTerminalVimRuntime}
${claudeNativeThemeRuntime}
${claudeNativeToolResultRuntime}
${claudePrintMcpTranscriptRuntime}
${claudeManagedSettingsDiagnosticRuntime}
` + String.raw`
if(createHash('sha256').update(readFileSync(process.execPath)).digest('hex')==='5262ce9de86243fed0d21edc39b271555d56780d0112e2b194439fe1c6662d37'){
if(config.originalBunOptions===undefined)delete process.env.BUN_OPTIONS;else process.env.BUN_OPTIONS=config.originalBunOptions;
// The print CLI can outlive an abruptly terminated API while waiting on a model response.
if(config.launcherPid===process.ppid){
 setInterval(()=>{
  if(process.ppid!==config.launcherPid)process.exit(1);
 },1000).unref();
}

// Observe the original price calculation without taking over its saver or rounding the total.
if(config.costProof){
 const session=await import('/$bunfs/root/chunk-hdxpvbx1.js');
 const prototype=Object.getPrototypeOf(session.j().costLedger),record=prototype.recordCost;
 prototype.recordCost=function(...args){
  const result=Reflect.apply(record,this,args);
  try{
   if(session.j().costLedger===this&&!process.stdout.destroyed){
    const sessionId=this.snapshot().ownerSessionId??session.q(),total=this.totalCostUSD();
    process.stdout.write(JSON.stringify({type:'system',subtype:'apack_print_session_cost',session_id:sessionId,total_cost_usd:total,proof:config.costProof})+'\n');
   }
  }catch{/* Observation cannot interrupt native accounting. */}
  return result;
 };
}
if(['1','true'].includes(process.env.CLAUDE_CODE_MCP_APPS_HOST))await observePrintMcpTranscript();
const scopes=new Map(),latest=new Map(),pendingInvalidations=new Map(),latestAt=new Map();let initialization,host,engine,gate,clients,roster,invalidating,themeSettings,themeResolver,themeFiles,themePalette,stopThemeWatch,loadingTheme;
const scopeKey=(client,component,instance)=>JSON.stringify([client,component,instance]);
const vimClients=new Set();
let vimModules,printSession,vimSession;
const attached=id=>roster.Kw.list().some(client=>client.clientId===id);
const nativeVim=createNativeVimBridge((n,id)=>attached(id)&&vimSession===printSession.q());
async function operateVim(value,abort){
 if(!value||typeof value.client_id!=='string'||!attached(value.client_id))throw Error('Print prompt owner is unavailable');
 await gate._Jo('desktop');
 const session=printSession.q();
 if(vimSession!==session){nativeVim.clear();vimClients.clear();vimSession=session;}
 vimModules??=(async()=>{
  const terminalComponents=await import('/$bunfs/root/chunk-tdpa6qc1.js');
  const nativeKeyEvents=await import('/$bunfs/root/chunk-174fh6cj.js');
  const jsx=await import('/$bunfs/root/chunk-4hec5rn1.js');
  const questionVim=await import('/$bunfs/root/chunk-kqt0j411.js');
  return {terminalComponents,nativeKeyEvents,jsx,questionVim};
 })();
 const modules=await vimModules;
 abort.signal.throwIfAborted();
 if(session!==printSession.q()||!attached(value.client_id))throw Error('Print prompt owner changed');
 vimClients.add(value.client_id);
 return nativeVim.operate(modules,value,abort.signal);
}
function invalidate(entry){
 const key=scopeKey(entry.client,entry.component,entry.requestId);pendingInvalidations.set(key,entry);
 if(!invalidating){invalidating=setTimeout(()=>{invalidating=undefined;for(const[key,entry]of pendingInvalidations){if(!scopes.has(key))continue;process.stdout.write(JSON.stringify({type:'system',subtype:'ui_invalidate',event:'ui.render',client_snapshot:true,client_id:entry.client,instances:[{surface:'desktop',component:entry.component,instance_id:entry.requestId}]})+'\n');}pendingInvalidations.clear();},25);invalidating.unref();}
}
function remember(key,sequence){latest.set(key,sequence);latestAt.set(key,Date.now());}
function publishTheme(){
 const next=themeResolver.UKe(themeSettings.Ss('theme','dark').value),changed=JSON.stringify(themePalette)!==JSON.stringify(next),prior=themePalette;themePalette=next;
 if(changed){process.stdout.write(JSON.stringify({type:'system',subtype:'ui_prompt_theme',palette:next})+'\n');if(prior)process.stdout.write(JSON.stringify({type:'system',subtype:'ui_invalidate',event:'ui.render'})+'\n');}
 return next;
}
async function palette(){
 if(!stopThemeWatch){await (loadingTheme??=themeFiles.ETt().finally(()=>{loadingTheme=undefined}));stopThemeWatch??=themeFiles.vcr(()=>{void themeFiles.ETt().then(()=>{if(stopThemeWatch)publishTheme()}).catch(()=>{});});}
 return publishTheme();
}
function initialize(){return initialization??=(async()=>{
 themeSettings=await import('/$bunfs/root/chunk-c7857g1z.js');themeResolver=await import('/$bunfs/root/chunk-4z4q4qvr.js');themeFiles=await import('/$bunfs/root/chunk-5feck2gp.js');
 const source=await import('/$bunfs/root/chunk-hqtnbrjd.js'),session=await import('/$bunfs/root/chunk-hdxpvbx1.js');
 printSession=session;engine=await import('/$bunfs/root/chunk-c7wcn77x.js');gate=await import('/$bunfs/root/chunk-wn0572jb.js');clients=await import('/$bunfs/root/chunk-e980bbar.js');roster=await import('/$bunfs/root/chunk-nkxb8t4d.js');
 const originalRender=engine.I9e.run;
 engine.I9e.run=async function(value){
  const native=nativePrintToolRender(value,source.ey(),session.q(),engine.aK.isInterruptedCall);
  const result=await Reflect.apply(originalRender,this,[native]);
  // New transcript pairs recover input and output inside the native process for hooks.
  // The app's engine slot already has the ordinary tool body; keep raw payloads off this reply.
  if(native!==value&&value.props?.print_tool===true){
   const {input,output,...props}=result.props;
   return {...result,props};
  }
  return result;
 };
 const registry=()=>createDesktopNativeClientRegistry(clients,clients.A3r({run:({plugin,message})=>engine.I9e.clientMessage({plugin,component:message.component,requestId:message.requestId,key:message.element,module:message.module,data:message.data}).then(value=>value??{})}));
 host=createNativeClientHost(registry,invalidate,clients.R3r,{
  current:entry=>{const scope=scopes.get(scopeKey(entry.client,entry.component,entry.requestId));return scope&&scope.revision===entry.instanceRevision&&roster.Kw.list().some(client=>client.clientId===entry.client);},
  eligible:entry=>{const scope=scopes.get(scopeKey(entry.client,entry.component,entry.requestId));return engine.FPe(entry.plugin)&&scope?.hashes[entry.plugin]===engine.I9e.clientModule(entry.plugin)?.hash;},
  dispatch:value=>engine.I9e.clientPress(value),
  run:value=>runNativeClientAction(engine,value)
 });
})();}
function validSite(value){if(!value||typeof value.client_id!=='string'||!/^[A-Za-z0-9._-]{1,64}$/.test(value.client_id)||typeof value.component!=='string'||typeof value.instance_id!=='string'||value.component.length>256||value.instance_id.length>256)throw Error('Invalid print Client scope');}
async function operation(body,live,abort){
 const value=body.value;
 if(body.operation==='mcp-transcript')return printMcpTranscriptOperation(value,abort);
 await initialize();
 if(body.operation==='vim')return operateVim(value,abort);
 if(body.operation==='managed-settings-diagnostics'){if(!value||typeof value.client_id!=='string')throw Error('Invalid print settings diagnostic owner');await gate._Jo('desktop');return readNativeManagedSettingsDiagnostics(()=>live()&&roster.Kw.list().some(client=>client.clientId===value.client_id));}
 if(body.operation==='decorations'){if(!value||typeof value.client_id!=='string'||!roster.Kw.list().some(client=>client.clientId===value.client_id))throw Error('Print prompt owner is unavailable');await gate._Jo('desktop');return nativePaletteDecorations(await palette(),value.decorations);}
 if(body.operation==='prepare-render'){validSite(value);if(value.surface!=='desktop')throw Error('Print render surface is unavailable');return {ready:true};}
 if(body.operation==='project'){
  validSite(value);if(value.surface!=='desktop')throw Error('Print Client surface is unavailable');
  const key=scopeKey(value.client_id,value.component,value.instance_id),sequence=body.sequence;
  if(sequence<=(latest.get(key)??0))throw Error('Print Client render expired');remember(key,sequence);
  await gate._Jo('desktop');
  const hashes=body.frame?.client_modules??{},signature=JSON.stringify(Object.entries(hashes).sort(([a],[b])=>a.localeCompare(b)));
  for(const[plugin,hash]of Object.entries(hashes))if(typeof hash!=='string'||engine.I9e.clientModule(plugin)?.hash!==hash)throw Error('Native Client module changed before projection');
  const prior=scopes.get(key);
  if(prior&&(prior.revision!==value.instance_revision||prior.signature!==signature)){scopes.delete(key);host.release(value.client_id,value.component,value.instance_id);await host.settle(value.client_id,value.component,value.instance_id);}
  const resolvedPalette=await palette();
  if(!live()||latest.get(key)!==sequence||!roster.Kw.list().some(client=>client.clientId===value.client_id))throw Error('Print Client render was replaced');
  scopes.set(key,{revision:value.instance_revision,hashes,signature,requestId:body.id});
  const link=value.component==='ToolResult'&&resolvePrintMcpTranscript({
   sessionId:value.props?.session_id,toolUseId:value.instance_id,resultUuid:value.props?.source_uuid,assistantUuid:value.props?.assistant_uuid,
  });
  return {...body.frame,tree:nativePaletteTree(resolvedPalette,host.render(value.client_id,value.component,value.instance_id,body.frame.tree,value.instance_revision)),
   ...(link?{mcp_app:{serverName:link.observed.serverName,toolName:link.observed.toolName}}:{})};
 }
 if(body.operation==='release'){
  validSite(value);const key=scopeKey(value.client_id,value.component,value.instance_id),scope=scopes.get(key);
  if(!scope||scope.revision!==value.instance_revision)return{released:false};
  remember(key,body.sequence);scopes.delete(key);pendingInvalidations.delete(key);host.release(value.client_id,value.component,value.instance_id);await host.settle(value.client_id,value.component,value.instance_id);return{released:true};
 }
 if(body.operation==='detach'){
  vimClients.delete(value.client_id);nativeVim.release(value.client_id);
  for(const[key]of scopes){if(JSON.parse(key)[0]===value.client_id){remember(key,body.sequence);scopes.delete(key);pendingInvalidations.delete(key);}}
  host.detach(value.client_id);if(!scopes.size){stopThemeWatch?.();stopThemeWatch=undefined;themePalette=undefined;}return{detached:true};
 }
 if(body.operation==='event'){await gate._Jo('desktop');return host.event(value.client_id,value.id,value.sequence,value.event);}
 if(body.operation==='action'){
  await gate._Jo('desktop');const dispatched=await host.dispatchAction(value.client_id,value);if(dispatched!==undefined)return dispatched;
  const action=host.action(value.client_id,value);if(action===false)return{handled:false};if(!action)return;
  const reached=await engine.I9e.press({plugin:value.plugin,handle:action.handle,element:value.key,surface:action.surface,component:action.component,requestId:action.requestId,...(value.href!==undefined?{link:{href:value.href}}:{})});
  return reached?{handled:true,element:reached.element}:{handled:false};
 }
 throw Error('Unknown print Client operation');
}
const server=createServer(async(request,response)=>{
 let id,body;
 const abort=new AbortController();
 response.once('close',()=>{if(!response.writableEnded)abort.abort();});
 response.once('close',()=>{if(response.writableEnded||body?.operation!=='project'||!host)return;const value=body.value;if(!value)return;const key=scopeKey(value.client_id,value.component,value.instance_id);if(scopes.get(key)?.requestId===id){scopes.delete(key);pendingInvalidations.delete(key);host.release(value.client_id,value.component,value.instance_id);}});
 const answer=(status,value)=>{response.writeHead(status,{'content-type':'application/json'});response.end(JSON.stringify({id,pid:process.pid,epoch:config.epoch,...value}));};
 try{
  if(request.method!=='POST'||request.url!=='/clients'||request.headers['x-apack-native-token']!==config.token){answer(403,{error:'Print Client request refused'});return;}
  const chunks=[];let bytes=0;for await(const chunk of request){bytes+=chunk.length;if(bytes>2*1048576)throw Error('Print Client request exceeds limit');chunks.push(chunk);}
  body=JSON.parse(Buffer.concat(chunks));id=body.id;
  if(typeof id!=='string'||(body.operation!=='hello'&&body.ownerPid!==process.pid)||body.epoch!==config.epoch||!Number.isSafeInteger(body.sequence)||body.sequence<1)throw Error('Print Client owner changed');
  answer(200,{result:body.operation==='hello'?{ready:true}:await operation(body,()=>!response.destroyed,abort)});
 }catch(error){answer(400,{error:error instanceof Error?error.message:'Print Client request failed'});}
});
server.on('error',()=>{});server.listen(config.socketPath);server.unref();
const sweep=setInterval(()=>{const now=Date.now();for(const[key,at]of latestAt){if(!scopes.has(key)&&now-at>10000){latestAt.delete(key);latest.delete(key);}}if(roster){const attached=new Set(roster.Kw.list().map(client=>client.clientId));for(const id of vimClients){if(!attached.has(id)){vimClients.delete(id);nativeVim.release(id);}}for(const[key]of scopes){const[client,component,instance]=JSON.parse(key);if(!attached.has(client)){scopes.delete(key);pendingInvalidations.delete(key);host.release(client,component,instance);}}if(!scopes.size){stopThemeWatch?.();stopThemeWatch=undefined;themePalette=undefined;}}},1000);sweep.unref();
process.once('exit',()=>{nativeVim.clear();clearInterval(sweep);stopThemeWatch?.();host?.detach();if(invalidating)clearTimeout(invalidating);server.close();});
}
`, 'print')
}
