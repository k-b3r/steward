import { describe, expect, it } from 'vitest'
import { checkMove } from './move-rules'
import { cancelMove, failureMove, interruptedMove, manualRetryMove, successMove } from './outcome-moves'
import type { FailureKind, Job, JobState } from './types'

const NOW = new Date('2026-11-21T09:00:00Z')

function running(attempt: number, maxAttempts = 3): Job {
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

const failure = (kind: FailureKind) => ({ kind, reason: 'boom' })

describe('successMove', () => {
  it('successMove goes to done and keeps the attempt', () => {
    expect(successMove(running(1))).toEqual({ to: 'done', attempt: 1, nextRunAt: null, runId: null })
  })
})

describe('failureMove', () => {
  it('failureMove requeues an infra failure with a backoff while attempts are left', () => {
    expect(failureMove(running(0), failure('infra'), NOW)).toEqual({
      to: 'queued',
      attempt: 1,
      nextRunAt: new Date('2026-11-21T09:00:30Z'),
      failure: failure('infra'),
      runId: null,
    })
  })

  it('failureMove fails an infra failure on the last attempt', () => {
    expect(failureMove(running(2), failure('infra'), NOW)).toEqual({
      to: 'failed',
      attempt: 3,
      nextRunAt: null,
      failure: failure('infra'),
      runId: null,
    })
  })

  it.each<FailureKind>(['agent', 'setup'])('failureMove fails a %s failure at once', (kind) => {
    expect(failureMove(running(0), failure(kind), NOW)).toMatchObject({ to: 'failed', attempt: 1 })
  })

  it.each<[FailureKind, number]>([
    ['infra', 0],
    ['infra', 2],
    ['agent', 0],
    ['setup', 2],
  ])('failureMove for a %s failure at attempt %i passes checkMove', (kind, attempt) => {
    const job = running(attempt)
    expect(() => checkMove(job, failureMove(job, failure(kind), NOW))).not.toThrow()
  })
})

describe('interruptedMove', () => {
  it('interruptedMove queues a running job again at once and keeps the attempt', () => {
    const job = running(2)
    expect(interruptedMove(job)).toEqual({ from: 'running', to: 'queued', attempt: 2, nextRunAt: null, runId: null })
    expect(() => checkMove(job, interruptedMove(job))).not.toThrow()
  })
})

describe('the run a move belongs to', () => {
  const job = { ...running(0), runId: 'run-1' }

  it('a move for a finished, cut off or person-requested job names that run', () => {
    expect(successMove(job).runId).toBe('run-1')
    expect(failureMove(job, failure('infra'), NOW).runId).toBe('run-1')
    expect(failureMove(job, failure('setup'), NOW).runId).toBe('run-1')
    expect(interruptedMove(job).runId).toBe('run-1')
    expect(cancelMove(job)!.runId).toBe('run-1')
    const cancelled = { ...job, state: 'cancelled' as const }
    expect(manualRetryMove(cancelled)!.runId).toBe('run-1')
    expect(() => checkMove({ ...job, runId: 'run-2' }, cancelMove(job)!)).toThrow("no longer the job's")
    expect(() => checkMove({ ...cancelled, runId: 'run-2' }, manualRetryMove(cancelled)!)).toThrow(
      "no longer the job's",
    )
  })
})

describe('the moves a person asks for', () => {
  const inState = (state: JobState, attempt = 2): Job => ({ ...running(attempt), state, runId: 'run-1' })

  it.each<JobState>(['queued', 'running'])('cancelMove cancels a %s job and keeps its attempt', (state) => {
    const move = cancelMove(inState(state))!
    expect(move).toEqual({ from: state, to: 'cancelled', attempt: 2, nextRunAt: null, runId: 'run-1' })
    expect(() => checkMove(inState(state), move)).not.toThrow()
  })

  it.each<JobState>(['done', 'failed', 'cancelled'])('cancelMove has nothing for a %s job', (state) => {
    expect(cancelMove(inState(state))).toBeNull()
  })

  it.each<JobState>(['failed', 'cancelled'])('manualRetryMove queues a %s job again with attempt 0', (state) => {
    const move = manualRetryMove(inState(state))!
    expect(move).toEqual({ from: state, to: 'queued', attempt: 0, nextRunAt: null, runId: 'run-1' })
    expect(() => checkMove(inState(state), move)).not.toThrow()
  })

  it.each<JobState>(['queued', 'running', 'done'])('manualRetryMove has nothing for a %s job', (state) => {
    expect(manualRetryMove(inState(state))).toBeNull()
  })
})
