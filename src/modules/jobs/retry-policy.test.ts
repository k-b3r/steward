import { describe, expect, it } from 'vitest'
import { decideRetry } from './retry-policy'
import type { Job } from './types'

const NOW = new Date('2026-11-21T09:00:00Z')

function job(attempt: number, maxAttempts: number): Job {
  return {
    id: 'job-1',
    workItem: {
      source: 'linear',
      trackerId: 'ext-1',
      ticketKey: 'TST-1',
      title: 'Add pagination',
      body: 'Body',
      url: 'https://example.com/TST-1',
    },
    state: 'running',
    attempt,
    maxAttempts,
    nextRunAt: null,
    runId: null,
  }
}

describe('decideRetry edge cases beyond the contract', () => {
  it('decideRetry fails an infra failure when attempt is already above maxAttempts', () => {
    expect(decideRetry(job(5, 3), 'infra', NOW)).toEqual({ action: 'fail' })
  })

  it('decideRetry fails an infra failure when maxAttempts is 0', () => {
    expect(decideRetry(job(0, 0), 'infra', NOW)).toEqual({ action: 'fail' })
  })

  it('decideRetry does not check the job state', () => {
    const queued: Job = { ...job(0, 3), state: 'queued' }
    expect(decideRetry(queued, 'infra', NOW)).toEqual({
      action: 'retry',
      nextRunAt: new Date('2026-11-21T09:00:30Z'),
    })
  })

  it('decideRetry returns a new Date object, never the now argument', () => {
    const decision = decideRetry(job(0, 3), 'infra', NOW)
    expect(decision.action === 'retry' && decision.nextRunAt !== NOW).toBe(true)
  })
})
