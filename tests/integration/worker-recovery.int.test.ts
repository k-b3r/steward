import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { claimNextJob, createJob, listRunningJobs, type Job } from '../../src/modules/jobs'
import { jobEvents, jobs, workItems } from '../../src/modules/jobs/schema'
import type { Db } from '../../src/platform/db'
import { openCleanTestDb } from './test-db'

const NOW = new Date('2026-11-21T09:00:00Z')
let db: Db
let close: () => Promise<void>

beforeAll(async () => {
  ;({ db, close } = await openCleanTestDb())
})
afterAll(async () => {
  await close()
})
beforeEach(async () => {
  await db.delete(jobEvents)
  await db.delete(jobs)
  await db.delete(workItems)
})

/** Creates a job whose `created_at` is `minute` minutes after NOW, so the order does not depend on the clock. */
async function newJob(ticket: string, minute = 0, maxAttempts = 3): Promise<Job> {
  const item = { source: 'linear' as const, trackerId: ticket, ticketKey: ticket, title: 't', body: 'b' }
  const job = await createJob(db, { ...item, url: 'https://example.com/x' }, maxAttempts, NOW)
  const createdAt = new Date(NOW.getTime() + minute * 60_000)
  await db.update(jobs).set({ createdAt }).where(eq(jobs.id, job!.id))
  return job!
}

describe('listRunningJobs', () => {
  it('listRunningJobs returns every running job and no other, oldest first', async () => {
    await newJob('TST-1', 2)
    await newJob('TST-2', 1)
    await newJob('TST-3', 3)
    await claimNextJob(db, NOW)
    await claimNextJob(db, NOW)
    for (const [ticket, state] of Object.entries({ 'TST-4': 'done', 'TST-5': 'failed', 'TST-6': 'cancelled' })) {
      const ended = await newJob(ticket)
      await db.update(jobs).set({ state }).where(eq(jobs.id, ended.id))
    }

    const running = await listRunningJobs(db)

    expect(running.map((job) => [job.workItem.ticketKey, job.state])).toEqual([
      ['TST-2', 'running'],
      ['TST-1', 'running'],
    ])
  })
})
