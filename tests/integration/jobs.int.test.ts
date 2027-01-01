import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { asc, count, eq } from 'drizzle-orm'
import { createJob, getJob, moveJob } from '../../src/modules/jobs'
import { jobEvents, jobs, workItems } from '../../src/modules/jobs/schema'
import type { Job, WorkItem } from '../../src/modules/jobs'
import type { Db } from '../../src/platform/db'
import { openCleanTestDb } from './test-db'

const NOW = new Date('2026-11-21T09:00:00Z')
const WORK_ITEM: WorkItem = {
  source: 'linear',
  trackerId: 'ext-1',
  ticketKey: 'TST-1',
  title: 'Add pagination',
  body: 'Body',
  url: 'https://example.com/TST-1',
}

let db: Db
let close: () => Promise<void>

beforeAll(async () => {
  ;({ db, close } = await openCleanTestDb())
})
afterAll(async () => {
  await close()
})

describe('createJob', () => {
  it('createJob stores the work item, a queued job with attempt 0, and the creation event', async () => {
    const job = await createJob(db, WORK_ITEM, 3, NOW)

    expect(job).toMatchObject({ workItem: WORK_ITEM, state: 'queued', attempt: 0, maxAttempts: 3, nextRunAt: null })
    const events = await db.select().from(jobEvents).where(eq(jobEvents.jobId, job!.id))
    expect(events).toEqual([
      expect.objectContaining({ fromState: null, toState: 'queued', at: NOW, failureKind: null, failureReason: null }),
    ])
  })

  it('createJob returns null and writes nothing for a ticket that already has a job', async () => {
    const before = await db.select({ n: count() }).from(workItems)
    const eventsBefore = await db.select({ n: count() }).from(jobEvents)

    const again = await createJob(db, WORK_ITEM, 3, NOW)

    expect(again).toBeNull()
    expect(await db.select({ n: count() }).from(workItems)).toEqual(before)
    expect(await db.select({ n: count() }).from(jobs)).toEqual([{ n: 1 }])
    expect(await db.select({ n: count() }).from(jobEvents)).toEqual(eventsBefore)
  })
})

describe('createJob for a work item that exists without a job', () => {
  it('createJob gives the ticket its job and keeps the stored work item unchanged', async () => {
    const [stored] = await db
      .insert(workItems)
      .values({ ...WORK_ITEM, trackerId: 'ext-orphan', title: 'Title as first stored' })
      .returning()

    const job = await createJob(db, { ...WORK_ITEM, trackerId: 'ext-orphan', title: 'Title from a later poll' }, 3, NOW)

    expect(job).toMatchObject({ state: 'queued', attempt: 0, workItem: { title: 'Title as first stored' } })
    expect(await db.select({ n: count() }).from(workItems).where(eq(workItems.id, stored!.id))).toEqual([{ n: 1 }])
    expect(await db.select().from(jobs).where(eq(jobs.workItemId, stored!.id))).toHaveLength(1)
    const events = await db.select().from(jobEvents).where(eq(jobEvents.jobId, job!.id))
    expect(events).toEqual([expect.objectContaining({ fromState: null, toState: 'queued', at: NOW })])
  })

  it('createJob returns null for a second call on that ticket and adds no second job', async () => {
    const item = { ...WORK_ITEM, trackerId: 'ext-orphan-twice' }
    await db.insert(workItems).values(item)
    await createJob(db, item, 3, NOW)

    expect(await createJob(db, item, 3, NOW)).toBeNull()

    const stored = await db.select().from(workItems).where(eq(workItems.trackerId, item.trackerId))
    expect(await db.select().from(jobs).where(eq(jobs.workItemId, stored[0]!.id))).toHaveLength(1)
  })

  it('createJob gives exactly one job when two calls race on a ticket that has a work item and no job', async () => {
    const item = { ...WORK_ITEM, trackerId: 'ext-orphan-race' }
    await db.insert(workItems).values(item)

    const results = await Promise.all([createJob(db, item, 3, NOW), createJob(db, item, 3, NOW)])

    expect(results.filter((r) => r !== null)).toHaveLength(1)
    const stored = await db.select().from(workItems).where(eq(workItems.trackerId, item.trackerId))
    const rows = await db.select().from(jobs).where(eq(jobs.workItemId, stored[0]!.id))
    expect(rows).toHaveLength(1)
    expect(await db.select().from(jobEvents).where(eq(jobEvents.jobId, rows[0]!.id))).toHaveLength(1)
  })
})

describe('getJob', () => {
  it('getJob returns the stored job with its work item', async () => {
    const created = await createJob(db, { ...WORK_ITEM, trackerId: 'ext-get' }, 3, NOW)

    expect(await getJob(db, created!.id)).toEqual(created)
  })

  it('getJob returns null for an id that has no job', async () => {
    expect(await getJob(db, '00000000-0000-4000-8000-000000000000')).toBeNull()
  })
})

