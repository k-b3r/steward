import { describe, expect, it } from 'vitest'
import { checkMove, runEffect } from './move-rules'
import type { FailureKind, Job, JobState, Move } from './types'

const LATER = new Date('2026-11-21T09:00:30Z')

function job(state: JobState, attempt = 0, maxAttempts = 3): Job {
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
    state,
    attempt,
    maxAttempts,
    nextRunAt: null,
    runId: null,
  }
}

function failure(kind: FailureKind) {
  return { kind, reason: 'container exited with code 137' }
}

describe('checkMove: legal transition', () => {
  it('checkMove throws for a move the state machine does not allow', () => {
    const move: Move = { to: 'queued', attempt: 0, nextRunAt: null }
    expect(() => checkMove(job('done'), move)).toThrow(/illegal move done -> queued/)
  })

  it('checkMove reports an illegal transition before a wrong field', () => {
    const move: Move = { to: 'running', attempt: 9, nextRunAt: LATER, failure: failure('infra') }
    expect(() => checkMove(job('done'), move)).toThrow(/illegal move/)
  })
})

describe('checkMove: automatic retry (running -> queued)', () => {
  const retry: Move = { to: 'queued', attempt: 1, nextRunAt: LATER, failure: failure('infra') }

  it('checkMove accepts a retry with an infra failure, attempt plus one and a nextRunAt', () => {
    expect(() => checkMove(job('running', 0), retry)).not.toThrow()
  })

  it('checkMove rejects a retry without a failure', () => {
    expect(() => checkMove(job('running', 0), { ...retry, failure: undefined })).toThrow(/failure/)
  })

  it.each<FailureKind>(['setup', 'agent'])('checkMove rejects a retry whose failure kind is %s', (kind) => {
    expect(() => checkMove(job('running', 0), { ...retry, failure: failure(kind) })).toThrow(/infra/)
  })

  it('checkMove rejects a retry whose attempt is not the job attempt plus one', () => {
    expect(() => checkMove(job('running', 0), { ...retry, attempt: 2 })).toThrow(/attempt/)
  })

  it('checkMove rejects a retry without a nextRunAt', () => {
    expect(() => checkMove(job('running', 0), { ...retry, nextRunAt: null })).toThrow(/nextRunAt/)
  })
})

describe('checkMove: run cut off by a stop (running -> queued, no failure)', () => {
  const interrupted: Move = { from: 'running', to: 'queued', attempt: 2, nextRunAt: null }

  it('checkMove accepts it without using an attempt, even on the last allowed one', () => {
    expect(() => checkMove(job('running', 2, 3), interrupted)).not.toThrow()
  })

  it('checkMove rejects it when it changes attempt or carries a nextRunAt', () => {
    expect(() => checkMove(job('running', 2), { ...interrupted, attempt: 3 })).toThrow(/attempt/)
    expect(() => checkMove(job('running', 2), { ...interrupted, nextRunAt: LATER })).toThrow(/nextRunAt/)
  })

  // With attempt 0 the other three fields are exactly a manual retry of a cancelled or failed job.
  it.each<JobState>(['cancelled', 'failed', 'queued', 'done'])(
    'checkMove rejects a move made for a running job when the job is %s',
    (state) => {
      expect(() => checkMove(job(state, 0), { ...interrupted, attempt: 0 })).toThrow(/needs a running job/)
    },
  )
})

describe('checkMove: final failure (running -> failed)', () => {
  const fail: Move = { to: 'failed', attempt: 3, nextRunAt: null, failure: failure('setup') }

  it.each<FailureKind>(['infra', 'agent', 'setup'])('checkMove accepts a final failure of kind %s', (kind) => {
    expect(() => checkMove(job('running', 2), { ...fail, failure: failure(kind) })).not.toThrow()
  })

  it('checkMove rejects a final failure without a failure record', () => {
    expect(() => checkMove(job('running', 2), { ...fail, failure: undefined })).toThrow(/failure/)
  })

  it('checkMove rejects a final failure whose attempt is not the job attempt plus one', () => {
    expect(() => checkMove(job('running', 2), { ...fail, attempt: 2 })).toThrow(/attempt/)
  })

  it('checkMove rejects a final failure that carries a nextRunAt', () => {
    expect(() => checkMove(job('running', 2), { ...fail, nextRunAt: LATER })).toThrow(/nextRunAt/)
  })
})

describe('checkMove: manual retry (failed or cancelled -> queued)', () => {
  const manual: Move = { to: 'queued', attempt: 0, nextRunAt: null }

  it.each<JobState>(['failed', 'cancelled'])(
    'checkMove accepts a manual retry from %s that resets attempt to 0',
    (state) => {
      expect(() => checkMove(job(state, 3), manual)).not.toThrow()
    },
  )

  it('checkMove rejects a manual retry that keeps the old attempt', () => {
    expect(() => checkMove(job('failed', 3), { ...manual, attempt: 3 })).toThrow(/attempt/)
  })

  it('checkMove rejects a manual retry that carries a failure', () => {
    expect(() => checkMove(job('failed', 3), { ...manual, failure: failure('infra') })).toThrow(/failure/)
  })

  it('checkMove rejects a manual retry that carries a nextRunAt', () => {
    expect(() => checkMove(job('cancelled', 1), { ...manual, nextRunAt: LATER })).toThrow(/nextRunAt/)
  })
})

