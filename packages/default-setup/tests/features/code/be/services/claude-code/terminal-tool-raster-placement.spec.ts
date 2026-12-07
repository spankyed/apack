import vm from 'node:vm'
import { createHash } from 'node:crypto'
import { claudeTerminalHistoryPlacementRuntime } from '#features/code/be/services/claude-code/terminal-history-placement-runtime.ts'

function fixture() {
  function $o() {}
  const plugin = 'preview'
  const requestId = 'read-1'
  const key = 'release'
  const mount = { plugin, requestId, key, columns: 8, rows: 1 }
  const registry = new Map([['preview/read-1/release', { rasters: new Set([mount]) }]])
  const parents = ['ToolUse', 'ToolResult'].map(component => ({ memoizedProps: { value: { component, requestId } } }))
  const raster = (index: number, cells: string, type = $o) => ({
    type, memoizedProps: { plugin, elementKey: key, columns: 8, rows: 1, cells }, return: parents[index], sibling: undefined as unknown,
    memoizedState: { memoizedState: { current: { nodeName: 'ink-raw-ansi', isHidden: false,
      attributes: { rawText: cells, rawWidth: 8, rawHeight: 1 } } } },
  })
  const request = raster(0, 'request cells')
  const result = raster(1, 'result cells')
  request.sibling = result
  const root = { current: request as typeof request | undefined }
  let eligible = true
  const toolUseFrames = new Map([[JSON.stringify(['main', requestId]), { rasterObserved: undefined }]])
  const toolResultFrames = new Map([[JSON.stringify(['main', requestId]), { rasterObserved: undefined }]])
  const publish = vi.fn()
  const runtime = vm.runInNewContext(claudeTerminalHistoryPlacementRuntime + ';({nativeToolRasterSources,refreshToolRasterPlacements})', {
    process,
    createHash,
    composerFunctionHashes: new WeakMap([[$o, '9fe4ec364bc48360c58e39ad74ab15845f1b216c88d215710fa6e28b631bfd44']]),
    toolUseFrames,
    toolResultFrames,
    clients: new Set(['main']),
    clientViewCurrent: () => true,
    publish,
  })
  const native = {
    themeRoots: { ai: () => new Map([[process.stdout, { container: root }]]) },
    nativeHost: { Le: () => ({ mountedRasters: registry }) },
    engine: { FPe: () => eligible, htn: (id: string, key: string, plugin: string) => [plugin, id, key].join('/') },
  }
  return { native, runtime, publish, request, result, raster, root, registry, revoke: () => { eligible = false } }
}

it('finds separate original request and result pixels and invalidates the exact retired row', () => {
  const f = fixture()
  const sources = f.runtime.nativeToolRasterSources(f.native)
  expect([...sources.values()].map(source => source.tree.children[0].props.cells)).toEqual(['request cells', 'result cells'])
  f.runtime.refreshToolRasterPlacements(f.native)
  expect(f.publish).toHaveBeenCalledWith(expect.objectContaining({
    instances: [
      { surface: 'desktop', component: 'ToolUse', instance_id: 'read-1' },
      { surface: 'desktop', component: 'ToolResult', instance_id: 'read-1' },
    ],
  }))
  f.publish.mockClear()
  f.root.current = f.result
  f.runtime.refreshToolRasterPlacements(f.native)
  expect(f.publish).toHaveBeenCalledOnce()
  expect(f.publish).toHaveBeenCalledWith(expect.objectContaining({
    instances: [{ surface: 'desktop', component: 'ToolUse', instance_id: 'read-1' }],
  }))
  f.revoke()
  expect(f.runtime.nativeToolRasterSources(f.native).size).toBe(0)
})

it('reads the current committed paint without rotating placement ownership', () => {
  const f = fixture()
  const site = JSON.stringify(['ToolUse', 'read-1'])
  const initial = f.runtime.nativeToolRasterSources(f.native).get(site)
  f.request.memoizedState.memoizedState.current.attributes.rawText = 'witnessed by the original terminal'
  const updated = f.runtime.nativeToolRasterSources(f.native).get(site)
  expect(updated.fingerprint).toEqual(initial.fingerprint)
  expect(updated.paints.get(updated.tree.children[0])).toBe('witnessed by the original terminal')
  expect(updated.paints.get(initial.tree.children[0])).toBeUndefined()
  f.request.memoizedState.memoizedState.current.isHidden = true
  const hidden = f.runtime.nativeToolRasterSources(f.native).get(site)
  expect(hidden.paints.get(hidden.tree.children[0])).toBeUndefined()
})

it('refuses unrecognized renderer code, duplicate keys within one row, and absent mounts', () => {
  const f = fixture()
  const unknown = function $o() {}
  f.result.sibling = f.raster(1, 'ineligible renderer', unknown)
  expect(f.runtime.nativeToolRasterSources(f.native).size).toBe(2)
  f.result.sibling = f.raster(1, 'duplicate drawing')
  expect([...f.runtime.nativeToolRasterSources(f.native).keys()]).toEqual([JSON.stringify(['ToolUse', 'read-1'])])
  f.registry.clear()
  expect(f.runtime.nativeToolRasterSources(f.native).size).toBe(0)
})
