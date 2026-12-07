import vm from 'node:vm'
import { claudeManagedSettingsDiagnosticRuntime } from '#features/code/be/services/claude-code/native-managed-settings-runtime.ts'
import { claudeTerminalUiRuntime } from '#features/code/be/services/claude-code/terminal-ui-runtime.ts'

it('publishes the original journal without classic hooks and deduplicates only successful registration',async()=>{
 const gate={sessionId:'native-session',transcriptPath:'/private/native-session.jsonl',view:{kind:'main'},sequence:1,policy:{allowManagedHooksOnly:false,disableAllHooks:false},hooksDisabled:false,activity:{pendingAgents:0,pendingWorkflows:0}}
 const ownerPost=vi.fn(async(_path:string,_body:unknown)=>({})),control=vi.fn(async()=>gate)
 let tick!:()=>Promise<void>
 vm.runInNewContext(claudeTerminalUiRuntime.slice(claudeTerminalUiRuntime.indexOf('let ownerReading=')),{control,ownerPost,native:undefined,nativeMainStatusReconciliation:undefined,AbortController,process:{pid:42},configUrl:'private',readFileSync:()=>JSON.stringify({sessionId:'native-session'}),setInterval:(fn:typeof tick)=>{tick=fn;return{unref(){}}}})
 await tick();expect(ownerPost).toHaveBeenCalledWith('/transcript',{sessionId:'native-session',path:'/private/native-session.jsonl'})
 expect(ownerPost).not.toHaveBeenCalledWith('/poll',expect.anything())
 await tick();expect(ownerPost.mock.calls.filter(([path])=>path==='/transcript')).toHaveLength(1)
 gate.transcriptPath='/private/other/native-session.jsonl'
 await tick()
 expect(ownerPost.mock.calls.filter(([path])=>path==='/transcript')).toHaveLength(2)
 gate.transcriptPath='/private/retry/native-session.jsonl';ownerPost.mockRejectedValueOnce(new Error('Temporary broker refusal'))
 await tick();await tick();await tick()
 expect(ownerPost.mock.calls.filter(([path])=>path==='/transcript')).toHaveLength(4)
})

it('invalidates mounted warnings only for native managed policy changes', () => {
 const clients = new Set<string>()
 const publish = vi.fn()
 const refreshPolicy = vi.fn()
 let onChange!: (source: string) => void
 const detector = { subscribe: (listener: typeof onChange) => { onChange = listener } }
 vm.runInNewContext(`${claudeManagedSettingsDiagnosticRuntime}
observeNativeManagedSettings(detector, refreshPolicy)`, { clients, detector, publish, refreshPolicy })
 onChange('policySettings')
 clients.add('mounted')
 onChange('userSettings')
 expect(refreshPolicy).toHaveBeenCalledTimes(1)
 expect(publish).not.toHaveBeenCalled()
 onChange('policySettings')
 expect(publish).toHaveBeenCalledExactlyOnceWith({
  type: 'system', subtype: 'ui_invalidate', event: 'ui.render', managed_settings_diagnostics: true,
 })
 clients.clear()
 onChange('policySettings')
 expect(publish).toHaveBeenCalledTimes(1)
 expect(refreshPolicy).toHaveBeenCalledTimes(3)
})
