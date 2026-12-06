import type { Job, Move } from './types'

/**
 * Checks a requested move against the job as it is now. Pure: returns nothing, and throws an
 * `Error` whose message names the broken rule when the move is not allowed.
 *
 * Throws when:
 * - `canTransition(job.state, move.to)` is false;
 * - the move has the wrong fields for its target (all four fields below are compared exactly):
 *   - `running -> queued` (automatic retry): `failure` set with kind `infra` (a `setup` or
 *     `agent` failure is never retried), `attempt` = `job.attempt + 1`, `nextRunAt` set.
 *   - `running -> failed`: `failure` set (any kind), `attempt` = `job.attempt + 1`, `nextRunAt` null.
 *   - `failed -> queued` and `cancelled -> queued` (manual retry): no `failure`, `attempt` 0,
 *     `nextRunAt` null.
 *   - every other legal move: no `failure`, `attempt` = `job.attempt`, `nextRunAt` null.
 * - `move.attempt` is greater than `job.maxAttempts`.
 *
 * The first broken rule found is the one reported, in the order above. `job.nextRunAt` is not
 * read: a move sets it fresh.
 */
export function checkMove(_job: Job, _move: Move): void {
  throw new Error('not implemented')
}
