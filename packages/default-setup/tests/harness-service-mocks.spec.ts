// @apackdev/testing's mockService lasts for the test it's made in: made in a beforeEach it applies to each test,
// and made where no test runs (beforeAll, module scope) it fails instead of silently lapsing after the first test
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mockService } from '@apackdev/testing/harness'
import { services } from '#generated/services.ts'

const scripted = { findByLabel: vi.fn() }

describe('mockService in beforeEach', () => {
  beforeEach(() => {
    scripted.findByLabel.mockClear()
    mockService('prompt', scripted)
  })

  it('applies to the first test', () => {
    services.prompt.findByLabel('test')
    expect(scripted.findByLabel).toHaveBeenCalledTimes(1)
  })

  it('applies to the next test', () => {
    services.prompt.findByLabel('test')
    expect(scripted.findByLabel).toHaveBeenCalledTimes(1)
  })
})

describe('mockService outside a test', () => {
  let failure: unknown
  beforeAll(() => {
    try {
      mockService('prompt', scripted)
    } catch (error) {
      failure = error
    }
  })

  it('fails naming where to make the mock', () => {
    expect(String(failure)).toContain("mockService('prompt') ran outside a test")
    scripted.findByLabel.mockClear()
    services.prompt.findByLabel('test')
    expect(scripted.findByLabel).not.toHaveBeenCalled()
  })
})
