import { DrizzleQueryError } from 'drizzle-orm/errors'
import { describe, expect, it, vi } from 'vitest'
import type { Job, Move } from '../../modules/jobs'
import type { Delay } from '../../platform/delay'
import { errorText, KILL_TIMEOUT_MS, recover, releaseLeftRuns, type RecoveryDeps } from './recover'

const NOW = new Date('2026-11-21T09:00:00Z')
const LEFT = { kind: 'infra', reason: 'the worker ended while the job was running' }
const never: Delay = () => new Promise(() => {})
const running = (id: string, ticketKey: string, attempt = 0) =>
  ({ id, state: 'running', attempt, maxAttempts: 3, runId: null, workItem: { ticketKey } }) as Job
const two = [running('a', 'TST-1'), running('b', 'TST-2')]
const cancelled = (id: string, ticketKey: string) =>
  ({ id, state: 'cancelled', runId: `run-${id}`, workItem: { ticketKey } }) as Job
const leftTwo = [cancelled('c', 'TST-3'), cancelled('d', 'TST-4')]

function deps(jobs: Job[], over: Partial<RecoveryDeps> = {}) {
  const calls: string[] = []
  const moves: Move[] = []
  const all: RecoveryDeps = {
    listRunning: () => Promise.resolve(jobs),
    listLeftRuns: () => Promise.resolve([]),
    release: (job) => {
      calls.push(`release ${job.id}`)
      return Promise.resolve()
    },
    kill: (job) => {
      calls.push(`kill ${job.id}`)
      return Promise.resolve()
    },
    move: (id, move) => {
      calls.push(`move ${id}`)
      moves.push(move)
      return Promise.resolve(jobs[0]!)
    },
    now: () => NOW,
    delay: never,
    log: () => {},
    ...over,
  }
  return { all, calls, moves }
}

const live = () => new AbortController().signal

describe('errorText', () => {
  it('errorText reports a failed query with no error code without its parameters', () => {
    const failedQuery = new DrizzleQueryError('select 1', ['TST-42 hidden ticket text'], new Error('no code'))

    expect(errorText(failedQuery)).toBe('failed query')
    expect(errorText(failedQuery)).not.toContain('hidden')
  })
})

describe('recover', () => {
  it('recover kills each running job and only then queues it again, using one attempt', async () => {
    const { all, calls, moves } = deps(two)

    await recover(all, live())

    expect(calls).toEqual(['kill a', 'move a', 'kill b', 'move b'])
    const retryAt = new Date(NOW.getTime() + 30_000)
    expect(moves[0]).toEqual({
      from: 'running',
      to: 'queued',
      attempt: 1,
      nextRunAt: retryAt,
      failure: LEFT,
      runId: null,
    })
  })

  it('recover names the run it ends in its move, so a move for another run is refused', async () => {
    const { all, moves } = deps([{ ...running('a', 'TST-1'), runId: 'run-a' } as Job])

    await recover(all, live())

    expect(moves[0]).toMatchObject({ runId: 'run-a' })
  })

  it('recover fails a job that has no attempt left', async () => {
    const { all, moves } = deps([running('a', 'TST-1', 2)])

    await recover(all, live())

    expect(moves).toEqual([{ from: 'running', to: 'failed', attempt: 3, nextRunAt: null, failure: LEFT, runId: null }])
  })

  it('recover leaves a failure comment before it fails a job with no attempt left, when the claim is on', async () => {
    const calls: string[] = []
    const { all } = deps([running('a', 'TST-1', 2)], {
      claim: {
        ticket: () => Promise.resolve({ kind: 'ready' }),
        noteFailure: (job) => {
          calls.push(`comment ${job.id}`)
          return Promise.resolve()
        },
      },
      move: (_id, move) => {
        calls.push(`move ${move.to}`)
        return Promise.resolve(two[0]!)
      },
    })

    await recover(all, live())

    expect(calls).toEqual(['comment a', 'move failed'])
  })

  it('recover leaves no comment on a job that still has an attempt left', async () => {
    const noteFailure = vi.fn(() => Promise.resolve())
    const { all } = deps([running('a', 'TST-1', 0)], {
      claim: { ticket: () => Promise.resolve({ kind: 'ready' }), noteFailure },
    })

    await recover(all, live())

    expect(noteFailure).not.toHaveBeenCalled()
  })

  it('recover leaves no comment for a job cancelled after it was listed', async () => {
    const noteFailure = vi.fn(() => Promise.resolve())
    const { all } = deps([running('a', 'TST-1', 2)], {
      claim: { ticket: () => Promise.resolve({ kind: 'ready' }), noteFailure },
      isCurrentRun: () => Promise.resolve(false),
    })

    await recover(all, live())

    expect(noteFailure).not.toHaveBeenCalled()
  })

  it('recover logs a failure comment that cannot be left and fails the job anyway', async () => {
    const lines: string[] = []
    const calls: string[] = []
    const { all } = deps([running('a', 'TST-1', 2)], {
      claim: {
        ticket: () => Promise.resolve({ kind: 'ready' }),
        noteFailure: () => Promise.reject(new Error('GitHub request timed out')),
      },
      move: (_id, move) => {
        calls.push(`move ${move.to}`)
        return Promise.resolve(two[0]!)
      },
      log: (line) => lines.push(line),
    })

    await recover(all, live())

    expect(calls).toEqual(['move failed'])
    expect(lines).toContain('job TST-1 (a): cannot leave the failure comment (GitHub request timed out)')
  })

  it('recover leaves a job running when its kill fails, handles the others and then throws', async () => {
    const kill = (job: Job) => (job.id === 'a' ? Promise.reject(new Error('no runtime')) : Promise.resolve())
    const { all, calls } = deps(two, { kill })

    await expect(recover(all, live())).rejects.toThrow('TST-1 (a): no runtime')

    expect(calls).toEqual(['move b'])
  })

  it('recover counts a kill that does not end in time as failed', async () => {
    const waits: number[] = []
    const over: Delay = (ms) => {
      waits.push(ms)
      return Promise.resolve()
    }
    const { all, moves } = deps([two[0]!], { kill: () => new Promise(() => {}), delay: over })

    await expect(recover(all, live())).rejects.toThrow('timed out')

    expect(waits).toEqual([KILL_TIMEOUT_MS])
    expect(moves).toEqual([])
  })

  it('recover reports a failed query by its code only, without its parameters', async () => {
    const secret = 'TST-42 hidden ticket text'
    const failedQuery = new DrizzleQueryError(
      'update jobs set state = $1 where id = $2',
      [secret],
      Object.assign(new Error('connection terminated'), { code: '57P01' }),
    )
    const { all } = deps(two, { move: () => Promise.reject(failedQuery) })

    const error = await recover(all, live()).catch((caught: unknown) => caught)

    expect(String(error)).toContain('error 57P01')
    expect(String(error)).not.toContain(secret)
    expect(String(error)).not.toContain('Failed query')
  })

  it('recover handles the other jobs when a write fails, for example after a cancel', async () => {
    const moved: string[] = []
    const move = (id: string) => {
      if (id === 'a') return Promise.reject(new Error('illegal move cancelled -> queued'))
      moved.push(id)
      return Promise.resolve(two[1]!)
    }
    const { all } = deps(two, { move })

    await expect(recover(all, live())).rejects.toThrow('cancelled')

    expect(moved).toEqual(['b'])
  })

  it('recover still reports failures collected before a stop', async () => {
    const stop = new AbortController()
    const kill = (job: Job) => {
      if (job.id === 'a') {
        stop.abort()
        return Promise.reject(new Error('no runtime'))
      }
      return Promise.resolve()
    }
    const { all, calls } = deps(two, { kill })

    await expect(recover(all, stop.signal)).rejects.toThrow('TST-1 (a): no runtime')

    expect(calls).toEqual([])
  })

  it('recover lists nothing when the worker is already stopping', async () => {
    const stop = new AbortController()
    stop.abort()
    const listRunning = vi.fn(() => Promise.resolve(two))
    const { all, calls } = deps(two, { listRunning })

    await recover(all, stop.signal)

    expect(listRunning).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  })

  it('recover takes no further job once the worker is stopping', async () => {
    const stop = new AbortController()
    const kill = () => {
      stop.abort()
      return Promise.resolve()
    }
    const { all, calls } = deps(two, { kill })

    await recover(all, stop.signal)

    expect(calls).toEqual(['move a'])
  })

  it('recover logs the jobs it leaves for the next start when the worker is stopping', async () => {
    const stop = new AbortController()
    const kill = () => {
      stop.abort()
      return Promise.resolve()
    }
    const lines: string[] = []
    const { all } = deps([...two, running('c', 'TST-3')], { kill, log: (line) => lines.push(line) })

    await recover(all, stop.signal)

    expect(lines).toContain('stopping, left running for the next start: job TST-2 (b), job TST-3 (c)')
  })
})

