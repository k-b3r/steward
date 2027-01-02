import { and, asc, count, eq, inArray, isNotNull, isNull, lte, ne, or, sql } from 'drizzle-orm'
import type { Db } from '../../platform/db'
import { checkMove, runEffect } from './move-rules'
import { toJob } from './row-mapper'
import { jobEvents, jobs, workItems } from './schema'
import type { Job, Move, Source, WorkItem } from './types'

/**
 * Gives a ticket its job: finds or inserts the work item, then inserts a job in state `queued`
 * with `attempt` 0 and `nextRunAt` null, and its first event (`from` null, `to` queued), in one
 * transaction. `id` comes from the database.
 *
 * A work item that already exists (same `source` and `trackerId`) is reused as stored: its
 * fields are not updated from `workItem`. This covers a work item that has no job yet.
 *
 * Returns null, and writes no job and no event, when that work item already has a job. Two
 * concurrent calls on one ticket give exactly one job and one null.
 */
export function createJob(db: Db, workItem: WorkItem, maxAttempts: number, now: Date): Promise<Job | null> {
  return db.transaction(async (tx) => {
    const item = await findOrInsertWorkItem(tx, workItem)
    const [job] = await tx
      .insert(jobs)
      .values({ workItemId: item.id, state: 'queued', maxAttempts })
      .onConflictDoNothing({ target: jobs.workItemId })
      .returning()
    if (!job) return null
    await tx.insert(jobEvents).values({ jobId: job.id, fromState: null, toState: 'queued', at: now })
    // Both rows have an `id`; the job's comes last so it wins, as `Job.id` is the job's.
    return toJob({ ...item, ...job })
  })
}

/** A concurrent insert of the same ticket makes `DO NOTHING` return no row, so read the winner's. */
async function findOrInsertWorkItem(tx: Tx, workItem: WorkItem) {
  const [inserted] = await tx.insert(workItems).values(workItem).onConflictDoNothing().returning()
  if (inserted) return inserted
  const [existing] = await tx
    .select()
    .from(workItems)
    .where(and(eq(workItems.source, workItem.source), eq(workItems.trackerId, workItem.trackerId)))
  if (!existing) throw new Error(`work item ${workItem.source}/${workItem.trackerId} vanished during createJob`)
  return existing
}

/** The job columns joined to their work item, in the flat shape `toJob` takes. */
function selectJobRows(db: Pick<Db, 'select'>) {
  return db
    .select({
      id: jobs.id,
      source: workItems.source,
      trackerId: workItems.trackerId,
      ticketKey: workItems.ticketKey,
      title: workItems.title,
      body: workItems.body,
      url: workItems.url,
      state: jobs.state,
      attempt: jobs.attempt,
      maxAttempts: jobs.maxAttempts,
      nextRunAt: jobs.nextRunAt,
      runId: jobs.runId,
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
 * Returns the jobs whose ticket key is `ticketKey`, in any letter case, oldest first: usually one or
 * none. The key is a label that changes when a ticket moves team, so two jobs can share it.
 */
export async function findJobsByTicketKey(db: Db, ticketKey: string): Promise<Job[]> {
  const rows = await selectJobRows(db)
    .where(eq(sql`upper(${workItems.ticketKey})`, ticketKey.toUpperCase()))
    .orderBy(asc(jobs.createdAt), asc(jobs.id))
  return rows.map(toJob)
}

/** Returns every job in any state, oldest `created_at` first. */
export async function listJobs(db: Db): Promise<Job[]> {
  const rows = await selectJobRows(db).orderBy(asc(jobs.createdAt), asc(jobs.id))
  return rows.map(toJob)
}

/** Returns every job in `running`, oldest `created_at` first. */
export async function listRunningJobs(db: Db): Promise<Job[]> {
  const rows = await selectJobRows(db).where(eq(jobs.state, 'running')).orderBy(asc(jobs.createdAt), asc(jobs.id))
  return rows.map(toJob)
}

/**
 * Returns every job that is not `running` and still carries a run id: a run that was cancelled and is
 * not confirmed stopped. Oldest `created_at` first.
 */
export async function listLeftoverRuns(db: Db): Promise<Job[]> {
  const rows = await selectJobRows(db)
    .where(and(ne(jobs.state, 'running'), isNotNull(jobs.runId)))
    .orderBy(asc(jobs.createdAt), asc(jobs.id))
  return rows.map(toJob)
}

/** True while the job is still `running` on the run `job` was read with. */
export async function isRunCurrent(db: Db, job: Job): Promise<boolean> {
  const sameRun = job.runId ? eq(jobs.runId, job.runId) : isNull(jobs.runId)
  const rows = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.id, job.id), eq(jobs.state, 'running'), sameRun))
  return rows.length > 0
}

/**
 * Records that the run `job.runId` names is gone, so the job may be claimed again. Call it only once
 * nothing of that run is left. Does nothing when the job is on another run, is `running`, or `job`
 * names no run. Not a state change, so it writes no event, and it is safe to repeat.
 */
