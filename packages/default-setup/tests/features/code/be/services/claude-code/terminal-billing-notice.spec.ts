import { claudeTerminalRefusalRuntime } from '#features/code/be/services/claude-code/terminal-refusal-runtime.ts'
import vm from 'node:vm'
import { randomUUID } from 'node:crypto'
import { claudeTerminalUiRuntime } from '#features/code/be/services/claude-code/terminal-ui-runtime.ts'

function fixture() {
  const sessionId = randomUUID(), payload = { title: 'Original notice', paragraphs: ['Original gateway explanation'], helpUrl: 'https://code.claude.com/docs/en/auto-mode-classifier-billing' }
  const item = { id: randomUUID(), kind: 'auto_mode_server_fallback', payload }, open = [item], answer = vi.fn()
  const store = { getState: () => ({ open }), answer, subscribe: () => () => {}, onClosed: () => () => {} }, binding = { surface: 'terminal', toolContext: () => ({ dialogStore: store }) }
  const n = { runtime: { ey: () => binding }, questionOptions: { q: () => sessionId } }
  const helper = claudeTerminalUiRuntime.slice(claudeTerminalUiRuntime.indexOf('function nativeBillingNotice('), claudeTerminalUiRuntime.indexOf('function nativeDialog('))
  const snapshotStart=claudeTerminalUiRuntime.indexOf('async function readNativeNoticeSnapshot(')
  const snapshotEnd=claudeTerminalUiRuntime.indexOf('\n }\n',snapshotStart)+4
  expect(snapshotStart).toBeGreaterThanOrEqual(0);expect(snapshotEnd).toBeGreaterThan(snapshotStart)
  const snapshot=claudeTerminalUiRuntime.slice(snapshotStart,snapshotEnd)
  const handlers = claudeTerminalUiRuntime.slice(claudeTerminalUiRuntime.indexOf(" if(request.subtype==='apack_native_notice')"), claudeTerminalUiRuntime.indexOf(" if(request.subtype==='apack_workflow_dialogs')"))
  const run = vm.runInNewContext(claudeTerminalRefusalRuntime + helper + snapshot + ';(async request=>{' + handlers + '})', { nativeCreditDialog: () => undefined, nativeCreditConsentResult: () => undefined, nativeEffortPreferenceResult: () => undefined, nativeEffortNudge: () => ({}), nativeAutoModeSafety: () => ({}), nativeComputerPermission: () => ({}), nativeManagedSecurity: () => ({}), nativeSandboxNetwork: () => ({}), nativeChromeSetup: () => ({}), nativeBrowserPermission: () => ({}), nativeColdQuota: () => ({}), nativeInlineModelOffer: () => undefined, nativeNewerModelOffer: () => ({}), nativeResumeReturn: () => ({}), nativePeerApproval: () => ({}), nativeAutocompactOffer: () => ({}), nativeGoalProposal: () => ({}), nativeLeftArrowReview: () => ({}), nativeFullscreenOffer: () => undefined, nativeIdeOnboarding: () => undefined, nativeAgentsParkState: () => undefined, nativePluginHint: () => ({}), nativePublishPlugin: () => undefined, nativeLspRecommendation: () => ({}), nativeUltraplanLaunch: () => undefined, nativeUltraplanChoice: () => undefined, nativeRemoteCallout: () => undefined, nativeCostWarning: () => undefined, answerNativeLspRecommendation: () => { throw Error('Wrong notice kind') }, AbortController, n, originalContext: binding, configUrl: 'private', readFileSync: () => JSON.stringify({ sessionId }), randomUUID, dialogRevisions: new Map(), abort: { signal: new AbortController().signal } })
  return { run, open, item, payload, answer, sessionId }
}
it('preserves the original notice and exact continue/interrupt results without a tool permission envelope', async () => {
  for (const decision of ['continue', 'interrupt']) {
    const f = fixture(), { notice } = await f.run({ subtype: 'apack_native_notice' })
    expect(notice).toMatchObject({ id: f.item.id, sessionId: f.sessionId, ...f.payload })
    await f.run({ subtype: 'apack_answer_native_notice', id: notice.id, revision: notice.revision, session_id: notice.sessionId, decision })
    expect(f.answer).toHaveBeenCalledExactlyOnceWith(f.item.id, decision)
  }
})
it('refuses stale payload, closed dialog, invalid result and foreign session', async () => {
  const f = fixture(), { notice } = await f.run({ subtype: 'apack_native_notice' })
  const request = { subtype: 'apack_answer_native_notice', id: notice.id, revision: notice.revision, session_id: notice.sessionId, decision: 'continue' }
  await expect(f.run({ ...request, decision: 'allow' })).rejects.toThrow('Invalid')
  await expect(f.run({ ...request, session_id: randomUUID() })).rejects.toThrow('expired')
  f.item.payload = { ...f.payload }
  await expect(f.run(request)).rejects.toThrow('expired')
  f.open.splice(0)
  await expect(f.run(request)).rejects.toThrow('expired')
  expect(f.answer).not.toHaveBeenCalled()
})

it('reports a queue count without offering two open native dialogs as app notices', async () => {
  const f=fixture()
  f.open.push({...f.item,id:randomUUID()})
  await expect(f.run({subtype:'apack_native_notice'})).resolves.toMatchObject({notice:null,pendingDialogCount:2})
  f.open.pop()
  const single=await f.run({subtype:'apack_native_notice'})
  expect(single).not.toHaveProperty('pendingDialogCount')
  expect(single.notice).toMatchObject({id:f.item.id})
  expect(f.answer).not.toHaveBeenCalled()
})
