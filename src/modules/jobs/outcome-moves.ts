import { decideRetry } from './retry-policy'
import type { FailureRecord, Job, Move } from './types'

/** The move for a `running` job whose run succeeded: `done`, `attempt` unchanged. Pure. */
export function successMove(job: Job): Move {
  return { to: 'done', attempt: job.attempt, nextRunAt: null }
}

/**
 * The move for a `running` job whose run failed. Pure. Applies `decideRetry`: `queued` with the
 * returned `nextRunAt` on retry, else `failed` with `nextRunAt` null. Either way `attempt` is
 * `job.attempt + 1` and the move carries `failure`.
 */
export function failureMove(job: Job, failure: FailureRecord, now: Date): Move {
  const attempt = job.attempt + 1
  const decision = decideRetry(job, failure.kind, now)
  if (decision.action === 'retry') return { to: 'queued', attempt, nextRunAt: decision.nextRunAt, failure }
  return { to: 'failed', attempt, nextRunAt: null, failure }
}

/**
 * The move for a `running` job whose run was cut off by a stop. Pure. Back to `queued` at once,
 * no attempt used, no failure. `from` makes it fail on a job no longer `running`: without it the
 * same fields are the manual retry of a cancelled job, and would undo the cancel.
 */
export function interruptedMove(job: Job): Move {
  return { from: 'running', to: 'queued', attempt: job.attempt, nextRunAt: null }
}
