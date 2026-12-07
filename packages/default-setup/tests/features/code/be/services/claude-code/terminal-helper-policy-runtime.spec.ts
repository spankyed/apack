import { claudeTerminalHelperPolicyReaderRuntime } from '#features/code/be/services/claude-code/terminal-helper-policy-reader-runtime.ts'
import { claudeTerminalHelperPolicyRuntime } from '#features/code/be/services/claude-code/terminal-helper-policy-runtime.ts'

// Execute authored adapter code with inert settings; no original Claude modules are loaded.
const snapshot = new Function('effective', 'policy', claudeTerminalHelperPolicyRuntime + '\nreturn nativeHelperPolicySnapshot(effective, policy)')
const command = (value: string) => ({ type: 'command', command: value })

it('includes both configured commands in policy snapshots without adding unrelated argv fields', () => {
  expect(snapshot({ statusLine: { ...command('main'), args: ['ignored'] }, subagentStatusLine: command('agents') }, {})).toEqual({
    hooksDisabled: false, policy: { allowManagedHooksOnly: false, disableAllHooks: false }, statusCommand: 'main', subagentCommand: 'agents',
  })
})

it('selects managed helper commands when managed-only policy excludes user configuration', () => {
  expect(snapshot({ statusLine: command('user'), subagentStatusLine: command('user-agents') }, { allowManagedHooksOnly: true, subagentStatusLine: command('managed-agents') })).toEqual({
    hooksDisabled: false, policy: { allowManagedHooksOnly: true, disableAllHooks: false }, statusCommand: null, subagentCommand: 'managed-agents',
  })
})

it('keeps eligible managed helpers under private suppression and suppresses all helpers under global policy', () => {
  const user = { disableAllHooks: true, subagentStatusLine: command('user') }
  expect(snapshot(user, { subagentStatusLine: command('managed') }).subagentCommand).toBe('managed')
  expect(snapshot(user, { disableAllHooks: true, statusLine: command('main'), subagentStatusLine: command('managed') })).toEqual({
    hooksDisabled: true, policy: { allowManagedHooksOnly: false, disableAllHooks: true }, statusCommand: null, subagentCommand: null,
  })
})

it('reports absent and unsupported helpers as explicit null commands', () => {
  expect(snapshot({ statusLine: { type: 'prompt', command: 'unsupported' }, subagentStatusLine: { type: 'command', command: [] } }, {})).toMatchObject({ statusCommand: null, subagentCommand: null })
})
it('reads the original live-session caption cache without creating native state',()=>{
 const read=new Function('n','context','sessionId','command',claudeTerminalHelperPolicyRuntime+'\nreturn nativeMainStatusCache(n,context,sessionId,command)')
 const session={id:'child'},peek=vi.fn(()=>({lastText:'Original cached caption'})),n={runtime:{Mco:{peek}}}
 expect(read(n,{session},'foreign','helper')).toBeNull();expect(read(n,{session},'child',null)).toBeNull();expect(peek).not.toHaveBeenCalled()
 expect(read(n,{session},'child','helper')).toBe('Original cached caption');expect(peek).toHaveBeenCalledWith(session)
 peek.mockReturnValue({lastText:'🙂'.repeat(8193)});expect(read(n,{session},'child','helper')).toBeNull()
})

it('rechecks lost access through the original tier reader and refuses only affected helper settings', () => {
  const check = new Function(claudeTerminalHelperPolicyRuntime + '\n' +
    claudeTerminalHelperPolicyReaderRuntime.replaceAll('export function ', 'function ') +
    '\nreturn isNativeManagedHelperPolicyCurrent')()
  const file = '/etc/claude-code/managed-settings.d/20-team.json'
  const files = new Map([
    ['/home/user/.claude/settings.json', { fileOwner: { uid: 1000 } }],
    ['/etc/claude-code/managed-settings.d/.hidden.json', { fileOwner: { uid: 0 } }],
    ['/etc/claude-code/managed-settings.json', {}],
    [file, { fileOwner: { uid: 0 } }],
  ])
  const policy = { statusLine: command('managed-main'), subagentStatusLine: command('managed-agent') }
  const fresh = vi.fn<() => Record<string, unknown>>(() => policy)
  const access = vi.fn()
  const mainIsCurrent = () => check('main', files, policy, fresh, access, 4)
  expect(mainIsCurrent()).toBe(true)
  expect(access.mock.calls).toEqual([[file, 4]])
  expect(fresh).not.toHaveBeenCalled()

  access.mockImplementation(() => { throw Object.assign(new Error(), { code: 'EACCES' }) })
  expect(mainIsCurrent()).toBe(true)
  fresh.mockReturnValue({ ...policy, statusLine: command('fallback-main') })
  expect(mainIsCurrent()).toBe(false)
  expect(check('subagent', files, policy, fresh, access, 4)).toBe(true)
  fresh.mockReturnValue({ ...policy, allowManagedHooksOnly: true })
  expect(check('subagent', files, policy, fresh, access, 4)).toBe(false)

  access.mockReset()
  fresh.mockClear()
  fresh.mockReturnValue({ ...policy, statusLine: command('replacement-main') })
  const stat = vi.fn(() => ({ ctimeMs: 11 }))
  expect(check('main', files, policy, fresh, access, 4, stat, 10)).toBe(false)
  expect(check('subagent', files, policy, fresh, access, 4, stat, 10)).toBe(true)
  expect(stat.mock.calls).toEqual([[file], [file]])
  fresh.mockClear()
  expect(check('main', files, policy, fresh, access, 4, stat, 12)).toBe(true)
  expect(fresh).not.toHaveBeenCalled()
})
