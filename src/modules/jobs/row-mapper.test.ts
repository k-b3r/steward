import { describe, expect, it } from 'vitest'
import { toJob, type JobRow } from './row-mapper'

const ROW: JobRow = {
  id: 'job-1',
  source: 'linear',
  trackerId: 'ext-1',
  ticketKey: 'TST-1',
  title: 'Add pagination',
  body: 'Body',
  url: 'https://example.com/TST-1',
  state: 'queued',
  attempt: 0,
  maxAttempts: 3,
  nextRunAt: null,
  runId: null,
}

describe('toJob edge cases beyond the contract', () => {
  it('toJob throws a plain Error, not a subclass', () => {
    expect(() => toJob({ ...ROW, state: 'bogus' })).toThrowError(
      expect.objectContaining({ constructor: Error }) as Error,
    )
  })

  it('toJob reports the state when state and source are both unknown', () => {
    expect(() => toJob({ ...ROW, state: 'bogus-state', source: 'bogus-source' })).toThrow(/bogus-state/)
  })

  it('toJob passes nextRunAt through as the same Date instance', () => {
    const nextRunAt = new Date('2026-11-21T09:00:30Z')
    expect(toJob({ ...ROW, nextRunAt }).nextRunAt).toBe(nextRunAt)
  })

  it('toJob passes the run id through', () => {
    expect(toJob({ ...ROW, runId: 'run-1' }).runId).toBe('run-1')
    expect(toJob({ ...ROW, runId: null }).runId).toBeNull()
  })

  it('toJob rejects a state that is only an Object prototype key', () => {
    expect(() => toJob({ ...ROW, state: 'toString' })).toThrow(/toString/)
  })
})
