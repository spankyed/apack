/** Shared policy fields for full and policy-only snapshots of the original settings. */
export const claudeTerminalHelperPolicyRuntime = String.raw`
function nativeMainStatusCache(n,context,sessionId,command){
 if(command===null||context.session?.id!==sessionId)return null;
 const text=n.runtime.Mco.peek(context.session)?.lastText;
 return typeof text==='string'&&Buffer.byteLength(text)<=32768?text:null;
}
function nativeHelperCommand(value){
 return value?.type==='command'&&typeof value.command==='string'?value.command:null;
}
function nativeHelperPolicySnapshot(effective,policy){
 const helpers=(policy.allowManagedHooksOnly||effective.disableAllHooks&&!policy.disableAllHooks)?policy:effective;
 return {hooksDisabled:effective.disableAllHooks===true,
  policy:{allowManagedHooksOnly:policy.allowManagedHooksOnly===true,disableAllHooks:policy.disableAllHooks===true},
  statusCommand:policy.disableAllHooks?null:nativeHelperCommand(helpers.statusLine),
  subagentCommand:policy.disableAllHooks?null:nativeHelperCommand(helpers.subagentStatusLine)};
}
`
