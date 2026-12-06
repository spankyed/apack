// A terminal is not its shell: what happens to one when the other ends.
//
// **The status is the whole of the decision, because only the status says whether the user meant it.**
// `exit`, `logout` and Ctrl-D all end a shell with 0 and all mean "close this". A segfault, an OOM kill and
// a `set -e` script failing do not — and the terminal is where the reason is written, so taking the window
// away takes the error with it. That is why a crash keeps the terminal and starts a new generation under
// it rather than removing it, which is what Phase H asks for and what T6's restart-in-place needs.
import { describe, expect, it } from 'vitest'
import { resetTestData, startApp, takeSystemErrors } from '@apackdev/testing/harness'
import { recordingBroker } from './_support/recording-broker.ts'
import { answered } from './_support/answered.ts'
import { repository } from '#generated/repository.ts'
import type { TerminalInfo } from '#features/code/be/types.ts'

const WINDOW = 'c-main'

async function aTerminal() {
  const broker = recordingBroker({ pidBase: 5000 })
  const app = await startApp({ systems: ['code'] })
  await app.connect()
  const info = answered<TerminalInfo>(await app.ask('code', { type: 'terminal.CREATE_TERMINAL', cols: 80, rows: 24 }, { client: WINDOW }))
  await app.settle()
  const list = async () => answered<TerminalInfo[]>(await app.ask('code', { type: 'terminal.REFRESH_LIST' }, { client: WINDOW }))
  const emittedOf = (type: string) => app.emitted('code').filter((e) => e.type === type)
  return { broker, app, info, list, emittedOf }
}

describe('a shell ending under its terminal', () => {
  it('takes the terminal with it when the user ended it', async () => {
    const { broker, app, info, list, emittedOf } = await aTerminal()

    broker.endShell('broker-1', 0)
    await app.settle()

    expect(await list(), 'a clean exit closes the terminal').toEqual([])
    expect(emittedOf('terminal.CLOSED')).toEqual([expect.objectContaining({ data: { terminalId: info.id } })])
    expect(emittedOf('terminal.CRASHED'), 'and is not a crash').toEqual([])
    await app.stop()
    resetTestData()
  })

  it('leaves the terminal, marked, when the shell died badly', async () => {
    const { broker, app, info, list, emittedOf } = await aTerminal()

    broker.endShell('broker-1', 139)
    await app.settle()

    const [kept] = await list()
    expect(kept?.id, 'the terminal is still there to be read').toBe(info.id)
    expect(kept?.active).toBe(false)
    expect(kept?.exited).toEqual({ code: 139 })
    expect(emittedOf('terminal.CRASHED')).toEqual([expect.objectContaining({ data: { terminalId: info.id, code: 139 } })])
    expect(emittedOf('terminal.CLOSED'), 'which is not the terminal closing').toEqual([])
    await app.stop()
    resetTestData()
  })

  /** A signal leaves no status at all, and that is not the same as succeeding */
  it('treats a shell killed by a signal as a crash', async () => {
    const { broker, app, info, list, emittedOf } = await aTerminal()

    broker.endShell('broker-1', null)
    await app.settle()

    expect(await list()).toHaveLength(1)
    expect(emittedOf('terminal.CRASHED')).toEqual([expect.objectContaining({ data: { terminalId: info.id, code: null } })])
    await app.stop()
    resetTestData()
  })
})

describe('restarting a terminal', () => {
  /**
   * **T6.** The id is what every tab, pin, group and position is keyed by, so a restart that mints a new
   * one loses all of them — and loses the transcript of the shell that just failed, which is usually what
   * the user restarted it to read.
   */
  it('keeps the terminal and starts a new generation under it', async () => {
    const { broker, app, info, list } = await aTerminal()
    expect(info.generation, 'the first shell is the first generation').toBe(1)

    broker.endShell('broker-1', 139)
    await app.settle()
    answered(await app.ask('code', { type: 'terminal.RESTART_TERMINAL', terminalId: info.id }, { client: WINDOW }))
    const restarted = (await app.nextEmit('code', 'terminal.RESTARTED')).data as TerminalInfo

    expect(restarted.id, 'the same terminal').toBe(info.id)
    expect(restarted.generation).toBe(2)
    expect(restarted.active).toBe(true)
    expect(restarted.exited, 'no longer dead').toBeUndefined()
    expect(restarted.pid, 'a different process').not.toBe(info.pid)
    expect(await list(), 'and still one terminal, not two').toHaveLength(1)
    await app.stop()
    resetTestData()
  })

  /**
   * **A restart ends the old shell, and that ending must reach nobody.**
   */
  it('restarts a shell that is still running, and the old one ending reaches nobody', async () => {
    const { app, info, emittedOf } = await aTerminal()

    answered(await app.ask('code', { type: 'terminal.RESTART_TERMINAL', terminalId: info.id }, { client: WINDOW }))
    const restarted = (await app.nextEmit('code', 'terminal.RESTARTED')).data as TerminalInfo
    await app.settle()

    expect(restarted.generation).toBe(2)
    expect(restarted.pid).not.toBe(info.pid)
    expect(emittedOf('terminal.CLOSED'), 'the replaced session read as the terminal closing').toEqual([])
    expect(emittedOf('terminal.CRASHED'), 'the replaced session read as a crash, so a live terminal was marked dead')
      .toEqual([])
    expect(restarted.exited, 'the restarted terminal carries an exit status').toBeUndefined()
    expect(restarted.active, 'the restarted terminal is not active').toBe(true)
    await app.stop()
    resetTestData()
  })

  it('refuses for a terminal that is not there', async () => {
    const { app } = await aTerminal()

    expect(await app.ask('code', { type: 'terminal.RESTART_TERMINAL', terminalId: 'Terminal-not-a-real-one' }, { client: WINDOW }))
      .toMatchObject({ ok: false, failure: { kind: 'not-found' } })
    await app.stop()
    resetTestData()
  })
})