export async function releaseRun(db: Db, job: Job): Promise<void> {
  if (!job.runId) return
  await db
    .update(jobs)
    .set({ runId: null })
    .where(and(eq(jobs.id, job.id), eq(jobs.runId, job.runId), ne(jobs.state, 'running')))
}

/**
 * Returns how many jobs are open, which means their state is `queued` or `running`. Jobs in
 * `done`, `failed` or `cancelled` are not open. Returns 0 when no job is open.
 */
export async function countOpenJobs(db: Db): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(jobs)
    .where(inArray(jobs.state, ['queued', 'running']))
  return row?.n ?? 0
}

/**
 * Returns the ids from `trackerIds` that already have a job for `source`, in any state. A work
 * item with no job is not known.
 *
 * `source` and `trackerId` must both match, and `source` matches exactly. Duplicate ids in
 * `trackerIds` appear once in the result. Returns an empty set, and runs no query, when
 * `trackerIds` is empty.
 */
export async function findKnownTrackerIds(db: Db, source: Source, trackerIds: readonly string[]): Promise<Set<string>> {
  if (trackerIds.length === 0) return new Set()
  const rows = await db
    .select({ trackerId: workItems.trackerId })
    .from(workItems)
    .innerJoin(jobs, eq(jobs.workItemId, workItems.id))
    .where(and(eq(workItems.source, source), inArray(workItems.trackerId, trackerIds)))
  return new Set(rows.map((row) => row.trackerId))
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
export async function moveJob(db: Db, id: string, move: Move, now: Date): Promise<Job> {
  return (await updateJob(db, id, () => move, now)).job
}

/**
 * Like `moveJob`, but `decide` picks the move from the job as it is, while the job row is locked, so no
 * other move can land between the decision and the write. When `decide` returns null nothing is written
 * and `moved` is false. `job` is the job as stored after.
 */
export function updateJob(
  db: Db,
  id: string,
  decide: (job: Job) => Move | null,
  now: Date,
): Promise<{ job: Job; moved: boolean }> {
  return db.transaction(async (tx) => {
    // `of: jobs` locks only the job row: the work item is not ours to hold.
    const [row] = await selectJobRows(tx).where(eq(jobs.id, id)).for('update', { of: jobs })
    if (!row) throw new Error(`no job ${id}`)
    const job = toJob(row)
    const move = decide(job)
    if (!move) return { job, moved: false }
    return { job: await applyMove(tx, job, move, now), moved: true }
  })
}

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]

/** What each effect of a move does to the `run_id` column. */
const RUN_ID_CHANGE = { start: { runId: sql`gen_random_uuid()` }, end: { runId: null }, keep: {} }

/** Checks the move, then writes the new state and its event. The caller holds the job's row lock. */
async function applyMove(tx: Tx, job: Job, move: Move, now: Date): Promise<Job> {
  checkMove(job, move)

  const [updated] = await tx
    .update(jobs)
    .set({ state: move.to, attempt: move.attempt, nextRunAt: move.nextRunAt, ...RUN_ID_CHANGE[runEffect(job, move)] })
    .where(and(eq(jobs.id, job.id), eq(jobs.state, job.state)))
    .returning({ runId: jobs.runId })
  if (!updated) throw new Error(`move ${job.state} -> ${move.to} matched no job row for ${job.id}`)

  await tx.insert(jobEvents).values({
    jobId: job.id,
    fromState: job.state,
    toState: move.to,
    at: now,
    failureKind: move.failure?.kind ?? null,
    failureReason: move.failure?.reason ?? null,
  })
  return { ...job, state: move.to, attempt: move.attempt, nextRunAt: move.nextRunAt, runId: updated.runId }
}

/**
 * Picks the next job to run and moves it to `running`, in one transaction, so a worker never
 * sees a job another worker already took.
 *
 * Due means `state` is `queued`, `nextRunAt` is null or not after `now`, and no earlier run is left to
 * stop (`runId` is null). Among due jobs, the one with the oldest `created_at` wins, so a retried job keeps its original place once its
 * backoff has passed. The row is locked with `FOR UPDATE SKIP LOCKED`: two concurrent calls
 * never wait on each other and never return the same job, and one of them gets the next due job
 * or null.
 *
 * The move is `queued -> running` with `attempt` unchanged, no failure and no `nextRunAt`,
 * written and logged like any other move (`moveJob`). It starts a new run, so the job gets a new `runId`.
 *
 * Returns the job as stored after the move, or null when no job is due.
 */
export function claimNextJob(db: Db, now: Date): Promise<Job | null> {
  return db.transaction(async (tx) => {
    const [row] = await selectJobRows(tx)
      .where(and(eq(jobs.state, 'queued'), isNull(jobs.runId), or(isNull(jobs.nextRunAt), lte(jobs.nextRunAt, now))))
      .orderBy(asc(jobs.createdAt), asc(jobs.id))
      .limit(1)
      .for('update', { of: jobs, skipLocked: true })
    if (!row) return null
    const job = toJob(row)
    return applyMove(tx, job, { to: 'running', attempt: job.attempt, nextRunAt: null }, now)
  })
}
