import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createJob, findKnownTrackerIds, moveJob } from '../../src/modules/jobs'
import { jobEvents, jobs, workItems } from '../../src/modules/jobs/schema'
import type { Db } from '../../src/platform/db'
import type { WorkItem } from '../../src/modules/jobs'
import { openCleanTestDb } from './test-db'

const NOW = new Date('2026-12-27T09:00:00Z')
const FAILED = { kind: 'agent' as const, reason: 'agent exited without an answer' }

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

function ticket(trackerId: string, ticketKey = 'TST-1'): WorkItem {
  return {
    source: 'linear',
    trackerId,
    ticketKey,
    title: 'Add pagination',
    body: 'Body',
    url: `https://example.com/${ticketKey}`,
  }
}

async function finishedJob(trackerId: string, state: 'done' | 'failed' | 'cancelled') {
  const job = await createJob(db, ticket(trackerId), 3, NOW)
  await moveJob(db, job!.id, { to: 'running', attempt: 0, nextRunAt: null }, NOW)
  if (state === 'done') return moveJob(db, job!.id, { to: 'done', attempt: 0, nextRunAt: null }, NOW)
  if (state === 'failed')
    return moveJob(db, job!.id, { to: 'failed', attempt: 1, nextRunAt: null, failure: FAILED }, NOW)
  return moveJob(db, job!.id, { to: 'cancelled', attempt: 0, nextRunAt: null }, NOW)
}

describe('findKnownTrackerIds', () => {
  it('findKnownTrackerIds returns only the ids that have a job', async () => {
    await createJob(db, ticket('ext-known'), 3, NOW)

    const known = await findKnownTrackerIds(db, 'linear', ['ext-known', 'ext-unknown'])

    expect(known).toEqual(new Set(['ext-known']))
  })

  it('findKnownTrackerIds returns an empty set when no id has a job', async () => {
    await createJob(db, ticket('ext-someone-else'), 3, NOW)

    expect(await findKnownTrackerIds(db, 'linear', ['ext-unknown-1', 'ext-unknown-2'])).toEqual(new Set())
  })

  it('findKnownTrackerIds counts a work item with no job as unknown', async () => {
    await db.insert(workItems).values(ticket('ext-no-job'))

    expect(await findKnownTrackerIds(db, 'linear', ['ext-no-job'])).toEqual(new Set())
  })

  it('findKnownTrackerIds counts a job in any finished state as known', async () => {
    await finishedJob('ext-done', 'done')
    await finishedJob('ext-failed', 'failed')
    await finishedJob('ext-cancelled', 'cancelled')

    expect(await findKnownTrackerIds(db, 'linear', ['ext-done', 'ext-failed', 'ext-cancelled'])).toEqual(
      new Set(['ext-done', 'ext-failed', 'ext-cancelled']),
    )
  })

  it('findKnownTrackerIds matches the source as well as the tracker id', async () => {
    // The schema stores `source` as text; only `linear` is wired today.
    const [other] = await db
      .insert(workItems)
      .values({ ...ticket('ext-other-source'), source: 'other' })
      .returning()
    await db.insert(jobs).values({ workItemId: other!.id, state: 'queued', maxAttempts: 3 })

    expect(await findKnownTrackerIds(db, 'linear', ['ext-other-source'])).toEqual(new Set())
  })

  it('findKnownTrackerIds returns a known id once when the input repeats it', async () => {
    await createJob(db, ticket('ext-dup'), 3, NOW)

    const known = await findKnownTrackerIds(db, 'linear', ['ext-dup', 'ext-dup', 'ext-dup'])

    expect(known).toEqual(new Set(['ext-dup']))
    expect(known.size).toBe(1)
  })

  it('findKnownTrackerIds returns an empty set without querying for an empty list', async () => {
    const refusingDb = {
      select: () => {
        throw new Error('findKnownTrackerIds queried for an empty list')
      },
    } as unknown as Db

    await expect(findKnownTrackerIds(refusingDb, 'linear', [])).resolves.toEqual(new Set())
  })
})
