import type { Db } from '../../platform/db'
import type { Job, Move, WorkItem } from './types'

/**
 * Inserts the work item (a new `work_items` row), then a job in state `queued` with `attempt` 0 and `nextRunAt` null, and its first event
 * (`from` null, `to` queued), in one transaction. `id` comes from the database.
 *
 * Returns null, and writes no work item, job or event, when a work item with the same `source`
 * and `externalId` already exists.
 */
export function createJob(_db: Db, _workItem: WorkItem, _maxAttempts: number, _now: Date): Promise<Job | null> {
  throw new Error('not implemented')
}

/** Returns the job with this `id`, or null when none exists. */
export function getJob(_db: Db, _id: string): Promise<Job | null> {
  throw new Error('not implemented')
}

/**
 * Moves a job as `move` says and writes the `JobEvent` in one transaction. Locks the job row first, so
 * two concurrent moves on one job run one after the other: the second sees the new state and
 * throws if its move is no longer legal, and writes no event.
 *
 * Does no retry decision: the caller calls `decideRetry` and passes the final state and its fields in `move`.
 * Throws, and writes nothing, when:
 * - no job has this `id`;
 * - `canTransition(job.state, move.to)` is false;
 * - `move` breaks the rules for its target state:
 *   - `running -> queued` (retry): `failure` set, `attempt` = job.attempt + 1, `nextRunAt` set.
 *   - `running -> failed`: `failure` set, `attempt` = job.attempt + 1, `nextRunAt` null.
 *   - `failed -> queued` and `cancelled -> queued` (manual retry): no `failure`, `attempt` 0,
 *     `nextRunAt` null.
 *   - every other move: no `failure`, `attempt` unchanged, `nextRunAt` null.
 * - `move.attempt` would exceed `maxAttempts`;
 * - the update matches no row.
 *
 * Returns the job as stored after the move.
 */
export function moveJob(_db: Db, _id: string, _move: Move, _now: Date): Promise<Job> {
  throw new Error('not implemented')
}
