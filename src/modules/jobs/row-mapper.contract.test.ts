import { describe, it, expect } from 'vitest'
import { toJob, type JobRow } from './row-mapper'
import type { JobState } from './types'

const row: JobRow = {
  id: 'job-1',
  source: 'linear',
  externalId: 'ext-1',
  identifier: 'TST-1',
  title: 'A title',
  body: 'A body',
  url: 'https://example.com/TST-1',
  state: 'queued',
  attempt: 2,
  maxAttempts: 5,
  nextRunAt: new Date('2026-01-01T00:00:00.000Z'),
}

describe('toJob', () => {
  it('toJob builds a Job with a nested workItem from a flat row', () => {
    expect(toJob(row)).toEqual({
      id: 'job-1',
      workItem: {
        source: 'linear',
        externalId: 'ext-1',
        identifier: 'TST-1',
        title: 'A title',
        body: 'A body',
        url: 'https://example.com/TST-1',
      },
      state: 'queued',
      attempt: 2,
      maxAttempts: 5,
      nextRunAt: new Date('2026-01-01T00:00:00.000Z'),
    })
  })

  it('toJob keeps a null nextRunAt as null', () => {
    expect(toJob({ ...row, nextRunAt: null }).nextRunAt).toBeNull()
  })

  it.each(['queued', 'running', 'done', 'failed', 'cancelled'] satisfies JobState[])(
    'toJob accepts the valid state %s',
    (state) => {
      expect(toJob({ ...row, state }).state).toBe(state)
    },
  )

  it('toJob throws naming the value on an unknown state', () => {
    expect(() => toJob({ ...row, state: 'bogus-state' })).toThrow(/bogus-state/)
  })

  it('toJob throws naming the value on an unknown source', () => {
    expect(() => toJob({ ...row, source: 'bogus-source' })).toThrow(/bogus-source/)
  })
})