describe('closing a terminal whose shell has already gone', () => {
  it('completes the close itself, there being no exit left to wait for', async () => {
    const { broker, app, info, list, emittedOf } = await aTerminal()
    broker.endShell('broker-1', 139)
    await app.settle()
    expect(await list(), 'kept, so the user can read what it said').toHaveLength(1)

    answered(await app.ask('code', { type: 'terminal.CLOSE_TERMINAL', terminalId: info.id }, { client: WINDOW }))
    await app.settle()

    expect(await list(), 'so the close finishes here').toEqual([])
    expect(emittedOf('terminal.CLOSED'), 'every window is told, or they go on drawing it')
      .toEqual([expect.objectContaining({ data: { terminalId: info.id } })])
    expect(repository.terminalQueries.all().map(row => row.id),
      'and the row goes too, or the next boot restores a terminal that was closed').not.toContain(info.id)
    await app.stop()
    resetTestData()
  })

  it('reports a failure when writing to it, rather than reporting one that landed nowhere', async () => {
    const { broker, app, info, emittedOf } = await aTerminal()
    broker.endShell('broker-1', 139)
    await app.settle()

    await app.send('code', { type: 'terminal.TERMINAL_INPUT', terminalId: info.id, data: 'ls\n' }, { client: WINDOW })
    await app.settle()

    expect(takeSystemErrors(), 'there is no pty on the other end').toEqual([
      expect.objectContaining({ source: 'terminal', operation: 'input' }),
    ])
    expect(emittedOf('terminal.CLOSED')).toEqual([])
    await app.stop()
    resetTestData()
  })
})

describe('a close the broker refuses', () => {
  it('still tells every window, having forgotten the terminal here', async () => {
    const { broker, app, info, list, emittedOf } = await aTerminal()
    broker.refuseTerminate('broker-1')

    expect(await app.ask('code', { type: 'terminal.CLOSE_TERMINAL', terminalId: info.id }, { client: WINDOW }))
      .toMatchObject({ ok: false, failure: { kind: 'broker-refused' } })
    await app.settle()

    expect(await list(), 'the terminal is gone from here').toEqual([])
    expect(emittedOf('terminal.CLOSED'), 'so the windows have to hear it as well')
      .toEqual([expect.objectContaining({ data: { terminalId: info.id } })])
    await app.stop()
    resetTestData()
  })
})

describe('a restart that cannot start a shell', () => {
  it('reports the terminal dead instead of leaving it looking live', async () => {
    const { broker, app, info, list, emittedOf } = await aTerminal()
    broker.refuseOpen(2)

    expect(await app.ask('code', { type: 'terminal.RESTART_TERMINAL', terminalId: info.id }, { client: WINDOW }))
      .toMatchObject({ ok: false })
    await app.settle()

    const [kept] = await list()
    expect(kept?.active).toBe(false)
    expect(kept?.exited).toEqual({ code: null })
    expect(emittedOf('terminal.CRASHED'), 'a rejection reaches the asker alone, so the rest are told this way')
      .toEqual([expect.objectContaining({ data: { terminalId: info.id, code: null } })])
    await app.stop()
    resetTestData()
  })

  it('leaves a terminal that can still be closed', async () => {
    const { broker, app, info, list } = await aTerminal()
    broker.refuseOpen(2)
    expect(await app.ask('code', { type: 'terminal.RESTART_TERMINAL', terminalId: info.id }, { client: WINDOW }))
      .toMatchObject({ ok: false })
    await app.settle()

    answered(await app.ask('code', { type: 'terminal.CLOSE_TERMINAL', terminalId: info.id }, { client: WINDOW }))
    await app.settle()
    expect(await list()).toEqual([])
    await app.stop()
    resetTestData()
  })
})
