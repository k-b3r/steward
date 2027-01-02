import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { asc, eq } from 'drizzle-orm'
import { claimNextJob, createJob, getJob, moveJob } from '../../src/modules/jobs'
import type { Job } from '../../src/modules/jobs'
import { jobEvents, jobs, workItems } from '../../src/modules/jobs/schema'
import type { Db } from '../../src/platform/db'
import { openCleanTestDb } from './test-db'

const CREATED = new Date('2026-11-21T09:00:00Z')
const NOW = new Date('2026-11-21T10:00:00Z')

let db: Db
let close: () => Promise<void>
let ticket = 0

beforeAll(async () => {
  ;({ db, close } = await openCleanTestDb())
})
afterAll(async () => {
  await close()
})
// Every test starts with an empty queue: a claim takes any due job, not only this test's.
beforeEach(async () => {
  await db.delete(jobEvents)
  await db.delete(jobs)
  await db.delete(workItems)
})

/** Creates a queued job and sets its created_at, so the pickup order does not depend on the clock. */
async function queuedJob(minutesAfterStart: number): Promise<Job> {
  ticket += 1
  const created = await createJob(
    db,
    {
      source: 'linear',
      trackerId: `ext-claim-${ticket}`,
      ticketKey: `TST-${ticket}`,
      title: 'Add pagination',
      body: 'Body',
      url: `https://example.com/TST-${ticket}`,
    },
    3,
    CREATED,
  )
  const createdAt = new Date(CREATED.getTime() + minutesAfterStart * 60_000)
  await db.update(jobs).set({ createdAt }).where(eq(jobs.id, created!.id))
  return created!
}

/** Moves a queued job through one failed run and back to queued, due at `dueAt`. */
async function retriedJob(minutesAfterStart: number, dueAt: Date): Promise<Job> {
  const job = await queuedJob(minutesAfterStart)
  await moveJob(db, job.id, { to: 'running', attempt: 0, nextRunAt: null }, CREATED)
  return moveJob(
    db,
    job.id,
    { to: 'queued', attempt: 1, nextRunAt: dueAt, failure: { kind: 'infra', reason: 'out of memory' } },
    CREATED,
  )
}

describe('claimNextJob', () => {
  it('claimNextJob moves the oldest due job to running and returns it', async () => {
    const newer = await queuedJob(20)
    const oldest = await queuedJob(10)
    const newest = await queuedJob(30)

    const claimed = await claimNextJob(db, NOW)

    expect(claimed).toEqual({ ...oldest, state: 'running', runId: expect.any(String) })
    expect(await getJob(db, oldest.id)).toEqual(claimed)
    expect((await getJob(db, newer.id))?.state).toBe('queued')
    expect((await getJob(db, newest.id))?.state).toBe('queued')
  })

  it('claimNextJob gives each claim of a job a new run id', async () => {
    const job = await queuedJob(0)
    const first = (await claimNextJob(db, NOW))!
    await moveJob(db, job.id, { from: 'running', to: 'queued', attempt: 0, nextRunAt: null }, NOW)

    const second = (await claimNextJob(db, NOW))!

    expect(first.runId).toEqual(expect.any(String))
    expect(second.runId).toEqual(expect.any(String))
    expect(second.runId).not.toBe(first.runId)
  })

  it('claimNextJob writes the queued to running event with the claim time', async () => {
    const job = await queuedJob(0)

    await claimNextJob(db, NOW)

    const events = await db.select().from(jobEvents).where(eq(jobEvents.jobId, job.id)).orderBy(asc(jobEvents.at))
    expect(events).toHaveLength(2)
    expect(events[1]).toMatchObject({ fromState: 'queued', toState: 'running', at: NOW, failureKind: null })
  })

  it('claimNextJob returns null when no job is queued', async () => {
    const job = await queuedJob(0)
    await moveJob(db, job.id, { to: 'running', attempt: 0, nextRunAt: null }, CREATED)

    expect(await claimNextJob(db, NOW)).toBeNull()
  })

  it('claimNextJob skips a job whose nextRunAt is still in the future', async () => {
    const later = new Date(NOW.getTime() + 60_000)
    const waiting = await retriedJob(0, later)

    expect(await claimNextJob(db, NOW)).toBeNull()
    expect(await getJob(db, waiting.id)).toEqual(waiting)
  })

  it('claimNextJob takes a job whose nextRunAt is exactly now, and clears it', async () => {
    const job = await retriedJob(0, NOW)

    const claimed = await claimNextJob(db, NOW)

    expect(claimed).toMatchObject({ id: job.id, state: 'running', attempt: 1, nextRunAt: null })
    expect((await getJob(db, job.id))?.nextRunAt).toBeNull()
  })

  it('claimNextJob gives a retried job its original place once it is due', async () => {
    const retried = await retriedJob(0, new Date(NOW.getTime() - 60_000))
    await queuedJob(10)

    expect((await claimNextJob(db, NOW))?.id).toBe(retried.id)
  })

  it('claimNextJob passes over a not-yet-due old job for a due newer one', async () => {
    await retriedJob(0, new Date(NOW.getTime() + 60_000))
    const due = await queuedJob(10)

    expect((await claimNextJob(db, NOW))?.id).toBe(due.id)
  })

  it('claimNextJob skips a job another transaction has locked, instead of waiting for it', async () => {
    const locked = await queuedJob(0)
    const next = await queuedJob(10)

    const claimed = await db.transaction(async (tx) => {
      await tx.select().from(jobs).where(eq(jobs.id, locked.id)).for('update')
      // Runs on another connection while `locked` is held above. Without SKIP LOCKED it would wait for the lock.
      return claimNextJob(db, NOW)
    })

    expect(claimed?.id).toBe(next.id)
    expect((await getJob(db, locked.id))?.state).toBe('queued')
  }, 5_000)

  it('claimNextJob gives one job to one of two concurrent callers and null to the other', async () => {
    const only = await queuedJob(0)

    const results = await Promise.all([claimNextJob(db, NOW), claimNextJob(db, NOW)])

    expect(results.filter((r) => r !== null).map((r) => r.id)).toEqual([only.id])
    expect(await db.select().from(jobEvents).where(eq(jobEvents.jobId, only.id))).toHaveLength(2)
  })
})
