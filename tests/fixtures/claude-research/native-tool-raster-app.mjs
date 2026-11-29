import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [checkout, research, binary] = process.argv.slice(2).map(value => resolve(value))
assert(checkout && research && binary, 'Provide the built product worktree, research checkout and private pinned binary')
assert.equal(process.arch, 'arm64')
const linux = process.platform === 'linux'
assert(linux || process.platform === 'darwin')
if (linux) assert((await stat('/.dockerenv')).isFile(), 'Linux Raster acceptance requires the owned Docker runner')
const sha = async file => createHash('sha256').update(await readFile(file)).digest('hex')
const nativeSha = await sha(binary)
assert.equal(nativeSha, linux
  ? '2bd4f4e5ed5cb09955b490098f745321cb5491e7ea8c752ba1e3bb010cdadb10'
  : '5262ce9de86243fed0d21edc39b271555d56780d0112e2b194439fe1c6662d37')
const protocol = name => pathToFileURL(join(research, 'src/protocol', name))
const { startSyntheticModel } = await import(protocol('synthetic-model.mjs'))
const { assertIsolatedCheckout } = await import(pathToFileURL(join(research, 'src/integration/checkout-isolation.mjs')))
await assertIsolatedCheckout(checkout)
const packFiles = ['runtime/index.cjs', 'runtime/fe.js', 'runtime/fe.css']
const packHashes = () => Promise.all(packFiles.map(file => sha(join(checkout, 'packages/default-setup/dist', file))))
const builtPack = await packHashes()
const workspace = await realpath(await mkdtemp(join(tmpdir(), 'apack-native-tool-raster-')))
console.log('Raster replay workspace ' + workspace)
const project = join(workspace, 'project')
const config = join(workspace, '.claude')
const temp = join(workspace, 'tmp')
const plugin = join(workspace, 'plugin')
for (const directory of [project, config, temp, join(plugin, 'hooks'), join(plugin, '.claude-plugin')])
  await mkdir(directory, { recursive: true })
