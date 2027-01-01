import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  claimNextJob,
  createJob,
  getJob,
  listLeftoverRuns,
  listRunningJobs,
  moveJob,
  releaseRun,
  type Job,
} from '../../src/modules/jobs'
import { jobEvents, jobs, workItems } from '../../src/modules/jobs/schema'
import type { Db } from '../../src/platform/db'
import { recover, type RecoveryDeps } from '../../src/workers/worker/recover'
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
async function newJob(ticket: string, minute = 0): Promise<Job> {
  const item = { source: 'linear' as const, trackerId: ticket, ticketKey: ticket, title: 't', body: 'b' }
  const job = await createJob(db, { ...item, url: 'https://example.com/x' }, 3, NOW)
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

const depsWith = (kill: RecoveryDeps['kill'] = () => Promise.resolve()): RecoveryDeps => ({
  listRunning: () => listRunningJobs(db),
  listLeftRuns: () => listLeftoverRuns(db),
  release: (job) => releaseRun(db, job),
  kill,
  move: (id, move, at) => moveJob(db, id, move, at),
  now: () => NOW,
  delay: () => new Promise(() => {}),
  log: () => {},
})
const live = () => new AbortController().signal

describe('recover against a real database', () => {
  it('recover queues a job left running with one attempt used, and a second run changes nothing', async () => {
    const job = await newJob('TST-4')
    await claimNextJob(db, NOW)

    await recover(depsWith(), live())
    await recover(depsWith(), live())

    expect(await getJob(db, job.id)).toMatchObject({ state: 'queued', attempt: 1 })
    const events = await db.select().from(jobEvents).where(eq(jobEvents.jobId, job.id))
    expect(events).toHaveLength(3)
    expect(events.filter((event) => event.failureKind === 'infra')).toHaveLength(1)
  })

  it('a recovery that fails halfway is finished by the next run, using one attempt per job', async () => {
    const first = await newJob('TST-5', 1)
    const second = await newJob('TST-6', 2)
    await claimNextJob(db, NOW)
    await claimNextJob(db, NOW)
    const busy = (job: Job) => (job.id === second.id ? Promise.reject(new Error('busy')) : Promise.resolve())

    await expect(recover(depsWith(busy), live())).rejects.toThrow('busy')
    expect((await getJob(db, first.id))?.state).toBe('queued')
    expect((await getJob(db, second.id))?.state).toBe('running')
    await recover(depsWith(), live())

    for (const job of [first, second]) expect(await getJob(db, job.id)).toMatchObject({ state: 'queued', attempt: 1 })
  })

  it('a job cancelled while no worker ran has that run killed once at the next start', async () => {
    const job = await newJob('TST-8')
    const claimed = (await claimNextJob(db, NOW))!
    await moveJob(db, job.id, { to: 'cancelled', attempt: 0, nextRunAt: null }, NOW)
    const killed: Array<string | null | undefined> = []
    const kill = (left: Job) => {
      killed.push(left.runId)
      return Promise.resolve()
    }

    await recover(depsWith(kill), live())
    await recover(depsWith(kill), live())

    expect(killed).toEqual([claimed.runId])
    expect(await getJob(db, job.id)).toMatchObject({ state: 'cancelled', runId: null })
    const events = await db.select().from(jobEvents).where(eq(jobEvents.jobId, job.id))
    expect(events).toHaveLength(3)
  })

  it('a job cancelled while it is being recovered stays cancelled', async () => {
    const job = await newJob('TST-7')
    await claimNextJob(db, NOW)
    const cancelDuringKill = async () => {
      await moveJob(db, job.id, { to: 'cancelled', attempt: 0, nextRunAt: null }, NOW)
    }

    await expect(recover(depsWith(cancelDuringKill), live())).rejects.toThrow('needs a running job, it is cancelled')

    expect((await getJob(db, job.id))?.state).toBe('cancelled')
  })
})
