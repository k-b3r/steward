import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { claimNextJob, createJob, getJob, listRunningJobs, moveJob } from '../../src/modules/jobs'
import { jobEvents, jobs, workItems } from '../../src/modules/jobs/schema'
import { fakeKiller, fakeRunner, type AgentRunner } from '../../src/modules/runner'
import type { Db } from '../../src/platform/db'
import { runOnce, type WorkerDeps } from '../../src/workers/worker/run'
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
  const job = await createJob(
    db,
    { source: 'linear', trackerId: ticket, ticketKey: ticket, title: 't', body: 'b', url: 'https://example.com/x' },
    3,
    NOW,
  )
  return job!
}

const depsAt = (now: Date, runner: AgentRunner): WorkerDeps => ({
  claim: (at) => claimNextJob(db, at),
  listRunning: () => listRunningJobs(db),
  kill: fakeKiller,
  move: (id, move, at) => moveJob(db, id, move, at),
  runner,
  now: () => now,
  delay: () => Promise.resolve(),
  log: () => {},
})

const broken = fakeRunner(() => ({ ok: false, failure: { kind: 'infra', reason: 'out of memory' } }))

describe('worker against a real database', () => {
  it('runOnce takes a queued job to done', async () => {
    const job = await newJob('TST-1')
    await runOnce(depsAt(NOW, fakeRunner()))
    expect((await getJob(db, job.id))?.state).toBe('done')
  })

  it('runOnce retries an infra failure after its backoff, until the job fails', async () => {
    const job = await newJob('TST-2')
    await runOnce(depsAt(NOW, broken))
    expect(await runOnce(depsAt(NOW, broken))).toBe(false)
    await runOnce(depsAt(new Date(NOW.getTime() + 30_000), broken))
    await runOnce(depsAt(new Date(NOW.getTime() + 90_000), broken))
    expect(await getJob(db, job.id)).toMatchObject({ state: 'failed', attempt: 3, nextRunAt: null })
  })

  it('a job cancelled during its run stays cancelled, whether the run succeeds or fails', async () => {
    for (const [ticket, outcome] of [
      ['TST-3', fakeRunner()],
      ['TST-4', broken],
    ] as const) {
      const job = await newJob(ticket)
      const cancelling: AgentRunner = async (running) => {
        await moveJob(db, running.id, { to: 'cancelled', attempt: running.attempt, nextRunAt: null }, NOW)
        return outcome(running)
      }
      await expect(runOnce(depsAt(NOW, cancelling))).rejects.toThrow()
      expect((await getJob(db, job.id))?.state).toBe('cancelled')
    }
  })
})