await writeFile(join(config, '.claude.json'), JSON.stringify({
  hasCompletedOnboarding: true,
  projects: { [project]: { hasTrustDialogAccepted: true } },
}))
await writeFile(join(config, 'settings.json'), JSON.stringify({
  theme: 'dark', model: 'opus', apiKeyHelper: '/usr/bin/printf apack-synthetic-test-key', permissions: { allow: ['Read'] },
  statusLine: { type: 'command', command: '/usr/bin/printf "Raster session ready"', refreshInterval: 1 },
}))
await writeFile(join(plugin, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'raster-pair', version: '0.0.1' }))
await writeFile(join(plugin, 'hooks/hooks.json'), JSON.stringify({ modules: ['./register.ts'] }))
const cells = text => {
  assert.equal(text.length, 8)
  const bytes = Buffer.alloc(96)
  for (const [i, char] of [...text].entries()) {
    bytes.writeUInt32LE(char.charCodeAt(0), i * 12)
    bytes.writeUInt32LE(0xff8800, i * 12 + 4)
    bytes.writeUInt32LE(0x1000000, i * 12 + 8)
  }
  return bytes.toString('base64')
}
const paints = { ToolUse: cells('RASTER-A'), ToolResult: cells('RASTER-B'), 'paint-pair': cells('PAINT-OK'), 'paint-gap': cells('AFTERGAP'), 'paint-result': cells('REVIEWED'), InfoNotice: cells('NOTICE-A'), TurnDuration: cells('DURATN-A'), nextNotice: cells('NOTICE-B'), nextDuration: cells('DURATN-B') }
await writeFile(join(plugin, 'hooks/register.ts'), `
export function register(on) {
 const paints = ${JSON.stringify(paints)};
 const target = 'native_broker_approval_1';
 const done = new Set(), receipt = [], placements = new Map();
 let hideRequest = false;
 for (const component of ['InfoNotice','TurnDuration']) {
   on('ui.render', {component}, async ($, event, next) => {
     const original = await next(event);
     if (event.surface!=='terminal'||event.view?.agentId) return original;
     if (component==='InfoNotice'&&!event.props.text?.startsWith('Debug mode enabled')) return original;
     if (placements.has(component)&&placements.get(component)!==event.requestId) return original;
     placements.set(component,event.requestId);
     const { Box,Raster }=$.ui.resolve(event);
     return Box({flexDirection:'column',children:[original,Raster({key:'placed-status',columns:8,rows:1,cells:paints[component]})]});
   });
 }
 for (const component of ['ToolUse','ToolResult']) {
   on('ui.render', {component}, async ($, event, next) => {
     const original = await next(event);
     if (event.surface!=='terminal'||event.requestId!==target||event.props.tool!=='Read'||(component==='ToolUse'&&hideRequest)) return original;
     const { Box,Raster,Client } = $.ui.resolve(event);
     return Box({flexDirection:'column',children:[
       original,Raster({key:'release-status',columns:8,rows:1,cells:paints[component]}),
       ...(component==='ToolResult'?[Client({key:'raster-clock',module:'./clock.ts',width:12,height:1})]:[]),
     ]});
   });
 }
 on('ui.message', async ($, event, next) => {
   if (!event.data?.rasterPairReady||event.requestId!==target) return next(event);
   const phase = (await $.fs.read('raster-command.txt').catch(()=> '')).trim();
   if (done.has(phase)||!['paint-pair','paint-gap','hide-request','paint-result'].includes(phase)) return next(event);
   done.add(phase);
   if (phase==='hide-request') {
     hideRequest = true;
     await $.ui.invalidate('ui.render');
   } else {
     const result = await $.ui.blit({requestId:target,key:'release-status',columns:8,rows:1,cells:paints[phase]});
     receipt.push({phase,requestId:target,result});
     if (phase==='paint-gap') {
       const rows=[];
       for (const [component,requestId] of placements) {
         const result=await $.ui.blit({requestId,key:'placed-status',columns:8,rows:1,cells:paints[component==='InfoNotice'?'nextNotice':'nextDuration']});
         rows.push({component,requestId,result});
       }
       await $.fs.write('native-raster-placement-receipts.json',JSON.stringify(rows));
     }
     await $.fs.write('native-raster-pair-receipts.json',JSON.stringify(receipt));
   }
   return next(event);
 });
}
`)
await writeFile(join(plugin, 'hooks/clock.ts'), `
export default function(_props, api) {
 if(!api.state){api.setState({ready:true});api.every(650,()=>api.post({rasterPairReady:true}));}
 return api.elements.Text({children:['Raster ready']});
}
`)
const reads = [
  { prompt: 'Read the local release checklist.', file: join(project, 'release-checklist.md') },
  { prompt: 'Read the second checklist.', file: join(project, 'second-checklist.md') },
]
for (const input of reads) await writeFile(input.file, 'Owned release checklist\n')
let print, native
try {
  print = await startSyntheticModel(workspace, 'TextOnly', { captureMessages: true, maxRequests: 8 })
  native = await startSyntheticModel(workspace, 'TextOnly', { brokerApprovalReads: reads, captureMessages: true, maxRequests: 8 })
  const launcher = join(workspace, 'claude-launcher.cjs')
  const audit = join(workspace, 'native-children.jsonl')
  const exits = join(workspace, 'native-exits.jsonl')
  const stderr = join(workspace, 'native-print-stderr.log')
  await writeFile(launcher, `#!${process.execPath}
const {spawn}=require('node:child_process'), {appendFileSync}=require('node:fs');
const args=process.argv.slice(2), print=args.includes('--print');
const env={...process.env,HOME:${JSON.stringify(workspace)},CLAUDE_CONFIG_DIR:${JSON.stringify(config)},
  CLAUDE_CODE_TMPDIR:${JSON.stringify(temp)},ANTHROPIC_BASE_URL:print?${JSON.stringify(print.url)}:${JSON.stringify(native.url)},
  DISABLE_AUTOUPDATER:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'};
for(const name of ['ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','CLAUDE_CODE_OAUTH_TOKEN']) delete env[name];
const cli=spawn(${JSON.stringify(binary)},print?args:[...args,'--debug-file',${JSON.stringify(join(workspace,'native-debug.log'))},'--plugin-dir',${JSON.stringify(plugin)}],{env,stdio:print?['inherit','inherit','pipe']:'inherit'});
let stderrBytes=0;
cli.stderr?.on('data',bytes=>{
  process.stderr.write(bytes);
  if(stderrBytes>=65536)return;
  appendFileSync(${JSON.stringify(stderr)},bytes.subarray(0,65536-stderrBytes));
  stderrBytes+=bytes.length;
});
cli.on('spawn',()=>appendFileSync(${JSON.stringify(audit)},JSON.stringify({pid:cli.pid,print})+'\\n'));
for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>cli.kill(signal));
cli.on('close',(code,signal)=>{appendFileSync(${JSON.stringify(exits)},JSON.stringify({pid:cli.pid,code,signal})+'\\n');process.exitCode=code??1});
`, { mode: 0o700 })
  const replay = spawn(process.execPath, [
    join(checkout, 'scripts/with-source.mjs'), process.execPath,
    join(checkout, 'node_modules/@playwright/test/cli.js'), 'test',
    'tests/e2e/ui/claude-native-tool-raster.spec.ts', '--reporter=line', '--workers=1',
    '--output', join(workspace, 'electron-results'),
  ], { cwd: checkout, stdio: 'inherit', env: {
    ...process.env, HOME: workspace, E2E_KEEP_DATA: '1', E2E_DATA_DIR: join(workspace, 'app-data'),
    CLAUDE_RESEARCH_ONBOARDING: join(research, 'src/protocol/pty-onboarding.mjs'),
    CLAUDE_RESEARCH_RASTER_WORKSPACE: workspace, CLAUDE_RESEARCH_RASTER_LAUNCHER: launcher,
  } })
  const deadline = setTimeout(() => replay.kill('SIGTERM'), 150000)
  try {
    const code = await new Promise((resolve, reject) => { replay.on('close', resolve); replay.on('error', reject) })
    assert.equal(code, 0)
  } finally { clearTimeout(deadline) }
  const proof = JSON.parse(await readFile(join(workspace, 'native-tool-raster-app-proof.json'), 'utf8'))
  const journalRoot = join(config, 'projects')
  const files = await readdir(journalRoot, { recursive: true })
  const journalFile = files.find(file => file.endsWith('/'+proof.session+'.jsonl'))
  assert(journalFile, 'Expected the original native session journal')
  const journal = (await readFile(join(journalRoot, journalFile), 'utf8')).trim().split('\n').map(JSON.parse)
  const human = journal.filter(row => row.type==='user' && !row.isMeta && typeof row.message?.content==='string')
  assert.deepEqual(human.map(row => row.message.content), ['Start the release checklist review.', reads[0].prompt, proof.retained])
  const results = journal.flatMap(row => Array.isArray(row.message?.content) ? row.message.content : [])
    .filter(block => block.type==='tool_result' && block.tool_use_id==='native_broker_approval_1')
  assert.equal(results.length, 1)
  assert(!results[0].is_error && JSON.stringify(results[0].content).includes('Owned release checklist'))
  const nativeExits = (await readFile(exits, 'utf8')).trim().split('\n').map(JSON.parse)
  assert(nativeExits.some(exit => exit.pid===proof.pid))
  assert.deepEqual(await packHashes(), builtPack)
  await writeFile(join(workspace, 'native-tool-raster-harness-proof.json'), JSON.stringify({
    nativeSha, packHashes: Object.fromEntries(packFiles.map((file, i) => [file,builtPack[i]])),
    journalSha256: await sha(join(journalRoot,journalFile)), exactHumanTurns: human.length,
    realModelRequests: 0, proof,
  }, null, 2))
} finally {
  await writeFile(join(workspace, 'model-calls.json'), JSON.stringify({ print: print?.calls, native: native?.calls }, null, 2))
  await Promise.all([print?.close(), native?.close()])
}
