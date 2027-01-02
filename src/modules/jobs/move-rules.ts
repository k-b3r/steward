import { canTransition } from './transitions'
import type { Job, Move } from './types'

/**
 * Checks a requested move against the job as it is now. Pure: returns nothing, and throws an
 * `Error` whose message names the broken rule when the move is not allowed.
 *
 * Throws when:
 * - `move.from` is set and `job.state` differs;
 * - `move.runId` is set (`null` means a run-less job) and `job.runId` differs, so the move was made for
 *   an earlier run;
 * - `move.to` is `running` while `job.runId` is set: an earlier run is not confirmed stopped;
 * - `canTransition(job.state, move.to)` is false;
 * - the move has the wrong fields for its target (all four fields below are compared exactly):
 *   - `running -> queued` (automatic retry): `failure` set with kind `infra` (a `setup` or
 *     `agent` failure is never retried), `attempt` = `job.attempt + 1` and strictly below
 *     `job.maxAttempts` (the same limit `decideRetry` applies), `nextRunAt` set.
 *   - `running -> queued` with `from: 'running'` and no `failure` (run cut off by a stop):
 *     `attempt` = `job.attempt`, `nextRunAt` null.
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
  if (move.from && move.from !== job.state) throw new Error(`move needs a ${move.from} job, it is ${job.state}`)
  // `null` names "no run", so it is compared too: only a move that names nothing is let through.
  if (move.runId !== undefined && move.runId !== (job.runId ?? null)) {
    throw new Error("move is for a run that is no longer the job's")
  }
  if (move.to === 'running' && job.runId) throw new Error('an earlier run of the job is not confirmed stopped')
  if (!canTransition(job.state, move.to)) throw new Error(`illegal move ${job.state} -> ${move.to}`)

  if (job.state === 'running' && move.to === 'queued') checkRequeue(job, move)
  else if (job.state === 'running' && move.to === 'failed') checkFinalFailure(job, move)
  else if (move.to === 'queued') checkManualRetry(move)
  else checkPlainMove(job, move)

  if (move.attempt > job.maxAttempts) {
    throw new Error(`move would exceed maxAttempts ${job.maxAttempts} with attempt ${move.attempt}`)
  }
}

/**
 * What `move` does to the job's run id. Pure. A job entering `running` starts a new run (`start`).
 * A job leaving `running` for `done`, `failed` or `queued` ends it (`end`): only the worker makes those
 * moves, once the run is over. Every other move keeps it (`keep`): a cancel does not stop the run, and
 * queueing a cancelled job again does not either.
 */
export function runEffect(job: Job, move: Move): 'start' | 'end' | 'keep' {
  if (move.to === 'running') return 'start'
  if (job.state === 'running' && move.to !== 'cancelled') return 'end'
  return 'keep'
}

function checkRequeue(job: Job, move: Move): void {
  if (move.from === 'running' && !move.failure) checkPlainMove(job, move)
  else checkRetry(job, move)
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