describe('releaseLeftRuns', () => {
  it('releaseLeftRuns kills each run a cancel left behind, and only then releases it', async () => {
    const lines: string[] = []
    const { all, calls, moves } = deps([], {
      listLeftRuns: () => Promise.resolve(leftTwo),
      log: (line) => lines.push(line),
    })

    await releaseLeftRuns(all, live())

    expect(calls).toEqual(['kill c', 'release c', 'kill d', 'release d'])
    expect(moves).toEqual([])
    expect(lines).toContain('job TST-3 (c): its run is stopped')
  })

  it('releaseLeftRuns keeps a run whose kill fails, releases the others and then throws', async () => {
    const kill = (job: Job) => (job.id === 'c' ? Promise.reject(new Error('no runtime')) : Promise.resolve())
    const { all, calls } = deps([], { listLeftRuns: () => Promise.resolve(leftTwo), kill })

    await expect(releaseLeftRuns(all, live())).rejects.toThrow('TST-3 (c): no runtime')

    expect(calls).toEqual(['release d'])
  })

  it('releaseLeftRuns takes no further run once the worker is stopping', async () => {
    const stop = new AbortController()
    const kill = () => {
      stop.abort()
      return Promise.resolve()
    }
    const { all, calls } = deps([], { listLeftRuns: () => Promise.resolve(leftTwo), kill })

    await releaseLeftRuns(all, stop.signal)

    expect(calls).toEqual(['release c'])
  })
})

describe('recover with runs left by a cancel', () => {
  it('recover also stops the run of a job cancelled while no worker ran (#101)', async () => {
    const { all, calls } = deps([two[0]!], { listLeftRuns: () => Promise.resolve([leftTwo[0]!]) })

    await recover(all, live())

    expect(calls).toEqual(['kill a', 'move a', 'kill c', 'release c'])
  })

  it('recover still stops a cancelled run when a running job cannot be handled', async () => {
    const kill = (job: Job) => (job.id === 'a' ? Promise.reject(new Error('busy')) : Promise.resolve())
    const { all, calls } = deps([two[0]!], { listLeftRuns: () => Promise.resolve([leftTwo[0]!]), kill })

    await expect(recover(all, live())).rejects.toThrow('busy')

    expect(calls).toEqual(['release c'])
  })
})
