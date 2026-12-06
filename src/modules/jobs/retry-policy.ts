import type { FailureKind, Job, RetryDecision } from './types'

const BASE_DELAY_MS = 30_000
const MAX_DELAY_MS = 900_000

/**
 * Decides what happens to a job after one failed attempt. Pure: the caller passes `now`.
 *
 * `job.attempt` is the number of failed attempts BEFORE this one. This failure is attempt
 * `job.attempt + 1`.
 * - `setup` and `agent` failures: `fail`. A setup failure is never retried; agent failures
 *   are handled by a later validation loop, not by backoff.
 * - `infra` failure with `job.attempt + 1 < job.maxAttempts`: `retry`, with
 *   `nextRunAt = now + min(BASE_DELAY_MS * 2 ** job.attempt, MAX_DELAY_MS)`.
 * - `infra` failure with no attempts left: `fail`.
 *
 * `attempt + 1 >= maxAttempts` (including `attempt` already above it, or `maxAttempts` of 0 or
 * less) is no attempts left. The job's `state` is not checked, and `kind` is the only failure
 * input (no reason). Always returns a new `Date`. A negative or non-integer `job.attempt`, or an
 * invalid `now`, is a caller bug and is not handled.
 *
 * Constants, named at the top of the file: BASE_DELAY_MS = 30_000, MAX_DELAY_MS = 900_000 (15 minutes).
 */
export function decideRetry(job: Job, kind: FailureKind, now: Date): RetryDecision {
  const attemptsLeft = job.attempt + 1 < job.maxAttempts
  if (kind !== 'infra' || !attemptsLeft) return { action: 'fail' }
  const delayMs = Math.min(BASE_DELAY_MS * 2 ** job.attempt, MAX_DELAY_MS)
  return { action: 'retry', nextRunAt: new Date(now.getTime() + delayMs) }
}
