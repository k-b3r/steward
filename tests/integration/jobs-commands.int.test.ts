import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  cancelMove,
  claimNextJob,
  createJob,
  findJobsByTicketKey,
  getJob,
  listJobs,
  manualRetryMove,
  moveJob,
  successMove,
  updateJob,
} from '../../src/modules/jobs'
import { jobEvents, jobs, workItems } from '../../src/modules/jobs/schema'
import type { Db } from '../../src/platform/db'
import { openCleanTestDb } from './test-db'

const NOW = new Date('2026-11-21T09:00:00Z')
const ROUNDS = 10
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

let tracker = 0
async function newJob(ticketKey: string, minute = 0) {
  const item = { source: 'linear' as const, trackerId: `ext-${++tracker}`, ticketKey, title: 't', body: 'b' }
  const job = (await createJob(db, { ...item, url: 'https://example.com/x' }, 3, NOW))!
  await db
    .update(jobs)
    .set({ createdAt: new Date(NOW.getTime() + minute * 60_000) })
    .where(eq(jobs.id, job.id))
  return job
}
const eventCount = async (id: string) => (await db.select().from(jobEvents).where(eq(jobEvents.jobId, id))).length

describe('findJobsByTicketKey', () => {
  it('findJobsByTicketKey matches the ticket key in any letter case', async () => {
    const job = await newJob('TST-1')
    await newJob('TST-12')

    expect((await findJobsByTicketKey(db, 'tst-1')).map((found) => found.id)).toEqual([job.id])
    expect(await findJobsByTicketKey(db, 'TST-2')).toEqual([])
  })

  it('findJobsByTicketKey returns every job that has the key, oldest first', async () => {
    const newer = await newJob('TST-3', 2)
    const older = await newJob('TST-3', 1)

    expect((await findJobsByTicketKey(db, 'TST-3')).map((found) => found.id)).toEqual([older.id, newer.id])
  })
})

describe('listJobs', () => {
  it('listJobs returns every job in any state, oldest first', async () => {
    const second = await newJob('TST-2', 2)
    const first = await newJob('TST-1', 1)
    await moveJob(db, second.id, { to: 'cancelled', attempt: 0, nextRunAt: null }, NOW)

    expect((await listJobs(db)).map((job) => [job.id, job.state])).toEqual([
      [first.id, 'queued'],
      [second.id, 'cancelled'],
    ])
  })

  it('listJobs returns an empty list when there is no job', async () => {
    expect(await listJobs(db)).toEqual([])
  })
})

describe('updateJob', () => {
  it('updateJob makes the move its decision names, and nothing when the decision is null', async () => {
    const job = await newJob('TST-4')

    const first = await updateJob(db, job.id, cancelMove, NOW)
    const again = await updateJob(db, job.id, cancelMove, NOW)

    expect([first.moved, first.job.state]).toEqual([true, 'cancelled'])
    expect([again.moved, again.job.state]).toEqual([false, 'cancelled'])
    expect(await eventCount(job.id)).toBe(2)
  })

  it('updateJob throws for an id that has no job', async () => {
    await expect(updateJob(db, '00000000-0000-4000-8000-000000000000', cancelMove, NOW)).rejects.toThrow(/no job/)
  })

  it('two cancels at once write one cancel', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const job = await newJob(`TST-5-${round}`)

      const results = await Promise.all([
        updateJob(db, job.id, cancelMove, NOW),
        updateJob(db, job.id, cancelMove, NOW),
      ])

      expect(results.map((result) => result.moved).sort()).toEqual([false, true])
      expect(await eventCount(job.id)).toBe(2)
    }
  })

  it('a cancel at the moment a run finishes leaves one of the two, never both', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      await newJob(`TST-6-${round}`)
      const running = (await claimNextJob(db, NOW))!

      const [finish, cancel] = await Promise.allSettled([
        moveJob(db, running.id, successMove(running), NOW),
        updateJob(db, running.id, cancelMove, NOW),
      ])

      const stored = (await getJob(db, running.id))!
      const cancelled = cancel.status === 'fulfilled' && cancel.value.moved
      expect(finish.status).toBe(cancelled ? 'rejected' : 'fulfilled')
      expect(stored.state).toBe(cancelled ? 'cancelled' : 'done')
      expect(await eventCount(running.id)).toBe(3)
    }
  })

  it('a cancel at the moment a worker claims the job leaves it cancelled', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const job = await newJob(`TST-7-${round}`)

      const [, cancel] = await Promise.all([claimNextJob(db, NOW), updateJob(db, job.id, cancelMove, NOW)])

      expect(cancel.moved).toBe(true)
      expect((await getJob(db, job.id))?.state).toBe('cancelled')
    }
  })

  it('a retry at the moment of a second retry queues the job once, with attempt 0', async () => {
    const job = await newJob('TST-8')
    await moveJob(db, job.id, { to: 'running', attempt: 0, nextRunAt: null }, NOW)
    const failure = { kind: 'setup' as const, reason: 'no key' }
    await moveJob(db, job.id, { to: 'failed', attempt: 1, nextRunAt: null, failure }, NOW)

    const results = await Promise.all([
      updateJob(db, job.id, manualRetryMove, NOW),
      updateJob(db, job.id, manualRetryMove, NOW),
    ])

    expect(results.map((result) => result.moved).sort()).toEqual([false, true])
    expect(await getJob(db, job.id)).toMatchObject({ state: 'queued', attempt: 0, nextRunAt: null })
    expect(await eventCount(job.id)).toBe(4)
  })
})
