import { it, expect, vi } from 'vitest'
import vm from 'node:vm'
import { createHash } from 'node:crypto'
import { parse } from 'acorn'
import { claudeNativeLinuxBindings } from '../../../../../../src/features/code/be/services/claude-code/native-platform-bindings.ts'
import { claudeNativeLinuxX64Bindings } from '../../../../../../src/features/code/be/services/claude-code/native-platform-bindings-x64.ts'
import { claudeNativePlatformRuntime, reviewedClaudeNativeBinary, rewriteClaudeNativePlatformSelectors } from '../../../../../../src/features/code/be/services/claude-code/native-platform-runtime.ts'
import { claudeTerminalComposerRuntime } from '../../../../../../src/features/code/be/services/claude-code/terminal-composer-runtime.ts'
import { claudeTerminalCreditDialogRuntime } from '../../../../../../src/features/code/be/services/claude-code/terminal-credit-dialog-runtime.ts'
import { claudeTerminalModelCreditRuntime } from '../../../../../../src/features/code/be/services/claude-code/terminal-model-credit-runtime.ts'
import { claudeTerminalHelpRuntime } from '../../../../../../src/features/code/be/services/claude-code/terminal-help-runtime.ts'
import { claudeTerminalHistoryPlacementRuntime } from '../../../../../../src/features/code/be/services/claude-code/terminal-history-placement-runtime.ts'
import { claudeTerminalIdeRuntime } from '../../../../../../src/features/code/be/services/claude-code/terminal-ide-runtime.ts'
import { claudeTerminalSettingsConsentRuntime } from '../../../../../../src/features/code/be/services/claude-code/terminal-settings-consent-runtime.ts'
import { claudeTerminalSettingsEditorRuntime } from '../../../../../../src/features/code/be/services/claude-code/terminal-settings-editor-runtime.ts'
import { claudeTerminalSettingsGroupRuntime } from '../../../../../../src/features/code/be/services/claude-code/terminal-settings-group-runtime.ts'
import { claudeTerminalSettingsUpdateRuntime } from '../../../../../../src/features/code/be/services/claude-code/terminal-settings-update-runtime.ts'
import { claudeTerminalThemePanelRuntime } from '../../../../../../src/features/code/be/services/claude-code/terminal-theme-panel-runtime.ts'
import { claudeTerminalUiRuntime } from '../../../../../../src/features/code/be/services/claude-code/terminal-ui-runtime.ts'
import { createClaudePrintClientRuntime } from '../../../../../../src/features/code/be/services/claude-code/print-client-runtime.ts'

import { canRecheckLinuxManagedSettings, linuxManagedSettingsRecheckFile } from '../../../../../../src/features/code/common/native-managed-settings-diagnostic.ts'

