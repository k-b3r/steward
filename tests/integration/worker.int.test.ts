import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  claimNextJob,
  createJob,
  getJob,
  isRunCurrent,
  listLeftoverRuns,
  listRunningJobs,
  moveJob,
  releaseRun,
  successMove,
} from '../../src/modules/jobs'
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
  take: (at) => claimNextJob(db, at),
  listRunning: () => listRunningJobs(db),
  listLeftRuns: () => listLeftoverRuns(db),
  release: (job) => releaseRun(db, job),
  kill: fakeKiller,
  isCurrentRun: (job) => isRunCurrent(db, job),
  move: (id, move, at) => moveJob(db, id, move, at),
  claim: null,
  runner,
  removeLeftovers: () => Promise.resolve(),
  holdJobs: () => {},
  now: () => now,
  delay: () => Promise.resolve(),
  log: () => {},
})

const live = () => new AbortController().signal
const broken = fakeRunner(() => ({ ok: false, failure: { kind: 'infra', reason: 'out of memory' } }))

describe('worker against a real database', () => {
  it('runOnce takes a queued job to done', async () => {
    const job = await newJob('TST-1')
    await runOnce(depsAt(NOW, fakeRunner()), live())
    expect((await getJob(db, job.id))?.state).toBe('done')
  })

  it('runOnce retries an infra failure after its backoff, until the job fails', async () => {
    const job = await newJob('TST-2')
    await runOnce(depsAt(NOW, broken), live())
    expect(await runOnce(depsAt(NOW, broken), live())).toBe(false)
    await runOnce(depsAt(new Date(NOW.getTime() + 30_000), broken), live())
    await runOnce(depsAt(new Date(NOW.getTime() + 90_000), broken), live())
    expect(await getJob(db, job.id)).toMatchObject({ state: 'failed', attempt: 3, nextRunAt: null })
  })

  it('a job whose ticket the owner holds is cancelled, its run released, and not taken again', async () => {
    const job = await newJob('TST-8')
    const claim = {
      ticket: () => Promise.resolve({ kind: 'owner' as const, reason: 'other-branch' as const }),
      noteFailure: () => Promise.resolve(),
      noteSubagent: () => Promise.resolve(),
      holds: () => Promise.resolve(false),
    }

    await runOnce({ ...depsAt(NOW, fakeRunner()), claim }, live())

    expect(await getJob(db, job.id)).toMatchObject({ state: 'cancelled', attempt: 0, runId: null })
    expect(await claimNextJob(db, NOW)).toBeNull()
  })

  it('a run that no job caused to end queues the job again, with no attempt used and no failure', async () => {
    const job = await newJob('TST-9')

    await runOnce(
      depsAt(
        NOW,
        fakeRunner(() => ({ ok: false, requeue: 'usage-limit' })),
      ),
      live(),
    )

    expect(await getJob(db, job.id)).toMatchObject({ state: 'queued', attempt: 0, nextRunAt: null, runId: null })
    expect((await claimNextJob(db, NOW))?.id).toBe(job.id)
  })

  it('a stopped run goes back to queued with no failure and no attempt used, due at once', async () => {
    const job = await newJob('TST-5')
    const stop = new AbortController()
    const stopping: AgentRunner = () => {
      stop.abort()
      return Promise.resolve({ ok: true })
    }

    await runOnce(depsAt(NOW, stopping), stop.signal)

    expect(await getJob(db, job.id)).toMatchObject({ state: 'queued', attempt: 0, nextRunAt: null })
    const events = await db.select().from(jobEvents).where(eq(jobEvents.toState, 'queued'))
    expect(events.map((event) => [event.fromState, event.failureKind])).toContainEqual(['running', null])
    expect((await claimNextJob(db, NOW))?.id).toBe(job.id)
  })

  it('a late result of an earlier run does not touch the run the job is on now', async () => {
    await newJob('TST-7')
    const first = (await claimNextJob(db, NOW))!
    await moveJob(db, first.id, { to: 'cancelled', attempt: 0, nextRunAt: null }, NOW)
    await moveJob(db, first.id, { to: 'queued', attempt: 0, nextRunAt: null }, NOW)
    await releaseRun(db, first)
    const second = (await claimNextJob(db, NOW))!

    await expect(moveJob(db, first.id, successMove(first), NOW)).rejects.toThrow("no longer the job's")

    expect(await getJob(db, first.id)).toMatchObject({ state: 'running', runId: second.runId })
  })

  it('runOnce retries a result write that fails once and records the result', async () => {
    const job = await newJob('TST-9')
    let failures = 1
    const base = depsAt(NOW, fakeRunner())
    const deps = {
      ...base,
      move: (id: string, move: Parameters<typeof moveJob>[2], at: Date) =>
        failures-- > 0 ? Promise.reject(new Error('connection lost')) : moveJob(db, id, move, at),
    }

    await expect(runOnce(deps, live())).resolves.toBe(true)

    expect(await getJob(db, job.id)).toMatchObject({ state: 'done' })
  })

  it('a result write does not land after a cancel arrived during a failed write', async () => {
    const job = await newJob('TST-10')
    const base = depsAt(NOW, fakeRunner())
    let calls = 0
    const deps = {
      ...base,
      move: async (id: string, move: Parameters<typeof moveJob>[2], at: Date) => {
        if (++calls > 1) return moveJob(db, id, move, at)
        const running = (await getJob(db, id))!
        await moveJob(db, id, { to: 'cancelled', attempt: running.attempt, nextRunAt: null }, at)
        throw new Error('connection lost')
      },
    }

    await expect(runOnce(deps, live())).rejects.toThrow('connection lost')

    expect(calls).toBe(1)
    expect(await getJob(db, job.id)).toMatchObject({ state: 'cancelled' })
  })

  it('a job cancelled during its run stays cancelled when the worker then stops', async () => {
    const job = await newJob('TST-6')
    const stop = new AbortController()
    const cancelThenStop: AgentRunner = async (running) => {
      await moveJob(db, running.id, { to: 'cancelled', attempt: running.attempt, nextRunAt: null }, NOW)
      stop.abort()
      return { ok: true }
    }

    await expect(runOnce(depsAt(NOW, cancelThenStop), stop.signal)).rejects.toThrow('needs a running job')

    expect((await getJob(db, job.id))?.state).toBe('cancelled')
  })

  it('a job cancelled while it runs has its runner aborted and stays cancelled, with no run left', async () => {
    const job = await newJob('TST-8')
    let aborted = false
    const cancelledWhileRunning: AgentRunner = (running, signal) =>
      new Promise((resolve) => {
        signal.addEventListener('abort', () => {
          aborted = true
          resolve({ ok: true })
        })
        void moveJob(db, running.id, { to: 'cancelled', attempt: running.attempt, nextRunAt: null }, NOW)
      })

    await runOnce(depsAt(NOW, cancelledWhileRunning), live())

    expect(aborted).toBe(true)
    expect(await getJob(db, job.id)).toMatchObject({ state: 'cancelled', runId: null })
    const events = await db.select().from(jobEvents).where(eq(jobEvents.jobId, job.id))
    expect(events).toHaveLength(3)
  })

  it('a job cancelled during its run stays cancelled, whether the run succeeds or fails', async () => {
    for (const [ticket, outcome] of [
      ['TST-3', fakeRunner()],
      ['TST-4', broken],
    ] as const) {
      const job = await newJob(ticket)
      const cancelling: AgentRunner = async (running, signal) => {
        await moveJob(db, running.id, { to: 'cancelled', attempt: running.attempt, nextRunAt: null }, NOW)
        return outcome(running, signal)
      }
      await runOnce(depsAt(NOW, cancelling), live())
      expect(await getJob(db, job.id)).toMatchObject({ state: 'cancelled', runId: null })
      const events = await db.select().from(jobEvents).where(eq(jobEvents.jobId, job.id))
      expect(events).toHaveLength(3)
    }
  })
})