let nextTicket = 0
async function newJob(maxAttempts = 3): Promise<Job> {
  nextTicket += 1
  const job = await createJob(db, { ...WORK_ITEM, trackerId: `ext-move-${nextTicket}` }, maxAttempts, NOW)
  return job!
}

async function eventsOf(jobId: string) {
  return db
    .select()
    .from(jobEvents)
    .where(eq(jobEvents.jobId, jobId))
    .orderBy(asc(jobEvents.at), asc(jobEvents.toState))
}

const LATER = new Date('2026-11-21T09:00:30Z')
const OOM = { kind: 'infra' as const, reason: 'container exited with code 137' }

describe('moveJob', () => {
  it('moveJob changes the state and writes one event with the old and new state', async () => {
    const job = await newJob()

    const moved = await moveJob(db, job.id, { to: 'running', attempt: 0, nextRunAt: null }, LATER)

    expect(moved).toEqual({ ...job, state: 'running', runId: expect.any(String) })
    expect(await getJob(db, job.id)).toEqual(moved)
    const events = await eventsOf(job.id)
    expect(events).toHaveLength(2)
    expect(events[1]).toMatchObject({
      fromState: 'queued',
      toState: 'running',
      at: LATER,
      failureKind: null,
      failureReason: null,
    })
  })

  it('moveJob stores an automatic retry with its attempt, nextRunAt and failure', async () => {
    const job = await newJob()
    await moveJob(db, job.id, { to: 'running', attempt: 0, nextRunAt: null }, NOW)
    const retryAt = new Date('2026-11-21T09:01:00Z')

    const moved = await moveJob(db, job.id, { to: 'queued', attempt: 1, nextRunAt: retryAt, failure: OOM }, LATER)

    expect(moved).toMatchObject({ state: 'queued', attempt: 1, nextRunAt: retryAt })
    const events = await eventsOf(job.id)
    expect(events.at(-1)).toMatchObject({
      fromState: 'running',
      toState: 'queued',
      failureKind: 'infra',
      failureReason: OOM.reason,
    })
  })

  it('moveJob drops the run id once the run is over, and keeps it through a cancel and a retry', async () => {
    const ends = [
      { to: 'done' as const, attempt: 0, nextRunAt: null },
      { to: 'failed' as const, attempt: 1, nextRunAt: null, failure: OOM },
      { to: 'queued' as const, attempt: 1, nextRunAt: LATER, failure: OOM },
    ]
    for (const end of ends) {
      const over = await newJob()
      await moveJob(db, over.id, { to: 'running', attempt: 0, nextRunAt: null }, NOW)
      expect((await moveJob(db, over.id, end, LATER)).runId).toBeNull()
      expect((await getJob(db, over.id))?.runId).toBeNull()
    }

    const cancelled = await newJob()
    const running = await moveJob(db, cancelled.id, { to: 'running', attempt: 0, nextRunAt: null }, NOW)
    const after = await moveJob(db, cancelled.id, { to: 'cancelled', attempt: 0, nextRunAt: null }, LATER)
    const retried = await moveJob(db, cancelled.id, { to: 'queued', attempt: 0, nextRunAt: null }, LATER)

    expect(running.runId).toEqual(expect.any(String))
    expect([after.runId, retried.runId]).toEqual([running.runId, running.runId])
    expect((await getJob(db, cancelled.id))?.runId).toBe(running.runId)
  })

  it('moveJob resets attempt and clears nextRunAt on a manual retry', async () => {
    const job = await newJob(1)
    await moveJob(db, job.id, { to: 'running', attempt: 0, nextRunAt: null }, NOW)
    await moveJob(db, job.id, { to: 'failed', attempt: 1, nextRunAt: null, failure: OOM }, NOW)

    const moved = await moveJob(db, job.id, { to: 'queued', attempt: 0, nextRunAt: null }, LATER)

    expect(moved).toMatchObject({ state: 'queued', attempt: 0, nextRunAt: null })
  })

  it('moveJob writes nothing when checkMove rejects the move', async () => {
    const job = await newJob()
    const before = await eventsOf(job.id)

    await expect(moveJob(db, job.id, { to: 'done', attempt: 0, nextRunAt: null }, LATER)).rejects.toThrow(
      /illegal move queued -> done/,
    )

    expect(await getJob(db, job.id)).toEqual(job)
    expect(await eventsOf(job.id)).toEqual(before)
  })

  it('moveJob throws for an id that has no job', async () => {
    await expect(
      moveJob(db, '00000000-0000-4000-8000-000000000000', { to: 'running', attempt: 0, nextRunAt: null }, LATER),
    ).rejects.toThrow(/no job/)
  })

  it('moveJob lets exactly one of two concurrent moves on the same job win', async () => {
    const job = await newJob()
    const move = { to: 'running' as const, attempt: 0, nextRunAt: null }

    const results = await Promise.allSettled([moveJob(db, job.id, move, LATER), moveJob(db, job.id, move, LATER)])

    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(await eventsOf(job.id)).toHaveLength(2)
    expect((await getJob(db, job.id))?.state).toBe('running')
  })
})