const mac = '5262ce9de86243fed0d21edc39b271555d56780d0112e2b194439fe1c6662d37'
function fixture(platform = 'linux', binary = claudeNativeLinuxBindings.binarySha256, arch = 'arm64') {
  const read = vi.fn(() => 'synthetic binary'), digest = vi.fn(() => binary)
  const context = { process: { platform, arch, execPath: '/synthetic/claude', env: { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' } }, readFileSync: read, createHash: () => ({ update() { return this }, digest }) }
  const api = vm.runInNewContext(claudeNativePlatformRuntime + ';({requireClaudeNativePlatform,hasClaudeNativePlatform,nativeFunctionName,nativeFunctionHash,importClaudeNativeModule})', context)
  return { api, read, digest, context }
}

it('requires exact platform and binary before importing anything, regardless of hosted flags', async () => {
  const arm = claudeNativeLinuxBindings.binarySha256
  const x64 = claudeNativeLinuxX64Bindings.binarySha256
  for (const [platform, binary, arch] of [
    ['linux', mac, 'arm64'], ['darwin', arm, 'arm64'], ['linux', 'changed', 'x64'],
    ['linux', arm, 'x64'], ['linux', x64, 'arm64'], ['linux', x64, 'mips64'], ['darwin', mac, 'x64'],
  ]) {
    const f = fixture(platform, binary, arch), load = vi.fn()
    expect(f.api.hasClaudeNativePlatform()).toBe(false)
    await expect(f.api.importClaudeNativeModule('chunk-c7wcn77x.js', load)).rejects.toThrow('exact reviewed')
    expect(load).not.toHaveBeenCalled()
  }
})

it('preserves original Mac namespace/function identity without Linux aliases', async () => {
  const f = fixture('darwin', mac), original = { r5: {}, FPe: vi.fn() }, load = vi.fn(async () => original)
  expect(await f.api.importClaudeNativeModule('chunk-c7wcn77x.js', load)).toBe(original)
  expect(load).toHaveBeenCalledWith('/$bunfs/root/chunk-c7wcn77x.js')
  expect(f.api.nativeFunctionName('nvt')).toBe('nvt')
  const hash = Object.keys(claudeNativeLinuxBindings.functionHashes)[0]
  expect(f.api.nativeFunctionHash(hash)).toBe(hash)
})

it('keeps original Linux objects, functions and live bindings across reviewed aliases', async () => {
  const f = fixture(), spec = claudeNativeLinuxBindings.modules['chunk-c7wcn77x.js']
  let current = { heldPress: vi.fn() }
  const eligible = vi.fn(), original: Record<string, unknown> = { [spec.exports.FPe]: eligible }
  Object.defineProperty(original, spec.exports.r5, { get: () => current, enumerable: true })
  const load = vi.fn(async () => original)
  const module = await f.api.importClaudeNativeModule('chunk-c7wcn77x.js', load)
  expect(module.r5).toBe(current); expect(module.FPe).toBe(eligible)
  current = { heldPress: vi.fn() }; expect(module.r5).toBe(current)
  expect(await f.api.importClaudeNativeModule('chunk-c7wcn77x.js', load)).toBe(module)
  expect(load).toHaveBeenCalledTimes(1); expect(load).toHaveBeenCalledWith('/$bunfs/root/' + spec.module)
  expect(Reflect.set(module, 'r5', {})).toBe(false); expect(module.r5).toBe(current)
  expect(f.read).toHaveBeenCalledTimes(1)
})

it('uses the x64 native module identities and the same reviewed API surface', async () => {
  const x64 = claudeNativeLinuxX64Bindings, arm = claudeNativeLinuxBindings
  expect(reviewedClaudeNativeBinary('linux', 'x64')).toBe(x64.binarySha256)
  expect(reviewedClaudeNativeBinary('linux', 'arm64')).toBe(arm.binarySha256)
  expect(reviewedClaudeNativeBinary('darwin', 'arm64')).toBe(mac)
  expect(reviewedClaudeNativeBinary('linux', 'mips64')).toBeUndefined()
  expect(reviewedClaudeNativeBinary('darwin', 'x64')).toBeUndefined()

  const f = fixture('linux', x64.binarySha256, 'x64')
  const moduleName = 'chunk-c7wcn77x.js', spec = x64.modules[moduleName]
  const callback = vi.fn(), load = vi.fn(async () => ({ [spec.exports.FPe]: callback }))
  expect(spec.module).not.toBe(arm.modules[moduleName].module)
  expect((await f.api.importClaudeNativeModule(moduleName, load)).FPe).toBe(callback)
  expect(load).toHaveBeenCalledExactlyOnceWith('/$bunfs/root/' + spec.module)

  expect(Object.keys(x64.modules)).toEqual(Object.keys(arm.modules))
  for (const [name, module] of Object.entries(x64.modules)) {
    expect(Object.keys(module.exports), name).toEqual(Object.keys(arm.modules[name].exports))
  }
  expect(Object.keys(x64.functionNames)).toEqual(Object.keys(arm.functionNames))
  expect(Object.keys(x64.functionHashes)).toEqual(Object.keys(arm.functionHashes))
  expect(f.api.nativeFunctionName('nvt')).toBe(x64.functionNames.nvt)
  const hash = Object.keys(arm.functionHashes)[0]
  expect(f.api.nativeFunctionHash(hash)).toBe(x64.functionHashes[hash])
})

it('uses the reviewed x64 Model panel, picker and effort producers', () => {
  const x64 = fixture('linux', claudeNativeLinuxX64Bindings.binarySha256, 'x64')
  for (const [selector, expected] of [
    ['d8afa7af196a50bd1800fbb9e233259b1fd00ea8b7669894e7ed387fa2e828f6', '9d1af49440bb244860eface818b44bf35d12f4294bc25234a994366164172bbf'],
    ['e59ca3065f14c5d3403916fbafb4f95722e8c415dcb366ec927a0a0bca676a48', 'ecc9bda7871fab4072d92eca1b68ee0a2d2306ba8ca15f102c03cc6f48291667'],
    ['cc13401c36b04a99e33d816a7f89fa08eaad44657a2933747d41c1b839be8451', '98a6efcf29ad1ec691d3d2991c91da59254d76f92ef75e547924481540f1bacb'],
    ['4b7c3cb9a810ed389a53e1ec6b12034927df01c937b11d429b2bc7cec5aa7212', '9bf05afe26e34418816c91242ab4158f49a3cabe1a44949a1d9ee5a9f109d604'],
  ]) {
    expect(rewriteClaudeNativePlatformSelectors(`'${selector}'`)).toBe(`nativeFunctionHash('${selector}')`)
    expect(x64.api.nativeFunctionHash(selector)).toBe(expected)
  }
})

it('uses the reviewed x64 identities for the native usage-credit controls', () => {
  const x64 = fixture('linux', claudeNativeLinuxX64Bindings.binarySha256, 'x64')
  const selectors = rewriteClaudeNativePlatformSelectors(
    claudeTerminalCreditDialogRuntime + claudeTerminalModelCreditRuntime,
  )
  for (const [canonical, expected] of [
    ['78992b85babbb53889dc3395168432c43d1f0d96d895324d1691d195539b0dea', '08e9882ef083754e8daa1c974038d2911150cfd3fcbe0d15061b140274968671'],
    ['38872e5c268f687bc64c2da1f0e0f824f2fa436e647a73b8372a2309d3a15f71', '9e2d488641ea5dd614a23128345e6fe18a0fbc99bf69adab4e41d15175b5240d'],
    ['b7f8398a93910afa8c1785144b2d38bd8d8ec79ecf74aa52a0f49fe56b59f4bc', '2715c4439463b09c04e1c090a1554a45e4e1a40dbd40b7c2d286445a87096d55'],
    ['e3cb196ad0ace6a79116497cd6f49e99ea192d056357fe9ed4428730a674f522', 'd1e745ee7d6fc3a30c71816ae95ee78c4ec6029ba219d96f27ea8d9cac440665'],
    ['cf5f724fe224d0467bd7f426154ff251ceab533c54c7e407e30a71f6bb779bc1', 'edc51b4c2456e33a9f518ccd77228f35792e210507a053dbbf4e714c23e3c61f'],
    ['6d067be0d363639f0951fb41868089175456b34791a6c37282696d6a961e67c6', 'f08094173f4eb6cc914e0b4563deb7b76033781b06a35d74a7dd72497601a737'],
    ['2513ec1e892fe0fe54215aa60440bb5f86bd8c058295e30fb79b6dd2c29a8d4c', 'e766e7a6b865f8e295c1f3bff597bb017766959ce1303820a143858ae0e62449'],
    ['9e02bd33c159c47b59029b81984909a7d12c16e959afe1cb334670f0e2d5a626', '0705e54047caad16fa0274d3605b0ba6224aeb2f5e7b93b65abd8d832a93fad1'],
    ['094e84321f129b5db1647eed1f5346b2c1492082d7bcbd58188af460852c215e', '87a23c7f1c65bac8eb79e9797709f23b65c5e45d43f8694a9669ecb89c8fa253'],
    ['ae82fde308cd669761b5334ce702179763209494f873a017356efa2d5c21fc8a', '89b1a2e56c9149d57775d92db5c29aa9d46b276f7c190a91fdbc033de9a4275c'],
    ['044bde4fe1cb962f118a69209e5a8fe6ac1fa72abb7ff88d4c3d2dcb438cb9ce', '6d6fb620f47f4675445e0e345341cb64bf86c2ff532cbcad60c067d59ea37cf1'],
    ['62f5d3a1c09f76c4f713bcaba82f2ecc51a1a7ecc96fdac43ea0845cb18b0ec7', 'b79c890acec2fb3fae6efbdb6d3ac8f92b05a7852a0d320e2bf9fe1adf46ac7f'],
    ['0e3a0b249f0ad8984c48e54f17a8e5837131405e6c6c2a383cfe5c2bf548b080', '88b75de91c05e1d4ccb5579e7ff0db528aa29a3781b085edea5ebe5d63462245'],
    ['0f809d03a106429dd4fb3012e1b70bab5306affb204fab886ead1b8cb8a1c03a', '8856a19d59a79bf66df6578eb7d1f97d212d4af3884a4c9977cab7f4e10a6d52'],
  ]) {
    expect(selectors).toContain(`nativeFunctionHash('${canonical}')`)
    expect(x64.api.nativeFunctionHash(canonical)).toBe(expected)
  }
})

it('uses the reviewed x64 Config editor and consent producers', () => {
  const x64 = fixture('linux', claudeNativeLinuxX64Bindings.binarySha256, 'x64')
  const selectors = rewriteClaudeNativePlatformSelectors(
    claudeTerminalSettingsConsentRuntime + claudeTerminalSettingsEditorRuntime
      + claudeTerminalSettingsGroupRuntime + claudeTerminalSettingsUpdateRuntime,
  )
  for (const [canonical, expected] of [
    ['bb15cb5716678ee56d91a55e001ec3c3c2b1e692a8ae1d4d481f57555f729375', '7224b12865c0818ddbe3dbc51f85d5b11b0dacfbac460e853c305b2344c9cb65'],
    ['ad3e5ce00cca9d8367d4e0c7eec49d59869976545909720c991feec8956ae662', '6718116aeef50fda4a3f781fa2446f9809453b8f7c76843976a560a81fc4a1f3'],
    ['7a75ef860f505658cc6d6bf1c39bd26ab265f7849ec6e6e25a693cd147a89270', '962d8c95e5953742f0c7ae5a8cdf52c3b2364cc7e4be74295335d5bf2bce9748'],
    ['943c7564faa7e9d2e3e92114706c4c2fdf7c8a391f5f385fb39b392e8235c274', '5d211311633483e2f13084a46841509382105fd8d8463f51e618377d678b04fe'],
    ['9846f32a337e1d0f1f360570d69e06e6fec1dcbe165d3ad884b8223acd8f35e3', 'b55c6319c8c0f580de85a7046ee8cf3b43405687136cef9f2261be4a6eff82b8'],
    ['98c08a861f9d6cecbda8fd2efee1bf136038c5e7fbab447e2ecd843cb6d90794', '5d38d06f342bc76d38a7d3215e724ec57e4150444b23b460a6118cd27cc9a48b'],
    ['7fa52a5f24b4241caf7eca5d99985519e0a485aab0f347cc323ba1a92f3ffa0c', '71c3baf70d552ec19aca0c062bbdf5ff70cfdde8ae5065cd1738b24f58260238'],
    ['080eee2fde8fe097c91811244a1dc193b139c7df65f12765827c4117230eace6', '00262593c9097b07c3974ccca1379e57fee4b5ec6311dd56f44499c7a0cccaf5'],
  ]) {
    expect(selectors).toContain(`nativeFunctionHash('${canonical}')`)
    expect(x64.api.nativeFunctionHash(canonical)).toBe(expected)
  }
})

it('admits the original x64 Raster drawing owner in transcript placements', () => {
  const { context } = fixture('linux', claudeNativeLinuxX64Bindings.binarySha256, 'x64')
  const selectors = rewriteClaudeNativePlatformSelectors(claudeTerminalHistoryPlacementRuntime)
  const hashes = vm.runInNewContext(selectors + ';terminalRasterHashes', context)
  expect(hashes.has('6b9a1cb637e9b6778d6539a9f4f808c5121065acd399931915224e2850ce6ea4')).toBe(true)
  expect(hashes.has('9fe4ec364bc48360c58e39ad74ab15845f1b216c88d215710fa6e28b631bfd44')).toBe(false)
})

it('uses the reviewed x64 Help and IDE producers in the authored adapter', () => {
  const x64 = fixture('linux', claudeNativeLinuxX64Bindings.binarySha256, 'x64')
  const rewritten = rewriteClaudeNativePlatformSelectors(claudeTerminalHelpRuntime + claudeTerminalIdeRuntime)
  for (const [selector, expected] of [
    ['0213a1edea00aa0432c363c9a0e878160305d7586b51b8944e2edfc7967bfd7c', 'bbe883eef6a9eedf3b838063e125992a86392c939ab03ed1d2fa5411fe679426'],
    ['0f320d22293cf6a9efcd7b1b853d73882db9f67b3901c4aed6d915c26d9a9936', '170059b0fc5113c0849a1f032c0d26ee564cab54b81c86f709f4db376c1bbc83'],
    ['20cb9825565dde5e85ba7802108b241b58ca2e8c38c7d51ddbbfff04de3e02cf', '5bbf1ff3e432c8f68c9e89f648362c64c1dcc273fd6573464ffceae4bbd746de'],
    ['ca8753bdcfe036129fea578fb07787a09acf9099b7c4891c848ff337e0c40b2f', 'b20ea7ff0ccf84c2f4bb547d510c87ff4eb7455be8ef9827c29df1b357631bbf'],
    ['d5e83fa9b83ff1e82135fc882f0c9c8f28acff933c6491c60100f394b9d6d218', '4a861d9831771a024c3addb10123eac409e7d0c5db47f1f5961d149c94cb8beb'],
    ['b7a8f585e422cf738455c2cc9412803b1bbdd358f1c74816a72b98260a64fb1a', '6d6b6eaf560567aca0e98438f82cf8998a3380888dcdca000ed91765096b7d2a'],
    ['27d5a95406b3213bae0037343d4ac93c17db5140c9466cf138beacd105723b25', '5fd7a999d417f342f07de680e464bfd47709d406013bb864fbb7e7f6d1043d01'],
  ]) {
    expect(rewritten).toContain(`nativeFunctionHash('${selector}')`)
    expect(x64.api.nativeFunctionHash(selector)).toBe(expected)
  }
})

it('selects the original standalone Theme producers for each reviewed binary', () => {
  const selectors = rewriteClaudeNativePlatformSelectors(claudeTerminalThemePanelRuntime)
  const variants = [
    fixture('darwin', mac),
    fixture(),
    fixture('linux', claudeNativeLinuxX64Bindings.binarySha256, 'x64'),
  ]
  const actual = variants.map(({ context }) => vm.runInNewContext(
    selectors + ';[nativeThemePanelHashes.root[0],nativeThemePanelHashes.picker[0],nativeThemePanelHashes.editor[0]]',
    context,
  ))
  expect(actual).toEqual([
    [
      '661b2d361cc5c8225f327b4aa6f302f7b2695af564c0205efe51eb7e284539ba',
      '0333a3f408c68ec72bd8c5d0777f46e5e145c460013adb5a0ff665bbf7162ae7',
      'f9135fea064bf5bd257a0413951940263c2393909867f58a00439ac0cda548ca',
    ],
    [
      '256d4c261a421cdba7c48ea62af9a4df1af50a543a6586931a15ea4232a96606',
      'b9f5ab35590945b214b817f84d10a4cb1469872f52ab96cc93f8a47613b31987',
      '29a33d5abde7e063ff2436553f12b0c3ef2b0a6cdce16e28840519dcc9099a49',
    ],
    [
      '5a8a5db1d4cdce8b5a1a33746eeb5dc5653ef741d17aab46b7369fdb76267d92',
      '512c20a3a0de7f72d2629f544e84fbaf6edc56d74ca6fd643ac51d1dfbf4578c',
      'e4b975dae2f4c5cfb5c811c4f4e5e7a2e9c138c5c4e9fee8d5c465d3321f1526',
    ],
  ])
})

it('rewrites native Settings selectors for the exact reviewed Linux binaries', () => {
  const arm = fixture()
  const x64 = fixture('linux', claudeNativeLinuxX64Bindings.binarySha256, 'x64')
  for (const [selector, armHash, x64Hash] of [
    ['50d817c838179e7eb8d6ce44d64db75544aa713210f62fc5892691a00f498615', '8a56a17e7c83ad4879b026f7d8498fb45fea80c549f97547bcfdb4ef3b9725ee', '1e0d6dc1874981946d39437915c53b14030237d275ff22a8e7e7684dbe1234f0'],
    ['a1aa9ebc9d9b0fd2c2c81e4ebf23ba9357260ebd2ddf924aa4322931122d6df0', 'f9c1d43d75a5b3536ba40462166d47979c88ee4e471ccbe19e493a83984d0707', 'f4fc6e728cee9dfb7fdcc162c6a3092747315850d73ef0aaae7305aeb495ddc4'],
    ['7b371fd2243d1b95fd31ce55c7de6550de8b106f8067fd92cde73dff232a6c6b', '8c89bb757b28a8a05a69fdc7d3beebb9b5bd02e74fc0bf54a238dc7b1921cf29', '579e0ceb4ac8970eb9b3990dbc0601b8247c1c02ad150b12360dfbbead601fc8'],
    ['33a5a00834bcbb04d57467449df7d6714daad5bc891700b415a029d0bca890ef', 'c5b3f64e5af1267c75634025ba8c60e8b06fe422e02a157926deb0dc9af555d6', 'bb8f5d82b39adee3cb5f1b550995258497dc2c24454741191bb4bf168cff3a97'],
  ]) {
    expect(rewriteClaudeNativePlatformSelectors(`'${selector}'`)).toBe(`nativeFunctionHash('${selector}')`)
    expect(arm.api.nativeFunctionHash(selector)).toBe(armHash)
    expect(x64.api.nativeFunctionHash(selector)).toBe(x64Hash)
  }
})

it.each([
  ['darwin', mac, 'arm64', 'chunk-ged0ft2g.js', 'Ht'],
  ['linux', claudeNativeLinuxBindings.binarySha256, 'arm64', 'chunk-p88y3pzf.js', 'Dt'],
  ['linux', claudeNativeLinuxX64Bindings.binarySha256, 'x64', 'chunk-62g3fzpp.js', 'Ht'],
])('loads the reviewed model policy subscription on %s %s %s', async (platform, binary, arch, nativeModule, nativeExport) => {
  const f = fixture(platform, binary, arch)
  const hook = vi.fn()
  const load = vi.fn(async () => ({[nativeExport]: hook}))
  const module = await f.api.importClaudeNativeModule('chunk-ged0ft2g.js', load)
  expect(module.Ht).toBe(hook)
  expect(load).toHaveBeenCalledExactlyOnceWith('/$bunfs/root/' + nativeModule)
})

it('refuses unreviewed modules, fields, absent original exports and unknown producers', async () => {
  const f = fixture(), load = vi.fn(async () => ({}))
  await expect(f.api.importClaudeNativeModule('../unreviewed', load)).rejects.toThrow('Unreviewed native module')
  expect(load).not.toHaveBeenCalled()
  const module = await f.api.importClaudeNativeModule('chunk-c7wcn77x.js', load)
  expect(() => module.unreviewed).toThrow('Unreviewed native export')
  expect(() => module.r5).toThrow('Original native export is absent')
  expect(() => f.api.nativeFunctionName('UnknownProducer')).toThrow('Unreviewed native producer')
  expect(() => f.api.nativeFunctionHash('changed')).toThrow('Unreviewed native producer')
})

it('uses Linux producer names/hashes in the actual composed adapter without changing original slots', () => {
  const source = claudeTerminalUiRuntime, ast: any = parse(source, { ecmaVersion: 'latest', sourceType: 'module' })
  const declarations = (nodes: any[], name: string) => nodes.find(n => n.type === 'VariableDeclaration' && n.declarations.some((d: any) => d.id.name === name))
  const provider = ast.body.find((n: any) => n.type === 'FunctionDeclaration' && n.id.name === 'readNativeActionKeyProvider')
  const names = ['composerSignatures', 'terminalPlacementSignatures', 'terminalDefaultSignatures']
  const snippets = [declarations(provider.body.body, 'expected'), ...names.map(name => declarations(ast.body, name))]
  expect(snippets.every(Boolean)).toBe(true)
  const f = fixture(), values = vm.runInNewContext(snippets.map(n => source.slice(n.start, n.end)).join('\n') + ';({expected,composerSignatures,terminalPlacementSignatures,terminalDefaultSignatures})', f.context)
  expect(Object.keys(values.expected).sort()).toEqual(['Vvt', 'Yt'])
  expect(values.expected.Vvt).toBe('6563259c5d677b1c33363242e541aa98a4d226bf8fb720dcf9f7a64821d06e19')
  expect(values.composerSignatures.HH).toMatchObject({ component: 'SessionMode', slot: 4, hash: '01229725eeaf28c146dc3565fb3cfe35bc5e4f79a221f365237f5822bf6ca68d' })
  expect(values.composerSignatures.ltr).toMatchObject({ component: 'Spinner', slot: 21 })
  expect(values.terminalDefaultSignatures.TurnDuration).toMatchObject({ name: 'Eg', slot: 33 })
  expect(values.terminalPlacementSignatures.Lo).toMatchObject({ component: 'InfoNotice', slot: 8 })
})

it.each([
  ['darwin', mac, 'arm64', '8e4ca278c03aa64a7d666f3951ff4a1e343a5269a5acf07a03e21d7489ad37ff'],
  ['linux', claudeNativeLinuxBindings.binarySha256, 'arm64', 'c8a050b9b1f2b0cdd458b6ebee147fb759d6eb7d9bc2f2dea9b53d2c140b7bcd'],
  ['linux', claudeNativeLinuxX64Bindings.binarySha256, 'x64', '3dcb29bbbcf0c63ee8d906cf5a1de7c3369c21964cc970469926ffc98682fc2e'],
])('admits the original local Permissions owner on %s %s %s', (platform, binary, arch, producer) => {
  const source = claudeTerminalUiRuntime
  const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module' })
  const owners = ast.body.find(node => node.type === 'VariableDeclaration'
    && node.declarations.some(item => item.id.type === 'Identifier' && item.id.name === 'nativePermissionOwners'))
  expect(owners).toBeDefined()
  const f = fixture(platform, binary, arch)
  const permissions = vm.runInNewContext(source.slice(owners!.start, owners!.end) + ';nativePermissionOwners', f.context)
  expect(permissions.local).toContain(producer)
  expect(permissions.remote).not.toContain(producer)
})

it('both composed preloads parse and route native module imports through the platform gate', () => {
  for (const source of [claudeTerminalUiRuntime, createClaudePrintClientRuntime({ socketPath: '/synthetic', token: 'synthetic', epoch: 'synthetic' })]) {
    expect(() => parse(source, { ecmaVersion: 'latest', sourceType: 'module' })).not.toThrow()
    expect(source).not.toContain('nativeFunctionHash(nativeFunctionHash(')
    expect(source).toContain("importClaudeNativeModule('chunk-c7wcn77x.js')")
    expect(source).not.toContain("await import('/$bunfs/root/")
  }
})

it('admits every schema used by the actual computed native request dispatcher', async () => {
  const declaration = claudeTerminalUiRuntime.match(/const schemaNames=(\{[^\n]+\});/)
  expect(declaration).not.toBeNull()
  const schemas = vm.runInNewContext('(' + declaration![1] + ')') as Record<string, string>
  const spec = claudeNativeLinuxBindings.modules['chunk-5c94ftfz.js']
  const original = Object.fromEntries(Object.values(spec.exports).map(name => [name, vi.fn()]))
  const module = await fixture().api.importClaudeNativeModule('chunk-5c94ftfz.js', async () => original)
  expect(Object.keys(schemas)).toHaveLength(14)
  for (const name of Object.values(schemas)) expect(module[name]).toBe(original[spec.exports[name]])
})


it('admits every literal native module import in both actual composed preloads', () => {
  for (const source of [claudeTerminalUiRuntime, createClaudePrintClientRuntime({ socketPath: '/synthetic', token: 'synthetic', epoch: 'synthetic' })]) {
    const modules = [...source.matchAll(/importClaudeNativeModule\(['"]([^'"]+)['"]\)/g)].map(match => match[1])
    expect(modules).not.toHaveLength(0)
    for (const name of modules) expect(claudeNativeLinuxBindings.modules[name], name).toBeDefined()
  }
})
it('preserves the original theme storage reader, path, filename predicate, key factory and gate identities', async () => {
  const f = fixture()
  for (const [name, fields] of [
    ['chunk-5feck2gp.js', ['Ecr', 'ost']],
    ['chunk-r1ydygv8.js', ['Tr', 'Be']],
    ['chunk-gc95262s.js', ['W']],
  ] as const) {
    const spec = claudeNativeLinuxBindings.modules[name]
    const original = Object.fromEntries(fields.map(field => [spec.exports[field], field === 'Be' ? { userConfigDir: vi.fn() } : vi.fn()]))
    const module = await f.api.importClaudeNativeModule(name, async () => original)
    for (const field of fields) expect(module[field]).toBe(original[spec.exports[field]])
  }
})


it('uses the original queue removal for only the selected desktop prompt and refuses a fold in progress', () => {
  const source = claudeTerminalUiRuntime
  const ast: any = parse(source, {ecmaVersion: 'latest', sourceType: 'module'})
  const control = ast.body.find((node: any) => node.type === 'FunctionDeclaration' && node.id.name === 'cancelNativeQueuedPrompt')
  const nativePreview = ast.body.find((node: any) => node.type === 'FunctionDeclaration' && node.id.name === 'nativeMainPromptQueue')
  const nativeText = 'Inspect [Image #4] [Image: pixel.png] [Image #1]'
  const selected = {uuid: 'desktop', preExpansionValue: nativeText}, other = {uuid: 'neighbor', value: nativeText}
  const commands = [selected, other]
  const desktopQueuedPrompts = new Map([[selected.uuid, { text: 'Inspect [Image #4]', imageCount: 2 }]])
  const project = vm.runInNewContext(source.slice(nativePreview.start, nativePreview.end) + ';nativeMainPromptQueue', {
    desktopQueuedPrompts, createHash, isNativeMainHumanPrompt: () => true, nativeQueuedDraft: () => undefined,
  })
  expect(project({}, commands).items).toEqual([
    {id: selected.uuid, text: 'Inspect [Image #4]', imageCount: 2, editable: false, cancellable: true},
    {id: other.uuid, text: nativeText, editable: false, cancellable: false},
  ])
  const queue = {items: [{id: selected.uuid, cancellable: true}, {id: other.uuid, cancellable: false}]}
  const messageQueue = {
    isFoldInFlight: vi.fn(() => false),
    removeByFilter: vi.fn((matches: (command: {uuid: string}) => boolean, _reason: {reason: string}) => commands.filter(matches)),
  }
  const cancel = vm.runInNewContext(source.slice(control.start, control.end) + ';cancelNativeQueuedPrompt', {
    dispatchNativeQueueAction: (_n: unknown, _request: unknown, _abort: unknown, run: (scope: object) => unknown) => run({commands, messageQueue, queue}),
    isNativeMainHumanPrompt: () => true,
    desktopQueuedPrompts,
  })
  expect(cancel({}, {item_id: other.uuid}, {})).toEqual({handled: false})
  messageQueue.isFoldInFlight.mockReturnValueOnce(true)
  expect(cancel({}, {item_id: selected.uuid}, {})).toEqual({handled: false})
  expect(messageQueue.removeByFilter).not.toHaveBeenCalled()
  expect(cancel({}, {item_id: selected.uuid}, {})).toEqual({handled: true, cancelled: selected.uuid})
  expect(messageQueue.removeByFilter).toHaveBeenCalledExactlyOnceWith(expect.any(Function), {reason: 'cancelled_by_sender'})
  expect(messageQueue.removeByFilter.mock.results[0].value).toEqual([selected])
  expect(desktopQueuedPrompts.size).toBe(0)
})


it('runs the original managed ConfigChange gate before notifying and refuses a stale owner or file', async () => {
  const source = claudeTerminalUiRuntime
  const ast: any = parse(source, {ecmaVersion: 'latest', sourceType: 'module'})
  const handler = ast.body.find((node: any) => node.type === 'FunctionDeclaration' && node.id.name === 'runNativeManagedSettingsRecheck')
  const observer = ast.body.find((node: any) => node.type === 'FunctionDeclaration' && node.id.name === 'observeNativeManagedSettings')
  const file = '/etc/claude-code/managed-settings.json'
  const request = {session_id: 'session', view_revision: 2}
  const facts: {view: {kind: 'main' | 'agent'; taskId?: string}; sessionId: string; sequence: number} = {view: {kind: 'main'}, sessionId: 'session', sequence: 2}
  const context = {session: {}, storageV5: {}, credentials: {}}
  const hook = vi.fn(async () => false), producer = vi.fn(() => hook)
  let subscriber: ((source: string) => void) | undefined
  const notifyChange = vi.fn((source: string) => subscriber?.(source))
  const detector = {
    isWatching: () => true,
    notifyChange,
    subscribe: (listener: (source: string) => void) => { subscriber = listener },
  }
  const publish = vi.fn(), stamp = vi.fn((_path: string) => 'original')
  let rows = [{file, errno: 'EACCES'}]
  const modules: Record<string, object> = {
    'chunk-1pjd7qsk.js': {D_: () => rows},
    'chunk-ayzz9bjs.js': {Ta: detector},
    'chunk-ne2pzqpv.js': {dAe: producer},
  }
  const runtime = [source.slice(observer.start, observer.end), source.slice(handler.start, handler.end)].join('\n')
  const { run, observe } = vm.runInNewContext(runtime + ';({run:runNativeManagedSettingsRecheck,observe:observeNativeManagedSettings})', {
    clients: new Set(['desktop']),
    process: {platform: 'linux'},
    importClaudeNativeModule: async (name: string) => modules[name],
    originalContext: {surface: 'terminal', toolContext: () => context},
    nativeViewFacts: () => facts,
    nativeLinuxManagedSettingsRecheckFile: linuxManagedSettingsRecheckFile,
    nativeManagedFileStamp: stamp,
    publish,
  })
  const refreshModelPolicy = vi.fn()
  observe(detector, refreshModelPolicy)
  const native = {gate: {_Jo: async () => {}}}
  hook.mockImplementationOnce(async () => { facts.sequence++; return false })
  await expect(run(native, request, new AbortController())).rejects.toThrow('owner changed')
  expect(notifyChange).not.toHaveBeenCalled()
  facts.sequence = 2
  stamp.mockReturnValueOnce('original').mockReturnValueOnce('changed')
  await expect(run(native, request, new AbortController())).rejects.toThrow('file changed')
  expect(notifyChange).not.toHaveBeenCalled()
  hook.mockResolvedValueOnce(true)
  await expect(run(native, request, new AbortController())).rejects.toThrow('declined')
  expect(notifyChange).not.toHaveBeenCalled()

  await expect(run(native, request, new AbortController())).resolves.toEqual({rechecked: true})
  expect(producer).toHaveBeenLastCalledWith(context.session, context.storageV5, context.credentials)
  expect(hook).toHaveBeenLastCalledWith('policy_settings', file)
  expect(notifyChange).toHaveBeenCalledExactlyOnceWith('policySettings')
  expect(refreshModelPolicy).toHaveBeenCalledOnce()
  expect(publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({managed_settings_diagnostics: true}))

  facts.view = {kind: 'agent', taskId: 'selected'}
  await expect(run(native, request, new AbortController())).rejects.toThrow('owner changed')
  await expect(run(native, {...request, task_id: 'different'}, new AbortController())).rejects.toThrow('owner changed')
  const selected = {...request, task_id: 'selected'}
  hook.mockImplementationOnce(async () => { facts.view = {kind: 'agent', taskId: 'different'}; return false })
  await expect(run(native, selected, new AbortController())).rejects.toThrow('owner changed')
  expect(notifyChange).toHaveBeenCalledTimes(1)
  facts.view = {kind: 'agent', taskId: 'selected'}
  await expect(run(native, selected, new AbortController())).resolves.toEqual({rechecked: true})
  expect(notifyChange).toHaveBeenCalledTimes(2)

  const fragment = '/etc/claude-code/managed-settings.d/20-team.json'
  const hidden = '/etc/claude-code/managed-settings.d/.private.json'
  const project = '/project/.claude/settings.json'
  const inaccessible = Object.assign(Error('Permission denied'), { code: 'EACCES' })
  const row = (path: string) => ({file: path, errno: 'EACCES'})
  rows = [row(hidden), row(project), {file: fragment, errno: 'ENOENT'}]
  expect(canRecheckLinuxManagedSettings(rows)).toBe(false)
  await expect(run(native, selected, new AbortController())).resolves.toEqual({rechecked: true})
  expect(notifyChange).toHaveBeenCalledTimes(2)

  rows = [row(file), row(fragment), row(hidden), row(project)]
  expect(canRecheckLinuxManagedSettings([row(fragment)])).toBe(true)
  stamp.mockImplementation(() => { throw inaccessible })
  await expect(run(native, selected, new AbortController())).rejects.toBe(inaccessible)
  expect(notifyChange).toHaveBeenCalledTimes(2)
  stamp.mockImplementation(path => {
    if (path === file) throw inaccessible
    return 'original'
  })
  hook.mockClear()
  await expect(run(native, selected, new AbortController())).resolves.toEqual({rechecked: true})
  expect(hook).toHaveBeenCalledExactlyOnceWith('policy_settings', fragment)
  expect(notifyChange).toHaveBeenCalledTimes(3)

  hook.mockImplementationOnce(async () => { stamp.mockReturnValue('newly readable'); return false })
  await expect(run(native, selected, new AbortController())).rejects.toThrow('file changed')
  expect(notifyChange).toHaveBeenCalledTimes(3)
})


it('renders the current private task snapshot without lending the original task store to the export', async () => {
  const api = vm.runInNewContext(claudeTerminalComposerRuntime + ';({nativeComposerFacts,formatNativeComposer})', {
    AbortController, createHash, edits: new Map(), process: { stdout: { columns: 80 } },
    nativeThemeProvider: () => ({ type: 'Theme', value: 'dark' }),
    nativeViewFacts: () => ({ view }),
    originalContext: { toolContext: () => ({ getAppState: () => state }) },
  })
  let view: { kind: string; taskId?: string } = { kind: 'main' }
  let state: { expandedView: string; teamContext?: object; tasks?: object } = { expandedView: 'tasks' }
  let leader = false, remote = false, eligible = true
  let tasks = [{ id: '1', subject: 'Review migration notes', status: 'in_progress' }]
  const originalSubscribe = vi.fn()
  const privateTaskContext = { Provider: 'Native task provider' }
  const provider = { type: privateTaskContext, memoizedProps: { value: { getSnapshot: () => tasks, subscribe: originalSubscribe } } }
  const input = {
    component: 'Spinner', fingerprint: 'producer', fiber: { return: provider }, input: { surface: 'terminal' },
    factory: vi.fn(() => 'original spinner'), props: { word: 'Working' },
  }
  const inputs = new Map([['["Spinner","main"]', input], ['["Spinner","worker"]', input]])
  const staticRender = vi.fn(async (_tree: unknown) => 'native output')
  const native = {
    privateTasks: { $nr: privateTaskContext },
    runtime: { fse: () => eligible },
    taskSessionGlobals: { Bn: () => remote },
    taskTeamContext: { o$: () => leader },
    taskAppState: { RP: { Provider: 'Team drawing provider' } },
    questionOptions: { Ze: () => 'main', j: () => 'session' },
    documentDefaults: { $Et: () => ({ expandedView: 'none' }) },
    appProvider: { d_: 'App state provider' },
    jsx: { e: (type: string, props: unknown) => ({ type, props }) },
    staticRender: { v6e: staticRender },
  }

  const expanded = api.nativeComposerFacts(native, 'window', 'Spinner', 'main', inputs)
  await expect(api.formatNativeComposer(native, expanded, expanded.props, {})).resolves.toBe('native output')
  const appTree = staticRender.mock.calls[0]![0] as { props: { initialState: unknown; children: { props: { children: { type: string; props: { value: { getSnapshot(): unknown; subscribe(): () => void } } } } } } }
  expect(appTree.props.initialState).toEqual({ expandedView: 'tasks' })
  const taskTree = appTree.props.children.props.children
  expect(taskTree.type).toBe(privateTaskContext.Provider)
  expect(taskTree.props.value.getSnapshot()).toBe(tasks)
  taskTree.props.value.subscribe()()
  expect(originalSubscribe).not.toHaveBeenCalled()

  state = { expandedView: 'none' }
  const collapsed = api.nativeComposerFacts(native, 'window', 'Spinner', 'main', inputs)
  expect(collapsed.taskList.expanded).toBe(false)
  expect(collapsed.fingerprint).not.toBe(expanded.fingerprint)
  tasks = [{ ...tasks[0]!, status: 'completed' }]
  expect(api.nativeComposerFacts(native, 'window', 'Spinner', 'main', inputs).fingerprint).not.toBe(collapsed.fingerprint)
  state = {
    expandedView: 'tasks',
    teamContext: { leadAgentId: 'lead', teammates: { worker: { name: 'reviewer', color: 'blue', socketPath: '/private/worker' } } },
    tasks: { worker: { type: 'in_process_teammate', status: 'running', identity: { agentName: 'reviewer', agentId: 'worker' },
      abortController: new AbortController(), progress: { recentActivities: [{ isRead: true, activityDescription: 'Reading' }] } } },
  }
  expect(api.nativeComposerFacts(native, 'window', 'Spinner', 'main', inputs).taskList).toBeUndefined()
  leader = true
  const team = api.nativeComposerFacts(native, 'window', 'Spinner', 'main', inputs)
  await api.formatNativeComposer(native, team, team.props, {})
  const teamTree = staticRender.mock.calls[1]![0] as typeof appTree
  expect(teamTree.props.initialState).toEqual({ expandedView: 'tasks' })
  const teamProjection = teamTree.props.children.props.children
  expect(teamProjection.type).toBe('Team drawing provider')
  expect(teamProjection.props.value.getSnapshot()).toEqual({
    expandedView: 'tasks',
    teamContext: { leadAgentId: 'lead', teammates: { worker: { name: 'reviewer', color: 'blue' } } },
    tasks: { worker: { type: 'in_process_teammate', status: 'running', identity: { agentName: 'reviewer', agentId: 'worker' },
      progress: { recentActivities: [{ isRead: true, activityDescription: 'Reading' }] } } },
  })
  remote = true
  expect(api.nativeComposerFacts(native, 'window', 'Spinner', 'main', inputs).taskList).toBeUndefined()
  remote = false
  eligible = false
  expect(api.nativeComposerFacts(native, 'window', 'Spinner', 'main', inputs).taskList).toBeUndefined()
  eligible = true
  state = { expandedView: 'tasks' }
  view = { kind: 'agent', taskId: 'worker' }
  expect(api.nativeComposerFacts(native, 'window', 'Spinner', 'worker', inputs).taskList).toBeUndefined()
})
