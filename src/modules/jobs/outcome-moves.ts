import { decideRetry } from './retry-policy'
import type { FailureRecord, Job, Move } from './types'

/**
 * The move for a `running` job whose run succeeded: `done`, `attempt` unchanged. Pure.
 * Like every move here it names the run, `job.runId`, so it is refused once the job is on another.
 */
export function successMove(job: Job): Move {
  return { to: 'done', attempt: job.attempt, nextRunAt: null, runId: job.runId }
}

/**
 * The move for a `running` job whose run failed. Pure. Applies `decideRetry`: `queued` with the
 * returned `nextRunAt` on retry, else `failed` with `nextRunAt` null. Either way `attempt` is
 * `job.attempt + 1` and the move carries `failure`.
 */
export function failureMove(job: Job, failure: FailureRecord, now: Date): Move {
  const attempt = job.attempt + 1
  const decision = decideRetry(job, failure.kind, now)
  const run = { attempt, failure, runId: job.runId }
  if (decision.action === 'retry') return { ...run, to: 'queued', nextRunAt: decision.nextRunAt }
  return { ...run, to: 'failed', nextRunAt: null }
}

/**
 * The move for a `running` job whose run was cut off by a stop. Pure. Back to `queued` at once,
 * no attempt used, no failure. `from` makes it fail on a job no longer `running`: without it the
 * same fields are the manual retry of a cancelled job, and would undo the cancel.
 */
export function interruptedMove(job: Job): Move {
  return { from: 'running', to: 'queued', attempt: job.attempt, nextRunAt: null, runId: job.runId }
}

/**
 * The move when a person cancels a job, or null when there is nothing to cancel: only a `queued` or
 * `running` job can be. Pure. The run id stays, since a cancel does not stop the run.
 */
export function cancelMove(job: Job): Move | null {
  if (job.state !== 'queued' && job.state !== 'running') return null
  return { from: job.state, to: 'cancelled', attempt: job.attempt, nextRunAt: null, runId: job.runId }
}

/**
 * The move when a person retries a `failed` or `cancelled` job, with `attempt` 0 (ADR 0006), or null
 * for any other state. Pure.
 */
export function manualRetryMove(job: Job): Move | null {
  if (job.state !== 'failed' && job.state !== 'cancelled') return null
  return { from: job.state, to: 'queued', attempt: 0, nextRunAt: null, runId: job.runId }
}
