// Schedules are owned by each flow state's `@apackdev/state` arms: stopping the app disarms every flow's
// schedule immediately (and `onShutdown` marks active runs stopped), so a real schedule from one test never
// ticks into the next.
//
// It starts and stops a real pack backend and then waits to prove a cron schedule does *not* tick into the
// next test: the wait is the assertion, and shortening it removes what the test checks.
import { describe, expect, it } from 'vitest'
import { importFlows, startApp, type TestApp } from '@apackdev/testing/harness'
import { settles, testRootEvents } from '@apackdev/sdk/testing'
import { action, schedule } from '#generated/flow-helpers.ts'
import { repository } from '#generated/repository.ts'
import { services } from '#generated/services.ts'

const activeFlowIds = (app: TestApp) =>
  Object.keys((app.system('brain').read().data as { flows?: Record<string, unknown> }).flows ?? {})

const EVERY_SECOND = '* * * * * *'
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('a real schedule', () => {
  // An action step, which has a runtime handler: its run node completes only once the brain ran it
  const startEverySecond = async () => {
    repository.actionCommands.create({ label: 'Tick', actionFn: 'return { ticked: true }' })
    importFlows({ 'Every Second': { root: true, tracks: [schedule(EVERY_SECOND, [[action('Tick', { label: 'tick' })]])] } })
    const app = await startApp({ systems: ['brain'] })
    await app.connect()
    return app
  }
  const ranTick = (app: TestApp) => expect(app.flowSteps('Every Second')).toContainEqual(expect.objectContaining({ label: 'tick', status: 'completed', result: { ticked: true } }))

  it("doesn't tick once its app stopped, as the harness stops it after each test", async () => {
    const app = await startEverySecond()
    await settles(() => ranTick(app))
    // from the app running, so the empty list after stopping means stopped rather than never started
    expect(activeFlowIds(app)).not.toEqual([])

    app.stop()

    const ticks: unknown[] = []
    const unsubscribe = testRootEvents.onIncoming(({ event }) => {
      if (event.type === 'TRIGGER_BRAIN_EVENT') ticks.push(event)
    })
    try {
      await wait(2_200)
    } finally {
      unsubscribe()
    }
    expect(ticks).toEqual([])
    expect(services.runHistory.findRuns().filter((r) => r.status === 'active')).toEqual([])
  })
})
