import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { claimNextJob, createJob, getJob, moveJob, releaseRun, type Job } from '../../src/modules/jobs'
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

const newJob = async (ticket: string) => {
  const item = { source: 'linear' as const, trackerId: ticket, ticketKey: ticket, title: 't', body: 'b' }
  return (await createJob(db, { ...item, url: 'https://example.com/x' }, 3, NOW))!
}

const claim = async () => (await claimNextJob(db, NOW))!
const cancel = (job: Job) => moveJob(db, job.id, { to: 'cancelled', attempt: 0, nextRunAt: null }, NOW)
const retry = (job: Job) => moveJob(db, job.id, { to: 'queued', attempt: 0, nextRunAt: null }, NOW)

describe('a run left behind by a cancel', () => {
  it('claimNextJob takes no job whose earlier run is not confirmed stopped', async () => {
    const job = await newJob('TST-1')
    const first = await claim()
    await cancel(job)
    await retry(job)

    expect(await claimNextJob(db, NOW)).toBeNull()

    await releaseRun(db, first)
    const second = await claim()
    expect(second.id).toBe(job.id)
    expect(second.runId).not.toBe(first.runId)
  })

  it('releaseRun for an earlier run leaves the run the job is on now', async () => {
    const job = await newJob('TST-2')
    const first = await claim()
    await cancel(job)
    await releaseRun(db, first)
    await retry(job)
    const second = await claim()
    await cancel(job)

    await releaseRun(db, first)

    expect((await getJob(db, job.id))?.runId).toBe(second.runId)
  })

  it('releaseRun leaves a running job alone, since its run is not over', async () => {
    await newJob('TST-3')
    const running = await claim()

    await releaseRun(db, running)

    expect((await getJob(db, running.id))?.runId).toBe(running.runId)
  })
})
