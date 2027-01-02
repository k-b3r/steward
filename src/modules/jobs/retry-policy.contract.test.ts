import { describe, it, expect } from 'vitest'
import { decideRetry } from './retry-policy'
import type { Job } from './types'

const NOW = new Date('2026-01-01T00:00:00.000Z')

function job(attempt: number, maxAttempts: number): Job {
  return {
    id: 'job-1',
    workItem: {
      source: 'linear',
      trackerId: 'ext-1',
      ticketKey: 'TST-1',
      title: 'title',
      body: 'body',
      url: 'https://example.com/TST-1',
    },
    state: 'running',
    attempt,
    maxAttempts,
    nextRunAt: null,
    runId: null,
  }
}

describe('decideRetry', () => {
  it.each([
    [0, 30_000],
    [1, 60_000],
    [2, 120_000],
    [3, 240_000],
    [4, 480_000],
    [5, 900_000],
  ])('decideRetry backs off an infra failure at attempt %i by %i ms', (attempt, delay) => {
    expect(decideRetry(job(attempt, 100), 'infra', NOW)).toEqual({
      action: 'retry',
      nextRunAt: new Date(NOW.getTime() + delay),
    })
  })

  it('decideRetry caps the delay at 15 minutes for a large attempt count', () => {
    expect(decideRetry(job(20, 100), 'infra', NOW)).toEqual({
      action: 'retry',
      nextRunAt: new Date(NOW.getTime() + 900_000),
    })
  })

  it('decideRetry computes nextRunAt from the now argument', () => {
    const later = new Date('2030-06-15T12:00:00.000Z')
    expect(decideRetry(job(0, 3), 'infra', later)).toEqual({
      action: 'retry',
      nextRunAt: new Date(later.getTime() + 30_000),
    })
  })

  it('decideRetry retries when this failure is the second to last allowed attempt', () => {
    expect(decideRetry(job(1, 3), 'infra', NOW).action).toBe('retry')
  })

  it('decideRetry fails an infra failure when it is the last allowed attempt', () => {
    expect(decideRetry(job(2, 3), 'infra', NOW)).toEqual({ action: 'fail' })
  })

  it('decideRetry fails an infra failure when attempts already reached maxAttempts', () => {
    expect(decideRetry(job(3, 3), 'infra', NOW)).toEqual({ action: 'fail' })
  })

  it('decideRetry fails an infra failure when maxAttempts is 1', () => {
    expect(decideRetry(job(0, 1), 'infra', NOW)).toEqual({ action: 'fail' })
  })

  it('decideRetry never retries a setup failure', () => {
    expect(decideRetry(job(0, 10), 'setup', NOW)).toEqual({ action: 'fail' })
  })

  it('decideRetry never retries an agent failure', () => {
    expect(decideRetry(job(0, 10), 'agent', NOW)).toEqual({ action: 'fail' })
  })

  it('decideRetry does not mutate the job or the now date', () => {
    const j = job(1, 5)
    const snapshot = structuredClone(j)
    const now = new Date(NOW)
    decideRetry(j, 'infra', now)
    expect(j).toEqual(snapshot)
    expect(now.getTime()).toBe(NOW.getTime())
  })
})
