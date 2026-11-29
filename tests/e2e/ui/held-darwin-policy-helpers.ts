import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const retiredPolicyMarker = 'RETIRED_PER_USER_POLICY_CAPTION'

export async function installHeldDarwinPolicyFixture(workspace: string, control: string) {
  const prefix = join(workspace, "user's app prefix")
  const replaceAt = "result=subprocess.run(['/bin/sh','-c',sys.argv[-1]]"
  const original = await readFile(prefix, 'utf8')
  if (original.split(replaceAt).length !== 2) throw new Error('Unexpected policy fixture prefix')
  const hold = `
from pathlib import Path
import signal,time
control=Path(${JSON.stringify(control)})
if sys.argv[-1].startswith("/usr/bin/printf 'Managed OS policy ready"):
    try:
        (control/'helper-arm').rename(control/'helper-claimed')
    except FileNotFoundError:
        pass
    else:
        signal.signal(signal.SIGTERM,signal.SIG_IGN)
        deadline=time.monotonic()+25
        payload=json.load(sys.stdin)
        ready=control/'helper-started.tmp'
        ready.write_text(json.dumps({'pid':os.getpid(),'sessionId':payload['session_id'],'atMs':time.time_ns()//1000000}))
        ready.rename(control/'helper-started.json')
        while not (control/'helper-release.json').exists() and time.monotonic()<deadline:
            time.sleep(0.025)
        if not (control/'helper-release.json').exists():
            sys.exit(75)
        try:
            print(${JSON.stringify(retiredPolicyMarker)},flush=True)
        except BrokenPipeError:
            (control/'helper-stdout-closed.json').write_text(json.dumps({'pid':os.getpid(),'atMs':time.time_ns()//1000000}))
            os._exit(76)
        finished=control/'helper-finished.tmp'
        finished.write_text(json.dumps({'pid':os.getpid(),'atMs':time.time_ns()//1000000}))
        finished.rename(control/'helper-finished.json')
        sys.exit(0)
`
  await writeFile(prefix, original.replace(replaceAt, hold + replaceAt))

  const userPreload = join(workspace, 'user-preload.mjs')
  const record = join(control, 'retired-native-status.jsonl')
  const observed = join(control, 'retired-child-output.jsonl')
  const observer = `
{
  const http=(await import('node:http')).default, {appendFileSync}=await import('node:fs');

  const {ChildProcess}=await import('node:child_process');
  const spawn=ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn=function(...args){
    const result=Reflect.apply(spawn,this,args);
    if(!this.spawnargs?.at(-1)?.includes('Managed OS policy ready')||!this.stdout)return result;
    let output='';
    this.stdout.on('data', bytes=>{if(output.length<4096)output+=bytes.toString()});
    this.once('close',(code,signal)=>{
      if(output.includes(${JSON.stringify(retiredPolicyMarker)}))appendFileSync(${JSON.stringify(observed)},
        JSON.stringify({nativePid:process.pid,childPid:this.pid,stdout:output,code,signal,atMs:Date.now()})+'\\n');
    });
    return result;
  };
  const request=http.request;
  http.request=function(...args){
    const result=Reflect.apply(request,this,args);
    if(args[0]?.path!=='/native-status')return result;
    let receipt;
    const end=result.end;
    result.end=function(body,...rest){
      try{
        const value=JSON.parse(body);
        if(value.kind==='main' && value.stdout?.includes(${JSON.stringify(retiredPolicyMarker)})){
          receipt={parentPid:value.parentPid,childPid:value.childPid,sessionId:value.sessionId,
            generation:value.generation,kind:value.kind,code:value.code,signal:value.signal,stdout:value.stdout};
          appendFileSync(${JSON.stringify(record)},JSON.stringify({...receipt,phase:'sent',atMs:Date.now()})+'\\n');
        }
      }catch{}
      return Reflect.apply(end,this,[body,...rest]);
    };
    result.once('response', response=>{
      if(receipt)appendFileSync(${JSON.stringify(record)},JSON.stringify({...receipt,phase:'answered',status:response.statusCode,atMs:Date.now()})+'\\n');
    });
    return result;
  }
}
`
  await writeFile(userPreload, (await readFile(userPreload, 'utf8')) + observer)
}
