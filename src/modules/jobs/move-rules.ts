import { canTransition } from './transitions'
import type { Job, Move } from './types'

/**
 * Checks a requested move against the job as it is now. Pure: returns nothing, and throws an
 * `Error` whose message names the broken rule when the move is not allowed.
 *
 * Throws when:
 * - `canTransition(job.state, move.to)` is false;
 * - the move has the wrong fields for its target (all four fields below are compared exactly):
 *   - `running -> queued` (automatic retry): `failure` set with kind `infra` (a `setup` or
 *     `agent` failure is never retried), `attempt` = `job.attempt + 1` and strictly below
 *     `job.maxAttempts` (the same limit `decideRetry` applies), `nextRunAt` set.
 *   - `running -> failed`: `failure` set (any kind), `attempt` = `job.attempt + 1`, `nextRunAt` null.
 *   - `failed -> queued` and `cancelled -> queued` (manual retry): no `failure`, `attempt` 0,
 *     `nextRunAt` null.
 *   - every other legal move: no `failure`, `attempt` = `job.attempt`, `nextRunAt` null.
 * - `move.attempt` is greater than `job.maxAttempts` (a final failure may reach it, a retry may not).
 *
 * The first broken rule found is the one reported, in the order above. `job.nextRunAt` is not
 * read: a move sets it fresh.
 */
export function checkMove(job: Job, move: Move): void {
  if (!canTransition(job.state, move.to)) throw new Error(`illegal move ${job.state} -> ${move.to}`)

  if (job.state === 'running' && move.to === 'queued') checkRetry(job, move)
  else if (job.state === 'running' && move.to === 'failed') checkFinalFailure(job, move)
  else if (move.to === 'queued') checkManualRetry(move)
  else checkPlainMove(job, move)

  if (move.attempt > job.maxAttempts) {
    throw new Error(`move would exceed maxAttempts ${job.maxAttempts} with attempt ${move.attempt}`)
  }
}

function checkRetry(job: Job, move: Move): void {
  if (move.failure?.kind !== 'infra') throw new Error('a retry needs an infra failure')
  if (move.attempt !== job.attempt + 1) throw new Error(`a retry needs attempt ${job.attempt + 1}`)
  if (move.attempt >= job.maxAttempts) {
    throw new Error(`a retry needs an attempt below maxAttempts ${job.maxAttempts}, got ${move.attempt}`)
  }
  if (!move.nextRunAt) throw new Error('a retry needs a nextRunAt')
}

function checkFinalFailure(job: Job, move: Move): void {
  if (!move.failure) throw new Error('a final failure needs a failure')
  if (move.attempt !== job.attempt + 1) throw new Error(`a final failure needs attempt ${job.attempt + 1}`)
  if (move.nextRunAt) throw new Error('a final failure must not carry a nextRunAt')
}

function checkManualRetry(move: Move): void {
  if (move.failure) throw new Error('a manual retry must not carry a failure')
  if (move.attempt !== 0) throw new Error('a manual retry resets attempt to 0')
  if (move.nextRunAt) throw new Error('a manual retry must not carry a nextRunAt')
}

function checkPlainMove(job: Job, move: Move): void {
  if (move.failure) throw new Error('this move must not carry a failure')
  if (move.attempt !== job.attempt) throw new Error('this move must keep attempt')
  if (move.nextRunAt) throw new Error('this move must not carry a nextRunAt')
}
