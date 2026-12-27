import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { countOpenJobs } from '../../src/modules/jobs'
import type { JobState } from '../../src/modules/jobs'
import { jobEvents, jobs, workItems } from '../../src/modules/jobs/schema'
import type { Db } from '../../src/platform/db'
import { openCleanTestDb } from './test-db'

const NOW = new Date('2026-12-27T09:00:00Z')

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

let nextTicket = 0
async function storeJob(state: JobState): Promise<void> {
  nextTicket += 1
  const [item] = await db
    .insert(workItems)
    .values({
      source: 'linear',
      trackerId: `ext-open-${nextTicket}`,
      ticketKey: `TST-${nextTicket}`,
      title: 'Add pagination',
      body: 'Body',
      url: `https://example.com/TST-${nextTicket}`,
    })
    .returning()
  await db.insert(jobs).values({ workItemId: item!.id, state, maxAttempts: 3, createdAt: NOW })
}

describe('countOpenJobs', () => {
  it('countOpenJobs returns 0 for an empty database', async () => {
    expect(await countOpenJobs(db)).toBe(0)
  })

  it.each(['queued', 'running'] as const)('countOpenJobs counts a %s job as open', async (state) => {
    await storeJob(state)

    expect(await countOpenJobs(db)).toBe(1)
  })

  it.each(['done', 'failed', 'cancelled'] as const)('countOpenJobs does not count a %s job as open', async (state) => {
    await storeJob(state)

    expect(await countOpenJobs(db)).toBe(0)
  })

  it('countOpenJobs counts queued and running jobs together and ignores finished ones', async () => {
    await storeJob('queued')
    await storeJob('running')
    await storeJob('done')
    await storeJob('failed')
    await storeJob('cancelled')

    expect(await countOpenJobs(db)).toBe(2)
  })
})
