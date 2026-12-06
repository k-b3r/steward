import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { count, eq } from 'drizzle-orm'
import { createJob, getJob } from '../../src/modules/jobs'
import { jobEvents, jobs, workItems } from '../../src/modules/jobs/schema'
import type { WorkItem } from '../../src/modules/jobs'
import type { Db } from '../../src/platform/db'
import { openCleanTestDb } from './test-db'

const NOW = new Date('2026-11-21T09:00:00Z')
const WORK_ITEM: WorkItem = {
  source: 'linear',
  externalId: 'ext-1',
  identifier: 'TST-1',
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

describe('getJob', () => {
  it('getJob returns the stored job with its work item', async () => {
    const created = await createJob(db, { ...WORK_ITEM, externalId: 'ext-get' }, 3, NOW)

    expect(await getJob(db, created!.id)).toEqual(created)
  })

  it('getJob returns null for an id that has no job', async () => {
    expect(await getJob(db, '00000000-0000-4000-8000-000000000000')).toBeNull()
  })
})
