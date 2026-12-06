// Where a terminal's shell is, asked of the broker rather than parsed a second time — X5.
//
// **The markers are read where the bytes arrive.** The broker scans every byte of the pty's output for
// OSC 7, 633 and 1337 and holds what it read; asking it is one request over a socket the app already has
// open. The app scanned the same bytes again with its own patterns over the highest-frequency feed it has,
// and that copy could not see a sequence split across two reads, which is exactly what a prompt hook
// writing a long path produces.
//
// What the broker answers is decoded but not shaped: an OSC 7 URL gives `/C:/Users/...`, which nothing on
// Windows can open. So the platform reader stays — over the authority's value instead of a second capture.
import { describe, expect, it } from 'vitest'
import { system } from '@apackdev/state'
import { resetTestData } from '@apackdev/testing/harness'
import { recordingBroker } from './_support/recording-broker.ts'
import { terminalSessionOf, terminalSystem } from '#features/code/be/features/terminal.ts'
import { reportedCwdOf } from '#features/code/be/services/terminal.ts'
import type { TerminalInfo } from '#features/code/be/types.ts'

async function aTerminal() {
  const broker = recordingBroker({ pidBase: 7000 })
  const sys = system({ side: 'backend' })
  sys.attach({
    tell: () => {},
    ask: () => () => {},
    follow: (_f, _v, _a, _u, failed) => {
      failed({ kind: 'unavailable', message: 'unused' })
      return { stop: () => {} }
    },
  })
  const handle = sys.start('default-setup/terminal', terminalSystem, { baseDirectory: '/tmp' })
  const outcome = await sys.ask(handle, 'terminal.CREATE_TERMINAL', { cols: 80, rows: 24 })
  if (!outcome.ok) throw new Error(outcome.failure.message)
  const info = outcome.value as TerminalInfo
  const sessionFor = () => {
    const snap = sys.read(handle)!
    const record = snap.data.terminals[info.id]
    const sessionId = record && record.state.kind !== 'exited' ? record.state.sessionId : undefined
    return terminalSessionOf(snap.data.runtimeId, sessionId)
  }
  return { broker, sys, info, sessionFor }
}

describe('where a terminal says its shell is', () => {
  it('is what the broker read, shaped for the platform the path names', async () => {
    const { broker, sys, sessionFor } = await aTerminal()
    try {
      broker.reportsCwd('broker-1', '/C:/Users/someone/my project')
      expect(await reportedCwdOf(sessionFor())).toBe('C:\\Users\\someone\\my project')
    } finally {
      sys.stop()
      resetTestData()
    }
  })

  it('is nothing while the shell has reported none, rather than a guess', async () => {
    const { sys, sessionFor } = await aTerminal()
    try {
      expect(await reportedCwdOf(sessionFor())).toBeUndefined()
    } finally {
      sys.stop()
      resetTestData()
    }
  })

  it('is nothing for a terminal with no shell running, which is not an error', async () => {
    const { broker, sys, sessionFor } = await aTerminal()
    try {
      broker.reportsCwd('broker-1', '/Users/someone/work')
      broker.endShell('broker-1', 1)

      // The terminal is still there — a crash keeps it — and it has no session to ask
      expect(await reportedCwdOf(sessionFor())).toBeUndefined()
    } finally {
      sys.stop()
      resetTestData()
    }
  })
})