describe('checkMove: every other move', () => {
  const others: [JobState, JobState][] = [
    ['queued', 'running'],
    ['queued', 'cancelled'],
    ['running', 'done'],
    ['running', 'cancelled'],
  ]

  it.each(others)('checkMove accepts %s -> %s with attempt unchanged, no failure and no nextRunAt', (from, to) => {
    expect(() => checkMove(job(from, 1), { to, attempt: 1, nextRunAt: null })).not.toThrow()
  })

  it.each(others)('checkMove rejects %s -> %s carrying a failure', (from, to) => {
    expect(() => checkMove(job(from, 1), { to, attempt: 1, nextRunAt: null, failure: failure('infra') })).toThrow(
      /failure/,
    )
  })

  it.each(others)('checkMove rejects %s -> %s with a changed attempt', (from, to) => {
    expect(() => checkMove(job(from, 1), { to, attempt: 2, nextRunAt: null })).toThrow(/attempt/)
  })

  it.each(others)('checkMove rejects %s -> %s carrying a nextRunAt', (from, to) => {
    expect(() => checkMove(job(from, 1), { to, attempt: 1, nextRunAt: LATER })).toThrow(/nextRunAt/)
  })
})

describe('checkMove: maxAttempts', () => {
  it('checkMove rejects a retry on the last allowed attempt, with maxAttempts 3 and two failures already', () => {
    const move: Move = { to: 'queued', attempt: 3, nextRunAt: LATER, failure: failure('infra') }
    expect(() => checkMove(job('running', 2, 3), move)).toThrow(/maxAttempts/)
  })

  it('checkMove accepts a retry that still leaves an attempt, with maxAttempts 3 and one failure already', () => {
    const move: Move = { to: 'queued', attempt: 2, nextRunAt: LATER, failure: failure('infra') }
    expect(() => checkMove(job('running', 1, 3), move)).not.toThrow()
  })

  it('checkMove accepts a final failure on the last allowed attempt, with maxAttempts 3 and two failures already', () => {
    const move: Move = { to: 'failed', attempt: 3, nextRunAt: null, failure: failure('infra') }
    expect(() => checkMove(job('running', 2, 3), move)).not.toThrow()
  })

  it('checkMove reports the retry kind before the attempt limit', () => {
    const move: Move = { to: 'queued', attempt: 3, nextRunAt: LATER, failure: failure('setup') }
    expect(() => checkMove(job('running', 2, 3), move)).toThrow(/infra/)
  })

  it('checkMove accepts an attempt equal to maxAttempts', () => {
    const move: Move = { to: 'failed', attempt: 3, nextRunAt: null, failure: failure('infra') }
    expect(() => checkMove(job('running', 2, 3), move)).not.toThrow()
  })

  it('checkMove rejects an attempt above maxAttempts even when the other fields are right', () => {
    const move: Move = { to: 'failed', attempt: 4, nextRunAt: null, failure: failure('infra') }
    expect(() => checkMove(job('running', 3, 3), move)).toThrow(/maxAttempts/)
  })
})

describe('checkMove: the run a move belongs to', () => {
  const onRun = (state: JobState, runId: string): Job => ({ ...job(state), runId })
  const done: Move = { to: 'done', attempt: 0, nextRunAt: null, runId: 'run-1' }

  it('checkMove accepts a move that names the run the job is on', () => {
    expect(() => checkMove(onRun('running', 'run-1'), done)).not.toThrow()
  })

  it('checkMove rejects a move made for an earlier run of the job', () => {
    expect(() => checkMove(onRun('running', 'run-2'), done)).toThrow(/run that is no longer the job's/)
  })

  it('checkMove rejects a move made for a job with no run once the job is on one', () => {
    expect(() => checkMove(onRun('running', 'run-1'), { ...done, runId: null })).toThrow(/no longer the job's/)
  })

  it('checkMove accepts a move made for a job with no run while it still has none', () => {
    expect(() => checkMove({ ...job('running'), runId: null }, { ...done, runId: null })).not.toThrow()
  })

  it('checkMove reports the wrong state before the wrong run', () => {
    const move: Move = { ...done, from: 'running' }
    expect(() => checkMove(onRun('queued', 'run-2'), move)).toThrow(/needs a running job/)
  })

  it('checkMove refuses to start a run while an earlier one is not confirmed stopped', () => {
    const start: Move = { to: 'running', attempt: 0, nextRunAt: null }
    expect(() => checkMove(onRun('queued', 'run-1'), start)).toThrow(/not confirmed stopped/)
  })

  it('checkMove does not look at the run for a move that names none', () => {
    const cancel: Move = { to: 'cancelled', attempt: 0, nextRunAt: null }
    expect(() => checkMove(onRun('running', 'run-2'), cancel)).not.toThrow()
  })
})

describe('runEffect', () => {
  const move = (to: JobState): Move => ({ to, attempt: 0, nextRunAt: null })

  it('runEffect starts a run when a job enters running', () => {
    expect(runEffect(job('queued'), move('running'))).toBe('start')
  })

  it.each<JobState>(['done', 'failed', 'queued'])('runEffect ends the run when a running job moves to %s', (to) => {
    expect(runEffect(job('running'), move(to))).toBe('end')
  })

  it('runEffect keeps the run when a running job is cancelled, since nothing has stopped it yet', () => {
    expect(runEffect(job('running'), move('cancelled'))).toBe('keep')
  })

  it.each<[JobState, JobState]>([
    ['queued', 'cancelled'],
    ['cancelled', 'queued'],
    ['failed', 'queued'],
  ])('runEffect keeps the run of a job that moves from %s to %s', (from, to) => {
    expect(runEffect(job(from), move(to))).toBe('keep')
  })
})

describe('checkMove: purity', () => {
  it('checkMove does not change the job or the move', () => {
    const j = job('running', 0)
    const m: Move = { to: 'queued', attempt: 1, nextRunAt: LATER, failure: failure('infra') }
    const jobBefore = structuredClone(j)
    const moveBefore = structuredClone(m)

    checkMove(j, m)

    expect(j).toEqual(jobBefore)
    expect(m).toEqual(moveBefore)
  })
})
