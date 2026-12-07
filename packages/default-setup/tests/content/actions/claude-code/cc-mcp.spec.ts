import { expect,it,vi } from 'vitest'
import { mockService } from '@apackdev/testing/harness'
import { services,type Services } from '#generated/services.ts'
import { repository } from '#generated/repository.ts'
import { desktopMcpImportRequest } from '#features/code/common/desktop-mcp-import.ts'
import { action } from '../../../../src/content/actions/claude-code/cc-command.ts'
function fixture() {
 const{id}=repository.threadCommands.create({topic:'MCP',instructions:''})
 const exec=vi.fn(async()=>({stdout:'configured server',stderr:''})),get=vi.fn(),conversation=vi.fn()
 mockService<Services,'cli'>('cli',{claudeCode:{getNativeTerminal:get,getConversation:conversation,exec} as never})
 mockService<Services,'chat'>('chat',{sendBlockMessage:vi.fn()})
 return {id,exec,get,conversation,run:(text='')=>action({command:'cc-mcp',threadId:id,text},services)}
}
it('reads actual native status/tools without running the configuration CLI',async()=>{
 const f=fixture(),getMcpStatus=vi.fn(async()=>({mcpServers:[{name:'research',status:'connected',serverInfo:{name:'fixture',version:'1'},tools:[{name:'echo'}]}]}))
 f.get.mockReturnValue({state:{sessionId:'native'},getMcpStatus})
 const result=await f.run();expect(result.text).toContain('Live MCP connections:');expect(result.text).toContain('research: connected');expect(result.text).toContain('echo')
 expect(getMcpStatus).toHaveBeenCalledOnce();expect(f.exec).not.toHaveBeenCalled()
})
it('refuses an old owner response after replacement',async()=>{
 const f=fixture(),native={state:{sessionId:'native'},getMcpStatus:vi.fn(async()=>({mcpServers:[]}))}
 f.get.mockReturnValueOnce(native).mockReturnValueOnce({...native})
 expect((await f.run('status')).text).toContain('conversation changed');expect(f.exec).not.toHaveBeenCalled()
})
it('reads the existing print handle without another process',async()=>{
 const f=fixture(),getMcpStatus=vi.fn(async()=>({mcpServers:[{name:'failed-server',status:'failed'}]})),conversation={owner:{sessionId:'native',handle:{getMcpStatus}}}
 f.conversation.mockReturnValue(conversation)
 expect((await f.run('list')).text).toContain('failed-server: failed');expect(f.exec).not.toHaveBeenCalled()
})
it('distinguishes no live owner from saved configuration without starting one for status',async()=>{
 const f=fixture();expect((await f.run('status')).text).toContain('No live Claude conversation');expect(f.exec).not.toHaveBeenCalled()
 expect((await f.run('list')).text).toContain('Saved MCP configuration:');expect(f.exec).toHaveBeenCalledWith(['mcp','list'], {})
})

it.each(['reconnect','enable','disable'])('routes %s to the live owner without a configuration process',async operation=>{
 const f=fixture(),controlMcpServer=vi.fn(async()=>({mcpServers:[{name:'research',status:operation==='disable'?'disabled':'connected'}]}))
 f.get.mockReturnValue({state:{sessionId:'native'},controlMcpServer})
 expect((await f.run(operation+' research')).text).toContain('research: ')
 expect(controlMcpServer).toHaveBeenCalledWith('research',operation);expect(f.exec).not.toHaveBeenCalled()
})
it('requires a live owner and one exact server name for mutations',async()=>{
 const f=fixture();expect((await f.run('enable research')).text).toContain('No live Claude conversation')
 expect((await f.run('reconnect')).text).toContain('Usage:');expect((await f.run('disable research extra')).text).toContain('Usage:')
 expect(f.exec).not.toHaveBeenCalled()
})


it.each([false, true])('passes one native add-json argument with the thread project and saved Claude profile (quoted: %s)', async quoted => {
 const f = fixture()
 repository.threadCommands.update(f.id, { context: { claudeCode: {
  cwdOverride: '/projects/selected', cwd: '/projects/remembered',
  profile: { configDir: '/profiles/selected', secureStorageConfigDir: '/profiles/selected-credentials' },
 } } })
 const config = '{"type": "stdio", "command": "node", "args": ["/path with spaces/server.js", "--tag=release notes"]}'
 await f.run(`add-json release-review ${quoted ? `'${config}'` : config} --scope project`)
 expect(f.exec).toHaveBeenCalledExactlyOnceWith(['mcp', 'add-json', 'release-review', config, '--scope', 'project'], {
  cwd: '/projects/selected',
  env: { CLAUDE_CONFIG_DIR: '/profiles/selected', CLAUDE_SECURESTORAGE_CONFIG_DIR: '/profiles/selected-credentials' },
 })
})

it('uses the saved session directory for both configuration reads and standalone mutations', async () => {
 const f = fixture()
 repository.threadCommands.update(f.id, { context: { claudeCode: { cwd: '/projects/remembered' } } })
 await f.run('list')
 await f.run('reset-project-choices')
 expect(f.exec.mock.calls).toEqual([
  [['mcp', 'list'], { cwd: '/projects/remembered' }],
  [['mcp', 'reset-project-choices'], { cwd: '/projects/remembered' }],
 ])
})


it('returns terminal guidance for Desktop import without starting a piped CLI process', async () => {
 const f = fixture()
 for (const command of ['add-from-claude-desktop --scope project', 'add-from-claude-desktop -- --help']) {
  const result = await f.run(command)
  expect(result.text).toContain('interactive picker')
  expect(result.text).toContain('intended project and Claude profile')
 }
 expect(f.exec).not.toHaveBeenCalled()
})

it('passes a Desktop import help request through to the native CLI', async () => {
 const f = fixture()
 await f.run('add-from-claude-desktop --help')
 expect(f.exec).toHaveBeenCalledExactlyOnceWith(['mcp', 'add-from-claude-desktop', '--help'], {})
})


it('routes only the standalone import command with its native scope options into the picker', () => {
 expect(desktopMcpImportRequest('add-from-claude-desktop')).toEqual({ scope: 'local' })
 expect(desktopMcpImportRequest('add-from-claude-desktop -s "project"')).toEqual({ scope: 'project' })
 expect(desktopMcpImportRequest('add-from-claude-desktop --scope=user')).toEqual({ scope: 'user' })
 expect(desktopMcpImportRequest('add-from-claude-desktop --help')).toBeUndefined()
 expect(desktopMcpImportRequest('add-from-claude-desktop --scope unsafe')).toHaveProperty('error')
 expect(desktopMcpImportRequest('list')).toBeUndefined()
})
