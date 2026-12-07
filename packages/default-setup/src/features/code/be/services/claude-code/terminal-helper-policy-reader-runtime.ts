import {claudeTerminalHelperPolicyRuntime} from './terminal-helper-policy-runtime.ts'
import { linuxManagedSettingsRecheckFile } from '../../../common/native-managed-settings-diagnostic.ts'
import { withClaudeNativePlatformRuntime } from './native-platform-runtime.ts'
/** Read effective native policy without duplicating its discovery or precedence. */
export const claudeTerminalHelperPolicyReaderRuntime = String.raw`let helperPolicyReader,helperCommandReader,helperPolicyPreparation,helperFilePolicyCurrent;
const nativeLinuxHelperPolicyFile=new RegExp(${JSON.stringify(linuxManagedSettingsRecheckFile.source)});
export function isNativeHelperFilePolicyCurrent(kind,startedWallTime){return helperFilePolicyCurrent?.(kind,startedWallTime)??true;}
export function readNativeHelperPolicy(){return helperPolicyReader?.()}
export function readNativeHelperCommands(){return helperCommandReader?.()}
function isNativeManagedHelperPolicyCurrent(kind,files,policy,readFresh,checkAccess,readMode,statFile,startedWallTime){
 // Check paths the native settings parser has actually read. Permissions or file
 // contents may change while native watchers still expose the previous policy.
 for(const [file,parsed] of files){
  if(!parsed.fileOwner||!nativeLinuxHelperPolicyFile.test(file))continue;
  try{
   checkAccess(file,readMode);
   if(startedWallTime===undefined||statFile(file).ctimeMs<startedWallTime)continue;
  }catch(error){
   if(error?.code!=='EACCES'&&error?.code!=='EPERM'&&error?.code!=='ENOENT')throw error;
  }
  const current=readFresh();
  const slot=kind==='main'?'statusLine':'subagentStatusLine';
  return (current.allowManagedHooksOnly===true)===(policy.allowManagedHooksOnly===true)&&
   (current.disableAllHooks===true)===(policy.disableAllHooks===true)&&
   nativeHelperCommand(current[slot])===nativeHelperCommand(policy[slot]);
 }
 return true;
}
export function prepareNativeHelperPolicy(){
 return helperPolicyPreparation??=(async()=>{
  const settings=await import('/$bunfs/root/chunk-1pjd7qsk.js');
  helperPolicyReader=()=>{const effective=settings.ut(),policy=settings.me('policySettings')??{};return JSON.stringify([policy.allowManagedHooksOnly===true,policy.disableAllHooks===true,effective.disableAllHooks===true])};
  helperCommandReader=()=>{const snapshot=nativeHelperPolicySnapshot(settings.ut(),settings.me('policySettings')??{});return{main:snapshot.statusCommand,subagent:snapshot.subagentCommand,prefix:process.env.CLAUDE_CODE_SHELL_PREFIX}};
  if(process.platform==='linux'){
   const store=await import('/$bunfs/root/chunk-2s2bwwdh.js');
   helperFilePolicyCurrent=(kind,startedWallTime)=>isNativeManagedHelperPolicyCurrent(
    kind,store.yi().parsedFiles,settings.me('policySettings')??{},
    ()=>settings.E1t().get('policySettings')?.settings??{},accessSync,fsConstants.R_OK,statSync,startedWallTime);
  }
 })();
}
`

/** Standalone spare preload retains the same exact-binary admission as the terminal adapter. */
export const claudeTerminalHelperPolicyReaderModule = withClaudeNativePlatformRuntime(String.raw`import {accessSync,constants as fsConstants,readFileSync,statSync} from 'node:fs';
import {createHash} from 'node:crypto';
if(createHash('sha256').update(readFileSync(process.execPath)).digest('hex')!=='5262ce9de86243fed0d21edc39b271555d56780d0112e2b194439fe1c6662d37')throw Error('Native UI transport requires the reviewed Claude Code 2.1.302 binary');
${claudeTerminalHelperPolicyRuntime}
${claudeTerminalHelperPolicyReaderRuntime}`, 'terminal')
