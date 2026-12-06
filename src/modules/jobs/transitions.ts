import type { JobState } from './types'

const LEGAL_MOVES: Record<JobState, readonly JobState[]> = {
  queued: ['running', 'cancelled'],
  running: ['done', 'queued', 'failed', 'cancelled'],
  failed: ['queued'],
  cancelled: ['queued'],
  done: [],
}

/**
 * True when a job may move from `from` to `to`. Pure.
 *
 * Legal moves, and no others:
 * - queued -> running, cancelled
 * - running -> done, queued (automatic retry after an infra failure), failed, cancelled
 * - failed -> queued (manual retry)
 * - cancelled -> queued (manual retry)
 * - done -> nothing (final)
 *
 * A move to the same state is never legal.
 */
export function canTransition(from: JobState, to: JobState): boolean {
  return LEGAL_MOVES[from].includes(to)
}
