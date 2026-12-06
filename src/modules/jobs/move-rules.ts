import { canTransition } from './transitions'
import type { Job, JobState, Move } from './types'

type FieldRules = {
  failure: 'infra' | 'any' | 'none'
  attempt: number
  nextRunAt: 'set' | 'null'
}

function rulesFor(job: Job, to: JobState): FieldRules {
  if (job.state === 'running' && to === 'queued') {
    return { failure: 'infra', attempt: job.attempt + 1, nextRunAt: 'set' }
  }
  if (job.state === 'running' && to === 'failed') {
    return { failure: 'any', attempt: job.attempt + 1, nextRunAt: 'null' }
  }
  if (to === 'queued') {
    return { failure: 'none', attempt: 0, nextRunAt: 'null' }
  }
  return { failure: 'none', attempt: job.attempt, nextRunAt: 'null' }
}

function checkFailure(label: string, rules: FieldRules, move: Move): void {
  if (rules.failure === 'none' && move.failure) throw new Error(`${label} must not carry a failure`)
  if (rules.failure !== 'none' && !move.failure) throw new Error(`${label} needs a failure`)
  if (rules.failure === 'infra' && move.failure?.kind !== 'infra') {
    throw new Error(`${label} is a retry: only an infra failure is retried, got ${move.failure?.kind}`)
  }
}

function checkNextRunAt(label: string, rules: FieldRules, move: Move): void {
  if (rules.nextRunAt === 'set' && !move.nextRunAt) throw new Error(`${label} needs a nextRunAt`)
  if (rules.nextRunAt === 'null' && move.nextRunAt) throw new Error(`${label} must not carry a nextRunAt`)
}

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
export function checkMove(job: Job, move: Move): void {
  const label = `${job.state} -> ${move.to}`
  if (!canTransition(job.state, move.to)) throw new Error(`illegal move ${label}`)

  const rules = rulesFor(job, move.to)
  checkFailure(label, rules, move)
  if (move.attempt !== rules.attempt) {
    throw new Error(`${label} needs attempt ${rules.attempt}, got ${move.attempt}`)
  }
  checkNextRunAt(label, rules, move)
  if (move.attempt > job.maxAttempts) {
    throw new Error(`${label} would exceed maxAttempts ${job.maxAttempts} with attempt ${move.attempt}`)
  }
}
