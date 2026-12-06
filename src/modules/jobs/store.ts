import { eq } from 'drizzle-orm'
import type { Db } from '../../platform/db'
import { toJob } from './row-mapper'
import { jobEvents, jobs, workItems } from './schema'
import type { Job, Move, WorkItem } from './types'

/**
 * Inserts the work item (a new `work_items` row), then a job in state `queued` with `attempt` 0 and `nextRunAt` null, and its first event
 * (`from` null, `to` queued), in one transaction. `id` comes from the database.
 *
 * Returns null, and writes no work item, job or event, when a work item with the same `source`
 * and `externalId` already exists.
 */
export function createJob(db: Db, workItem: WorkItem, maxAttempts: number, now: Date): Promise<Job | null> {
  return db.transaction(async (tx) => {
    const [item] = await tx.insert(workItems).values(workItem).onConflictDoNothing().returning()
    if (!item) return null
    const [job] = await tx.insert(jobs).values({ workItemId: item.id, state: 'queued', maxAttempts }).returning()
    if (!job) throw new Error('job insert returned no row')
    await tx.insert(jobEvents).values({ jobId: job.id, fromState: null, toState: 'queued', at: now })
    // Both rows have an `id`; the job's comes last so it wins, as `Job.id` is the job's.
    return toJob({ ...item, ...job })
  })
}

/** The job columns joined to their work item, in the flat shape `toJob` takes. */
function selectJobRows(db: Pick<Db, 'select'>) {
  return db
    .select({
      id: jobs.id,
      source: workItems.source,
      externalId: workItems.externalId,
      identifier: workItems.identifier,
      title: workItems.title,
      body: workItems.body,
      url: workItems.url,
      state: jobs.state,
      attempt: jobs.attempt,
      maxAttempts: jobs.maxAttempts,
      nextRunAt: jobs.nextRunAt,
    })
    .from(jobs)
    .innerJoin(workItems, eq(jobs.workItemId, workItems.id))
}

/** Returns the job with this `id`, or null when none exists. */
export async function getJob(db: Db, id: string): Promise<Job | null> {
  const [row] = await selectJobRows(db).where(eq(jobs.id, id))
  return row ? toJob(row) : null
}

/**
 * Moves a job as `move` says and writes the `JobEvent` in one transaction. Locks the job row first, so
 * two concurrent moves on one job run one after the other: the second sees the new state and
 * throws if its move is no longer legal, and writes no event.
 *
 * Does no retry decision: the caller calls `decideRetry` and passes the final state and its
 * fields in `move`. `checkMove` decides whether the move is allowed.
 * Throws, and writes nothing, when:
 * - no job has this `id`;
 * - `checkMove(job, move)` throws;
 * - the update matches no row.
 *
 * Returns the job as stored after the move.
 */
export function moveJob(_db: Db, _id: string, _move: Move, _now: Date): Promise<Job> {
  throw new Error('not implemented')
}
