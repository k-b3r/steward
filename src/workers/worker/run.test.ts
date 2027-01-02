import { DrizzleQueryError } from 'drizzle-orm/errors'
import { describe, expect, it, vi } from 'vitest'
import { ClaimError, type ClaimResult } from '../../modules/claim'
import type { Job, Move } from '../../modules/jobs'
import { fakeRunner, type AgentRunner } from '../../modules/runner'
import type { Delay } from '../../platform/delay'
import {
  ABORT_GRACE_MS,
  CANCEL_CHECK_MS,
  CANCEL_GRACE_MS,
  IDLE_MS,
  LOCK_RETRY_INITIAL_MS,
  LOCK_RETRY_MAX_MS,
  RESULT_WRITE_ATTEMPTS,
  RESULT_RETRY_INITIAL_MS,
  runOnce,
  runWorker,
  waitForLock,
  writeOnlyWhileLocked,
  type WorkerDeps,
} from './run'
import type { TicketClaim } from './claim'
import { KILL_TIMEOUT_MS } from './recover'

const NOW = new Date('2026-11-21T09:00:00Z')
const job = {
  id: 'job-1',
  state: 'running',
  attempt: 0,
  maxAttempts: 3,
  runId: null,
  workItem: { ticketKey: 'TST-1' },
} as Job

function deps(over: Partial<WorkerDeps> = {}) {
  const moves: Move[] = []
  const lines: string[] = []
  const all: WorkerDeps = {
    take: () => Promise.resolve(job),
    listRunning: () => Promise.resolve([]),
    listLeftRuns: () => Promise.resolve([]),
    release: () => Promise.resolve(),
    kill: () => Promise.resolve(),
    isCurrentRun: () => Promise.resolve(true),
    move: (_id, move) => {
      moves.push(move)
      return Promise.resolve(job)
    },
    claim: null,
    runner: fakeRunner(),
    removeLeftovers: () => Promise.resolve(),
    holdJobs: () => {},
    now: () => NOW,
    // The check for a cancel never comes due unless a test asks for it; every other wait ends at once.
    delay: (ms) => (guards(ms) ? never(ms) : Promise.resolve()),
    log: (line) => lines.push(line),
    ...over,
  }
  return { all, moves, lines }
}

const live = () => new AbortController().signal
const never: Delay = () => new Promise(() => {})
/** The waits that only guard a run (the cancel check, the time limit of its last kill): never due here. */
const guards = (ms: number) => ms === CANCEL_CHECK_MS || ms === KILL_TIMEOUT_MS
const REQUEUED: Move = { from: 'running', to: 'queued', attempt: 0, nextRunAt: null, runId: null }

/** Ends only once its signal aborts, and then reports success, which the worker must not record. */
const untilAborted: AgentRunner = (_job, signal) =>
  new Promise((resolve) => signal.addEventListener('abort', () => resolve({ ok: true })))

/** Starts `runner`, then stops the worker while the run is going. */
function stopDuring(stop: AbortController, runner: AgentRunner): AgentRunner {
  return (running, signal) => {
    const run = runner(running, signal)
    void Promise.resolve().then(() => stop.abort())
    return run
  }
}

describe('runOnce', () => {
  it('runOnce returns false and runs nothing when no job is due', async () => {
    const runner = vi.fn()
    const { all, moves } = deps({ take: () => Promise.resolve(null), runner })
    await expect(runOnce(all, live())).resolves.toBe(false)
    expect(runner).not.toHaveBeenCalled()
    expect(moves).toEqual([])
  })

  it('runOnce moves a successful job to done', async () => {
    const { all, moves } = deps()
    await expect(runOnce(all, live())).resolves.toBe(true)
    expect(moves).toEqual([{ to: 'done', attempt: 0, nextRunAt: null, runId: null }])
  })

  it('runOnce retries writing the result with growing waits until the database takes it', async () => {
    const waits: number[] = []
    let calls = 0
    const { all, moves, lines } = deps({
      delay: (ms) => {
        if (guards(ms)) return never(ms)
        waits.push(ms)
        return Promise.resolve()
      },
      move: (_id, move) => {
        if (++calls < 3) return Promise.reject(new Error('connection lost'))
        moves.push(move)
        return Promise.resolve(job)
      },
    })

    await expect(runOnce(all, live())).resolves.toBe(true)

    expect(moves).toEqual([{ to: 'done', attempt: 0, nextRunAt: null, runId: null }])
    expect(calls).toBe(3)
    expect(waits).toEqual([RESULT_RETRY_INITIAL_MS, RESULT_RETRY_INITIAL_MS * 2])
    expect(lines.join('\n')).toContain('write failed (connection lost), trying again in 1.5s')
  })

  it('runOnce logs a failed query in a result retry by its code only, without its parameters', async () => {
    const secret = 'TST-42 hidden ticket text'
    let calls = 0
    const { all, moves, lines } = deps({
      delay: (ms) => (guards(ms) ? never(ms) : Promise.resolve()),
      move: (_id, move) => {
        if (++calls === 1) {
          return Promise.reject(
            new DrizzleQueryError(
              'update jobs set state = $1 where id = $2',
              [secret],
              Object.assign(new Error('conn'), { code: '57P01' }),
            ),
          )
        }
        moves.push(move)
        return Promise.resolve(job)
      },
    })

    await runOnce(all, live())

    const logged = lines.join('\n')
    expect(logged).toContain('write failed (error 57P01)')
    expect(logged).not.toContain(secret)
  })

  it('runOnce gives up a result write after a bounded number of tries and leaves the job running', async () => {
    const move = vi.fn(() => Promise.reject(new Error('connection lost')))
    const waits: number[] = []
    const { all } = deps({
      move,
      delay: (ms) => {
        if (guards(ms)) return never(ms)
        waits.push(ms)
        return Promise.resolve()
      },
    })

    await expect(runOnce(all, live())).rejects.toThrow('connection lost')

    expect(move).toHaveBeenCalledTimes(RESULT_WRITE_ATTEMPTS)
    expect(waits).toEqual([1_500, 3_000, 6_000, 12_000])
  })

  it('runOnce does not retry a result write once its run is no longer current', async () => {
    let checks = 0
    const move = vi.fn(() => Promise.reject(new Error('connection lost')))
    const { all } = deps({
      move,
      delay: (ms) => (guards(ms) ? never(ms) : Promise.resolve()),
      // The check after the run is still current; the one after the failed write is not.
      isCurrentRun: () => Promise.resolve(++checks === 1),
    })

    await expect(runOnce(all, live())).rejects.toThrow('connection lost')

    expect(move).toHaveBeenCalledTimes(1)
    expect(checks).toBe(2)
  })

  it('runOnce writes no result once the job was cancelled while it waited to try again', async () => {
    let checks = 0
    const move = vi.fn(() => Promise.reject(new Error('connection lost')))
    const { all } = deps({
      move,
      delay: (ms) => (guards(ms) ? never(ms) : Promise.resolve()),
      isCurrentRun: () => Promise.resolve(++checks < 3),
    })

    await expect(runOnce(all, live())).rejects.toThrow('connection lost')

    expect(move).toHaveBeenCalledTimes(1)
  })

  it('runOnce stops retrying a result write once the worker lock is lost during a retry wait', async () => {
    let held = true
    const waits: number[] = []
    const move = vi.fn(() => Promise.reject(new Error('connection lost')))
    const { all } = deps({
      move,
      delay: (ms) => {
        if (guards(ms)) return never(ms)
        held = false
        waits.push(ms)
        return Promise.resolve()
      },
    })

    await expect(
      runOnce(
        writeOnlyWhileLocked(all, () => held),
        live(),
      ),
    ).rejects.toThrow(/lock is lost/)

    expect(move).toHaveBeenCalledTimes(1)
    expect(waits).toEqual([RESULT_RETRY_INITIAL_MS])
  })

  it('runOnce does not retry a result write whose error is not transient', async () => {
    const move = vi.fn(() => Promise.reject(Object.assign(new Error('permission denied'), { code: '42501' })))
    const waits: number[] = []
    const { all } = deps({
      move,
      delay: (ms) => {
        if (guards(ms)) return never(ms)
        waits.push(ms)
        return Promise.resolve()
      },
    })

    await expect(runOnce(all, live())).rejects.toThrow('permission denied')

    expect(move).toHaveBeenCalledTimes(1)
    expect(waits).toEqual([])
  })

  it('a stop ends the wait before a result write is tried again', async () => {
    const stop = new AbortController()
    const move = vi.fn(() => Promise.reject(new Error('connection lost')))
    const waits: number[] = []
    const { all } = deps({
      move,
      delay: (ms) => {
        if (guards(ms)) return never(ms)
        waits.push(ms)
        stop.abort()
        return Promise.resolve()
      },
    })

    await expect(runOnce(all, stop.signal)).rejects.toThrow('connection lost')

    expect(move).toHaveBeenCalledTimes(1)
    expect(waits).toEqual([RESULT_RETRY_INITIAL_MS])
  })

  it('runOnce tries a result write again when the check for its run fails', async () => {
    let checks = 0
    let writes = 0
    const { all, moves } = deps({
      delay: (ms) => (guards(ms) ? never(ms) : Promise.resolve()),
      isCurrentRun: () => (++checks === 1 ? Promise.resolve(true) : Promise.reject(new Error('connection lost'))),
      move: (_id, move) => {
        if (++writes === 1) return Promise.reject(new Error('connection lost'))
        moves.push(move)
        return Promise.resolve(job)
      },
    })

    await runOnce(all, live())

    expect(writes).toBe(2)
    expect(moves).toEqual([{ to: 'done', attempt: 0, nextRunAt: null, runId: null }])
  })

  it('runOnce requeues an infra failure and logs its reason', async () => {
    const failure = { kind: 'infra' as const, reason: 'out of memory' }
    const { all, moves, lines } = deps({ runner: fakeRunner(() => ({ ok: false, failure })) })
    await runOnce(all, live())
    expect(moves).toMatchObject([{ to: 'queued', attempt: 1, failure }])
    expect(lines.join('\n')).toContain('out of memory')
  })

  it('runOnce records a runner that throws as an infra failure', async () => {
    const { all, moves } = deps({ runner: () => Promise.reject(new Error('container vanished')) })
    await runOnce(all, live())
    expect(moves).toMatchObject([{ to: 'queued', failure: { kind: 'infra', reason: 'container vanished' } }])
  })
})

describe('runOnce when the worker is stopping', () => {
  it('a stop aborts the run, kills what is left, then queues the job again without using an attempt', async () => {
    const stop = new AbortController()
    const calls: string[] = []
    const { all, moves } = deps({
      runner: stopDuring(stop, untilAborted),
      delay: never,
      kill: () => {
        calls.push('kill')
        return Promise.resolve()
      },
      move: (_id, move) => {
        calls.push('move')
        moves.push(move)
        return Promise.resolve(job)
      },
    })

    await expect(runOnce(all, stop.signal)).resolves.toBe(true)

    expect(calls).toEqual(['kill', 'move'])
    expect(moves).toEqual([REQUEUED])
  })

  it('a stop that arrives while a job is being taken queues it again without starting a run', async () => {
    const stop = new AbortController()
    const runner = vi.fn()
    const kill = vi.fn()
    const take = () => {
      stop.abort()
      return Promise.resolve(job)
    }
    const { all, moves } = deps({ take, runner, kill })

    await runOnce(all, stop.signal)

    expect(runner).not.toHaveBeenCalled()
    expect(kill).not.toHaveBeenCalled()
    expect(moves).toEqual([REQUEUED])
  })

  it('a failed requeue with the stop already aborted throws at once without a retry log or run check', async () => {
    const stop = new AbortController()
    const move = vi.fn(() => Promise.reject(new Error('connection lost')))
    const isCurrentRun = vi.fn(() => Promise.resolve(true))
    const waits: number[] = []
    const { all, lines } = deps({
      take: () => {
        stop.abort()
        return Promise.resolve(job)
      },
      move,
      isCurrentRun,
      delay: (ms) => {
        if (guards(ms)) return never(ms)
        waits.push(ms)
        return Promise.resolve()
      },
    })

    await expect(runOnce(all, stop.signal)).rejects.toThrow('connection lost')

    expect(move).toHaveBeenCalledTimes(1)
    expect(isCurrentRun).not.toHaveBeenCalled()
    expect(waits).toEqual([])
    expect(lines).toEqual([])
  })

  it('a stop that arrives while the result is being written lets the write finish', async () => {
    const stop = new AbortController()
    const kill = vi.fn()
    const { all, moves } = deps({
      kill,
      move: (_id, move) => {
        stop.abort()
        moves.push(move)
        return Promise.resolve(job)
      },
    })

    await runOnce(all, stop.signal)

    expect(moves).toEqual([{ to: 'done', attempt: 0, nextRunAt: null, runId: null }])
    // Only the kill of the finished run: the stop killed nothing.
    expect(kill).toHaveBeenCalledOnce()
  })

  it('a runner that ignores the stop is killed after ABORT_GRACE_MS and its job stays running', async () => {
    const stop = new AbortController()
    const kill = vi.fn(() => Promise.resolve())
    const delay: Delay = (ms) => (ms === ABORT_GRACE_MS ? Promise.resolve() : never(ms))
    const { all, moves, lines } = deps({ runner: stopDuring(stop, () => new Promise(() => {})), kill, delay })

    await runOnce(all, stop.signal)

    expect(kill).toHaveBeenCalledWith(job)
    expect(moves).toEqual([])
    expect(lines.join('\n')).toContain('ignored the stop, left running')
  })

  it('a stop whose kill fails leaves the job running', async () => {
    const stop = new AbortController()
    const kill = () => Promise.reject(new Error('no runtime'))
    const { all, moves, lines } = deps({ runner: stopDuring(stop, untilAborted), kill, delay: never })

    await runOnce(all, stop.signal)

    expect(moves).toEqual([])
    expect(lines.join('\n')).toContain('kill failed (no runtime), left running')
  })
})

describe('runOnce when a person cancels the running job', () => {
  /** The check for a cancel and the grace end at once; every other wait never does. */
  const due: Delay = (ms) => (ms === CANCEL_CHECK_MS || ms === CANCEL_GRACE_MS ? Promise.resolve() : never(ms))
  const gone = () => Promise.resolve(false)

  function cancelled(over: Partial<WorkerDeps> = {}) {
    const calls: string[] = []
    const made = deps({
      isCurrentRun: gone,
      delay: due,
      kill: () => {
        calls.push('kill')
        return Promise.resolve()
      },
      release: () => {
        calls.push('release')
        return Promise.resolve()
      },
      ...over,
    })
    return { ...made, calls }
  }

  it('runOnce aborts the runner, kills what is left, releases the job and writes no result', async () => {
    const signals: AbortSignal[] = []
    const runner: AgentRunner = (running, signal) => {
      signals.push(signal)
      return untilAborted(running, signal)
    }
    const { all, calls, moves, lines } = cancelled({ runner })

    await expect(runOnce(all, live())).resolves.toBe(true)

    expect(signals.map((signal) => signal.aborted)).toEqual([true])
    expect(calls).toEqual(['kill', 'release'])
    expect(moves).toEqual([])
    expect(lines).toContain('job TST-1 (job-1): cancelled, stopping its run')
    expect(lines).toContain('job TST-1 (job-1): its run is stopped')
  })

  it('runOnce checks for a cancel every CANCEL_CHECK_MS while the run goes on', async () => {
    const waits: number[] = []
    let checks = 0
    const { all } = cancelled({
      runner: untilAborted,
      isCurrentRun: () => Promise.resolve(++checks < 3),
      delay: (ms) => {
        waits.push(ms)
        return due(ms)
      },
    })

    await runOnce(all, live())

    expect(CANCEL_CHECK_MS).toBeLessThanOrEqual(5_000)
    expect(checks).toBe(3)
    expect(waits.slice(0, 3)).toEqual([CANCEL_CHECK_MS, CANCEL_CHECK_MS, CANCEL_CHECK_MS])
  })

  it('a runner that does not end on a cancel has its run killed after CANCEL_GRACE_MS and the job released', async () => {
    const waits: number[] = []
    const { all, calls, moves } = cancelled({
      runner: () => new Promise(() => {}),
      delay: (ms) => {
        waits.push(ms)
        return due(ms)
      },
    })

    await expect(runOnce(all, live())).resolves.toBe(true)

    expect(waits).toContain(CANCEL_GRACE_MS)
    expect(calls).toEqual(['kill', 'release'])
    expect(moves).toEqual([])
  })

  it('a runner that ignores the cancel and a kill that fails do not hang the worker', async () => {
    const { all, calls, lines } = cancelled({
      runner: () => new Promise(() => {}),
      kill: () => Promise.reject(new Error('no runtime')),
    })

    await expect(runOnce(all, live())).resolves.toBe(true)

    expect(calls).toEqual([])
    expect(lines.join('\n')).toContain('no runtime), trying again before the next job')
  })

  it('a kill that fails after a cancel is logged, and the job is not released', async () => {
    const { all, calls, lines } = cancelled({
      runner: untilAborted,
      kill: () => Promise.reject(new Error('no runtime')),
    })

    await expect(runOnce(all, live())).resolves.toBe(true)

    expect(calls).toEqual([])
    expect(lines.join('\n')).toContain('not confirmed stopped (no runtime), trying again before the next job')
  })

  it('a release that fails after a cancel is not logged as a failed kill', async () => {
    const { all, lines } = cancelled({
      runner: untilAborted,
      release: () => Promise.reject(new Error('connection lost')),
    })

    await expect(runOnce(all, live())).resolves.toBe(true)

    expect(lines.join('\n')).toContain('not confirmed stopped (connection lost), trying again before the next job')
    expect(lines.join('\n')).not.toContain('kill failed')
  })

  it('runOnce drops the result of a job that was cancelled as its run ended', async () => {
    const { all, calls, moves, lines } = cancelled({ delay: never })

    await runOnce(all, live())

    expect(moves).toEqual([])
    expect(calls).toEqual(['kill', 'release'])
    expect(lines).toContain('job TST-1 (job-1): cancelled, its result is dropped')
  })

  it('runOnce writes a finished result when the last check for a cancel fails', async () => {
    const { all, moves, lines } = cancelled({
      delay: never,
      isCurrentRun: () => Promise.reject(new Error('connection lost')),
    })

    await expect(runOnce(all, live())).resolves.toBe(true)

    expect(moves).toEqual([{ to: 'done', attempt: 0, nextRunAt: null, runId: null }])
    expect(lines.join('\n')).toContain('cannot check for a cancel (connection lost), writing the result')
  })

  it('a check for a cancel that fails is logged once and tried again', async () => {
    let checks = 0
    const { all, calls, lines } = cancelled({
      runner: untilAborted,
      isCurrentRun: () => (++checks < 3 ? Promise.reject(new Error('connection lost')) : gone()),
    })

    await runOnce(all, live())

    expect(checks).toBe(3)
    expect(calls).toEqual(['kill', 'release'])
    expect(lines.filter((line) => line.includes('cannot check for a cancel'))).toHaveLength(1)
  })
})

describe('runOnce with the claim on', () => {
  const ready: ClaimResult = { kind: 'ready' }
  const owner: ClaimResult = { kind: 'owner', reason: 'other-branch' }
  const claims = (ticket: TicketClaim['ticket'], noteFailure = () => Promise.resolve()): TicketClaim => ({
    ticket,
    noteFailure,
    noteSubagent: () => Promise.resolve(),
    holds: () => Promise.resolve(true),
  })
  /** The check for a cancel and the grace end at once; every other wait never does. */
  const due: Delay = (ms) => (ms === CANCEL_CHECK_MS || ms === CANCEL_GRACE_MS ? Promise.resolve() : never(ms))

  function claiming(over: Partial<WorkerDeps> = {}) {
    const calls: string[] = []
    const runner = vi.fn(() => {
      calls.push('run')
      return Promise.resolve({ ok: true as const })
    })
    const made = deps({
      runner,
      kill: () => {
        calls.push('kill')
        return Promise.resolve()
      },
      release: () => {
        calls.push('release')
        return Promise.resolve()
      },
      ...over,
    })
    return { ...made, calls, runner }
  }

  it('runOnce claims the ticket of the job before the agent runs', async () => {
    const claimed: Job[] = []
    const { all, calls, moves } = claiming({
      claim: claims((running) => {
        claimed.push(running)
        calls.push('claim')
        return Promise.resolve(ready)
      }),
    })

    await runOnce(all, live())

    expect(claimed).toEqual([job])
    expect(calls).toEqual(['claim', 'run', 'kill'])
    expect(moves).toMatchObject([{ to: 'done' }])
  })

  it('runOnce cancels a job whose ticket the owner holds, runs no agent and releases its run', async () => {
    const { all, calls, moves, lines } = claiming({ claim: claims(() => Promise.resolve(owner)) })

    await expect(runOnce(all, live())).resolves.toBe(true)

    expect(moves).toEqual([{ from: 'running', to: 'cancelled', attempt: 0, nextRunAt: null, runId: null }])
    expect(calls).toEqual(['kill', 'release'])
    expect(lines).toContain('job TST-1 (job-1): cancelled, the owner holds the ticket (other-branch)')
  })

  it.each([
    ['infra', 'queued'],
    ['setup', 'failed'],
  ] as const)('runOnce takes a claim that fails as %s to %s, and runs no agent', async (kind, to) => {
    const failure = new ClaimError(kind, 'GitHub request failed with status 500')
    const { all, moves, runner } = claiming({ claim: claims(() => Promise.reject(failure)) })

    await runOnce(all, live())

    expect(moves).toMatchObject([{ to, attempt: 1, failure: { kind, reason: failure.message } }])
    expect(runner).not.toHaveBeenCalled()
  })

  it('a cancel during the claim aborts it, and no agent starts even if the claim still succeeds', async () => {
    let finish = () => {}
    let signal: AbortSignal | undefined
    const { all, calls, moves, runner } = claiming({
      isCurrentRun: () => Promise.resolve(false),
      delay: due,
      claim: claims((_job, aborted) => {
        signal = aborted
        return new Promise((resolve) => (finish = () => resolve(ready)))
      }),
    })

    await runOnce(all, live())
    finish()
    await new Promise(setImmediate)

    expect(signal?.aborted).toBe(true)
    expect(runner).not.toHaveBeenCalled()
    expect(calls).toEqual(['kill', 'release'])
    expect(moves).toEqual([])
  })

  it('a stop during the claim queues the job again and starts no agent', async () => {
    const stop = new AbortController()
    const { all, moves, runner } = claiming({
      delay: never,
      claim: claims(async () => {
        stop.abort()
        return ready
      }),
    })

    await runOnce(all, stop.signal)

    expect(runner).not.toHaveBeenCalled()
    expect(moves).toEqual([REQUEUED])
  })

  it('runOnce drops the claim answer of a job that a person cancelled meanwhile', async () => {
    const { all, calls, moves } = claiming({
      isCurrentRun: () => Promise.resolve(false),
      delay: never,
      claim: claims(() => Promise.resolve(owner)),
    })

    await runOnce(all, live())

    expect(moves).toEqual([])
    expect(calls).toEqual(['kill', 'release'])
  })

  it('writeOnlyWhileLocked claims no ticket once the lock is lost, since another worker may own the job', async () => {
    const ticket = vi.fn(() => Promise.resolve(ready))
    const { all } = deps({ claim: claims(ticket) })

    await expect(writeOnlyWhileLocked(all, () => false).claim?.ticket(job, live())).rejects.toThrow(/lock is lost/)

    expect(ticket).not.toHaveBeenCalled()
  })

  it('writeOnlyWhileLocked leaves the claim off when it is off', () => {
    expect(writeOnlyWhileLocked(deps().all, () => true).claim).toBeNull()
  })
})

describe('runOnce when a claimed job fails', () => {
  const broken = fakeRunner(() => ({ ok: false, failure: { kind: 'agent', reason: 'tests fail' } }))

  /** The claim is on and `noteFailure` records its call among the moves and releases. */
  function noting(over: Partial<WorkerDeps> = {}, noteFailure: TicketClaim['noteFailure'] = () => Promise.resolve()) {
    const calls: string[] = []
    const made = deps({
      runner: broken,
      claim: {
        ticket: () => Promise.resolve({ kind: 'ready' }),
        noteFailure: (running, signal) => {
          calls.push(`comment ${running.id}`)
          return noteFailure(running, signal)
        },
        noteSubagent: (running) => {
          calls.push(`sub-agent note ${running.id}`)
          return Promise.resolve()
        },
        holds: () => Promise.resolve(true),
      },
      move: (_id, move) => {
        calls.push(`move ${move.to}`)
        return Promise.resolve(job)
      },
      release: () => {
        calls.push('release')
        return Promise.resolve()
      },
      ...over,
    })
    return { ...made, calls }
  }

  it('runOnce leaves the failure comment before it moves the job to failed', async () => {
    const { all, calls } = noting()

    await runOnce(all, live())

    expect(calls).toEqual(['comment job-1', 'move failed'])
  })

  it.each<[string, AgentRunner, string]>([
    ['is retried', fakeRunner(() => ({ ok: false, failure: { kind: 'infra', reason: 'down' } })), 'move queued'],
    ['succeeds', fakeRunner(), 'move done'],
  ])('runOnce leaves no comment on a job that %s', async (_name, runner, moved) => {
    const { all, calls } = noting({ runner })

    await runOnce(all, live())

    expect(calls).toEqual([moved])
  })

  it('runOnce logs a comment that cannot be left and moves the job anyway', async () => {
    const { all, calls, lines } = noting({}, () => Promise.reject(new ClaimError('infra', 'GitHub request timed out')))

    await runOnce(all, live())

    expect(calls).toEqual(['comment job-1', 'move failed'])
    expect(lines).toContain('job TST-1 (job-1): cannot leave the failure comment (GitHub request timed out)')
  })

  it('a stop that arrives while the comment is left ends it through its signal, and the job is still moved', async () => {
    const stop = new AbortController()
    let aborted: boolean | undefined
    const { all, calls } = noting({}, (_job, signal) => {
      stop.abort()
      aborted = signal.aborted
      return Promise.resolve()
    })

    await runOnce(all, stop.signal)

    expect(aborted).toBe(true)
    expect(calls).toEqual(['comment job-1', 'move failed'])
  })

  it('runOnce does not move a job that was cancelled while the comment was left, and releases its run', async () => {
    let cancelled = false
    const { all, calls, lines } = noting({ isCurrentRun: () => Promise.resolve(!cancelled), delay: never }, () => {
      cancelled = true
      return Promise.resolve()
    })
    await runOnce(all, live())

    expect(calls).toEqual(['comment job-1', 'release'])
    expect(lines).toContain('job TST-1 (job-1): cancelled, its result is dropped')
  })

  it('writeOnlyWhileLocked leaves no comment once the lock is lost', async () => {
    const noteFailure = vi.fn(() => Promise.resolve())
    const { all, calls } = noting({}, noteFailure)

    const claim = writeOnlyWhileLocked(all, () => false).claim
    await expect(claim?.noteFailure(job, live())).rejects.toThrow(/lock is lost/)
    await expect(claim?.noteSubagent(job, live())).rejects.toThrow(/lock is lost/)
    await expect(claim?.holds(job, live())).rejects.toThrow(/lock is lost/)

    expect(noteFailure).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  })

  it.each<[string, AgentRunner, string[]]>([
    ['kept work', fakeRunner(() => ({ ok: true, subagentFailed: true })), ['sub-agent note job-1', 'move done']],
    [
      'work with failed checks',
      fakeRunner(() => ({ ok: false, failure: { kind: 'agent', reason: 'checks failed' }, subagentFailed: true })),
      ['sub-agent note job-1', 'comment job-1', 'move failed'],
    ],
  ])('runOnce notes a failed sub-agent on %s before it moves the job', async (_name, runner, expected) => {
    const { all, calls } = noting({ runner })

    await runOnce(all, live())

    expect(calls).toEqual(expected)
  })
})

describe('runOnce when a run ends', () => {
  const order = (over: Partial<WorkerDeps> = {}) => {
    const calls: string[] = []
    const made = deps({
      kill: () => {
        calls.push('kill')
        return Promise.resolve()
      },
      move: (_id, move) => {
        calls.push(`move ${move.to}`)
        made.moves.push(move)
        return Promise.resolve(job)
      },
      holdJobs: (reason) => calls.push(`hold ${reason}`),
      ...over,
    })
    return { ...made, calls }
  }

  it('runOnce kills what is left of the run before it moves the job', async () => {
    const { all, calls } = order()

    await runOnce(all, live())

    expect(calls).toEqual(['kill', 'move done'])
  })

  it('runOnce leaves the job running, for recovery, when that kill is not confirmed', async () => {
    const { all, calls, lines } = order({ kill: () => Promise.reject(new Error('podman ps failed')) })

    await expect(runOnce(all, live())).resolves.toBe(true)

    expect(calls).toEqual([])
    expect(lines).toContain('job TST-1 (job-1): kill failed (podman ps failed), left running for recovery')
  })

  it('a requeue result queues the job again without using an attempt and holds job taking', async () => {
    const { all, calls, moves, lines } = order({ runner: fakeRunner(() => ({ ok: false, requeue: 'login' })) })

    await runOnce(all, live())

    expect(calls).toEqual(['hold login', 'kill', 'move queued'])
    expect(moves).toEqual([REQUEUED])
    expect(lines).toContain('job TST-1 (job-1): queued again (login), no attempt used')
  })

  it('a kept run that hit a limit moves the job by its result and holds job taking', async () => {
    const { all, calls } = order({ runner: fakeRunner(() => ({ ok: true, pause: 'usage-limit' })) })

    await runOnce(all, live())

    expect(calls).toEqual(['hold usage-limit', 'kill', 'move done'])
  })

  it('a requeue of a job that a person cancelled meanwhile writes nothing', async () => {
    const { all, moves } = order({
      runner: fakeRunner(() => ({ ok: false, requeue: 'login' })),
      isCurrentRun: () => Promise.resolve(false),
    })

    await runOnce(all, live())

    expect(moves).toEqual([])
  })

  it('runWorker removes what an earlier worker left before it recovers or takes a job, trying until it can', async () => {
    const stop = new AbortController()
    const calls: string[] = []
    let tries = 0
    const { all } = order({
      removeLeftovers: () => {
        calls.push('remove')
        return ++tries < 2 ? Promise.reject(new Error('podman ps failed')) : Promise.resolve()
      },
      listRunning: () => {
        calls.push('recover')
        return Promise.resolve([])
      },
      take: () => {
        calls.push('take')
        stop.abort()
        return Promise.resolve(null)
      },
    })

    await runWorker(all, stop.signal)

    expect(calls).toEqual(['remove', 'remove', 'recover', 'take'])
  })
})

describe('runWorker', () => {
  it('runWorker waits IDLE_MS when nothing is due and stops once aborted', async () => {
    const stop = new AbortController()
    const waits: number[] = []
    const { all } = deps({
      take: () => Promise.resolve(null),
      delay: (ms) => {
        waits.push(ms)
        stop.abort()
        return Promise.resolve()
      },
    })
    await runWorker(all, stop.signal)
    expect(waits).toEqual([IDLE_MS])
  })

  it('runWorker takes the next job without waiting after a finished one', async () => {
    const stop = new AbortController()
    const delay = vi.fn<Delay>((ms) => (guards(ms) ? never(ms) : Promise.resolve()))
    let takes = 0
    const { all } = deps({
      take: () => {
        if (++takes === 2) stop.abort()
        return Promise.resolve(job)
      },
      delay,
    })
    await runWorker(all, stop.signal)
    expect(takes).toBe(2)
    // The only waits are the checks for a cancel: nothing pauses between the two jobs.
    expect(delay.mock.calls.filter(([ms]) => !guards(ms))).toEqual([])
  })

  it('runWorker takes nothing until recovery has succeeded, retrying after IDLE_MS', async () => {
    const stop = new AbortController()
    const calls: string[] = []
    let lists = 0
    const { all, lines } = deps({
      listRunning: () => {
        calls.push('recover')
        return ++lists === 1 ? Promise.reject(new Error('connection lost')) : Promise.resolve([])
      },
      take: () => {
        calls.push('take')
        stop.abort()
        return Promise.resolve(null)
      },
      delay: (ms) => {
        calls.push(`wait ${ms}`)
        return Promise.resolve()
      },
    })

    await runWorker(all, stop.signal)

    expect(calls).toEqual(['recover', `wait ${IDLE_MS}`, 'recover', 'take'])
    expect(lines.join('\n')).toContain('recovery failed: connection lost')
  })

  it('runWorker takes nothing while a run left by a cancel cannot be confirmed stopped', async () => {
    const stop = new AbortController()
    const calls: string[] = []
    let sweeps = 0
    let kills = 0
    const { all, lines } = deps({
      // The first call is recovery at start, which finds nothing yet.
      listLeftRuns: () => Promise.resolve(++sweeps === 1 ? [] : [job]),
      kill: () => (++kills === 1 ? Promise.reject(new Error('no runtime')) : Promise.resolve()),
      release: () => {
        calls.push('release')
        return Promise.resolve()
      },
      take: () => {
        calls.push('take')
        stop.abort()
        return Promise.resolve(null)
      },
      delay: (ms) => {
        if (ms !== IDLE_MS) return never(ms)
        calls.push('wait')
        return Promise.resolve()
      },
    })

    await runWorker(all, stop.signal)

    expect(calls).toEqual(['wait', 'release', 'take'])
    expect(lines.join('\n')).toContain('TST-1 (job-1): no runtime')
  })

  it('runWorker ends a pause at once when told to stop, while idle or between recovery tries', async () => {
    for (const listRunning of [() => Promise.resolve([]), () => Promise.reject(new Error('down'))]) {
      const stop = new AbortController()
      const delay: Delay = (ms) => {
        void Promise.resolve().then(() => stop.abort())
        return never(ms)
      }
      const { all } = deps({ take: () => Promise.resolve(null), listRunning, delay })

      await expect(runWorker(all, stop.signal)).resolves.toBeUndefined()
    }
  })

  it('runWorker logs a failed query by its code only, without its parameters', async () => {
    const secret = 'TST-42 hidden ticket text'
    const failedQuery = () =>
      new DrizzleQueryError(
        'select * from jobs where id = $1',
        [secret],
        Object.assign(new Error('conn'), { code: '57P01' }),
      )

    const recoveryStop = new AbortController()
    const recovery = deps({
      listRunning: () => {
        recoveryStop.abort()
        return Promise.reject(failedQuery())
      },
    })
    await runWorker(recovery.all, recoveryStop.signal)
    const recoveryLog = recovery.lines.join('\n')
    expect(recoveryLog).toContain('recovery failed')
    expect(recoveryLog).toContain('error 57P01')
    expect(recoveryLog).not.toContain(secret)
    expect(recoveryLog).not.toContain('Failed query')

    const workStop = new AbortController()
    let takes = 0
    const work = deps({
      take: () => {
        if (++takes === 1) return Promise.reject(failedQuery())
        workStop.abort()
        return Promise.resolve(null)
      },
    })
    await runWorker(work.all, workStop.signal)
    const workLog = work.lines.join('\n')
    expect(workLog).toContain('worker error')
    expect(workLog).toContain('error 57P01')
    expect(workLog).not.toContain(secret)
    expect(workLog).not.toContain('Failed query')
  })

  it('runWorker logs an error, waits and carries on', async () => {
    const stop = new AbortController()
    let takes = 0
    const { all, lines } = deps({
      take: () => {
        if (++takes === 1) return Promise.reject(new Error('connection lost'))
        stop.abort()
        return Promise.resolve(null)
      },
    })
    await runWorker(all, stop.signal)
    expect(takes).toBe(2)
    expect(lines.join('\n')).toContain('connection lost')
  })
})

describe('writeOnlyWhileLocked', () => {
  it('writeOnlyWhileLocked releases no run once the lock is lost', async () => {
    const release = vi.fn(() => Promise.resolve())
    const { all } = deps({ release })

    await expect(writeOnlyWhileLocked(all, () => false).release(job)).rejects.toThrow(/lock is lost/)

    expect(release).not.toHaveBeenCalled()
  })

  it('writeOnlyWhileLocked refuses to take or move a job once the lock is lost', async () => {
    const take = vi.fn(() => Promise.resolve(job))
    const { all, moves } = deps({ take })
    let held = true
    const guarded = writeOnlyWhileLocked(all, () => held)
    await expect(guarded.take(NOW)).resolves.toBe(job)

    held = false
    await expect(guarded.take(NOW)).rejects.toThrow(/lock is lost/)
    await expect(guarded.move('job-1', { to: 'done', attempt: 0, nextRunAt: null }, NOW)).rejects.toThrow(
      /lock is lost/,
    )

    expect(take).toHaveBeenCalledTimes(1)
    expect(moves).toEqual([])
  })

  it('writeOnlyWhileLocked kills no run once the lock is lost, since another worker may be running that job', async () => {
    const stop = new AbortController()
    const kill = vi.fn(() => Promise.resolve())
    let held = true
    const losingTheLock: AgentRunner = (running, signal) => {
      held = false
      return untilAborted(running, signal)
    }
    const { all, moves, lines } = deps({ runner: stopDuring(stop, losingTheLock), kill, delay: never })

    const guarded = writeOnlyWhileLocked(all, () => held)
    const run = runOnce(guarded, stop.signal)
    await run.catch(() => {})

    expect(kill).not.toHaveBeenCalled()
    await expect(run).resolves.toBe(true)
    expect(moves).toEqual([])
    expect(lines.join('\n')).toContain('kill failed (the worker lock is lost')
  })
})

describe('waitForLock', () => {
  const live = () => new AbortController().signal
  const quiet = { delay: () => Promise.resolve(), log: () => {} }

  it('waitForLock returns the lock without logging or waiting', async () => {
    const delay = vi.fn(() => Promise.resolve())
    const log = vi.fn()

    await expect(waitForLock(() => Promise.resolve('lock'), { delay, log }, live())).resolves.toEqual({
      status: 'locked',
      lock: 'lock',
    })
    expect(delay).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalled()
  })

  it('waitForLock reports another worker holds the lock without retrying', async () => {
    const attempt = vi.fn(() => Promise.resolve(null))
    const delay = vi.fn(() => Promise.resolve())

    await expect(waitForLock(attempt, { delay, log: () => {} }, live())).resolves.toEqual({ status: 'held' })
    expect(attempt).toHaveBeenCalledTimes(1)
    expect(delay).not.toHaveBeenCalled()
  })

  it('waitForLock logs each failure and retries with doubling waits capped at one minute, without an attempt limit', async () => {
    const waits: number[] = []
    const lines: string[] = []
    let attempts = 0

    const result = await waitForLock(
      () => {
        attempts += 1
        if (attempts <= 70) {
          return Promise.reject(
            Object.assign(new Error(`connect ECONNREFUSED attempt ${attempts}`), { code: 'ECONNREFUSED' }),
          )
        }
        return Promise.resolve('lock')
      },
      {
        delay: (ms) => {
          waits.push(ms)
          return Promise.resolve()
        },
        log: (line) => lines.push(line),
      },
      live(),
    )

    expect(result).toEqual({ status: 'locked', lock: 'lock' })
    expect(attempts).toBe(71)
    expect(LOCK_RETRY_INITIAL_MS).toBe(1_000)
    expect(LOCK_RETRY_MAX_MS).toBe(60_000)
    expect(waits.slice(0, 7)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000])
    expect(waits.slice(7).every((ms) => ms === 60_000)).toBe(true)
    expect(lines).toHaveLength(70)
    expect(lines[0]).toContain('cannot take the worker lock, retrying in 1s')
    expect(lines[0]).toContain('ECONNREFUSED attempt 1')
    expect(lines[69]).toContain('retrying in 60s')
    expect(lines[69]).toContain('attempt 70')
  })

  it('waitForLock hides URL or credentials in retry and fatal messages', async () => {
    const lines: string[] = []
    let attempts = 0
    await waitForLock(
      () => {
        attempts += 1
        if (attempts === 1) {
          return Promise.reject(
            Object.assign(new Error('cannot open postgres://user:s3cret@db.example/steward'), { code: 'ECONNREFUSED' }),
          )
        }
        return Promise.resolve('lock')
      },
      { delay: () => Promise.resolve(), log: (line) => lines.push(line) },
      live(),
    )
    expect(lines[0]).toContain('cannot open')
    expect(lines[0]).not.toContain('s3cret')
    expect(lines[0]).not.toContain('postgres://')

    const fatal = await waitForLock(
      () =>
        Promise.reject(Object.assign(new Error('bad postgres://user:s3cret@db.example/steward'), { code: '3D000' })),
      quiet,
      live(),
    )
    expect(fatal).toEqual({ status: 'fatal', reason: 'bad <url>' })
  })

  it('waitForLock returns fatal without retrying a non-transient error', async () => {
    const fatal = [
      Object.assign(new Error('password authentication failed'), { code: '28P01' }),
      Object.assign(new Error('database does not exist'), { code: '3D000' }),
      Object.assign(new Error('permission denied'), { code: '42501' }),
      Object.assign(new Error('unrecognized configuration parameter'), { code: '42704' }),
      Object.assign(new TypeError('Invalid URL'), { code: 'ERR_INVALID_URL' }),
      new Error('something unexpected'),
    ]
    for (const error of fatal) {
      const attempt = vi.fn(() => Promise.reject(error))
      const delay = vi.fn(() => Promise.resolve())
      const log = vi.fn()

      await expect(waitForLock(attempt, { delay, log }, live())).resolves.toEqual({
        status: 'fatal',
        reason: error.message,
      })
      expect(attempt).toHaveBeenCalledTimes(1)
      expect(delay).not.toHaveBeenCalled()
      expect(log).not.toHaveBeenCalled()
    }
  })

  it('waitForLock retries the allow-listed transient codes and timeout messages', async () => {
    const codes = ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH']
    const sqlCodes = ['08000', '08006', '08P01', '57P01', '57P02', '57P03', '53300']
    const errors = [
      ...[...codes, ...sqlCodes].map((code) => Object.assign(new Error('open failed'), { code })),
      new Error('timeout expired'),
      new Error('Connection terminated unexpectedly'),
    ]
    for (const error of errors) {
      let attempts = 0
      const result = await waitForLock(
        () => (++attempts === 1 ? Promise.reject(error) : Promise.resolve('lock')),
        quiet,
        live(),
      )
      expect(result).toEqual({ status: 'locked', lock: 'lock' })
    }
  })

  it('waitForLock ends at once with stopped when the signal aborts during a wait', async () => {
    const stop = new AbortController()
    const attempt = vi.fn(() =>
      Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })),
    )
    let waitedWith: AbortSignal | undefined

    const result = await waitForLock(
      attempt,
      {
        delay: (_ms, signal) => {
          waitedWith = signal
          stop.abort()
          return Promise.resolve()
        },
        log: () => {},
      },
      stop.signal,
    )

    expect(result).toEqual({ status: 'stopped' })
    expect(waitedWith).toBe(stop.signal)
    expect(attempt).toHaveBeenCalledTimes(1)
  })

  it('waitForLock returns stopped without attempting when the signal is already aborted', async () => {
    const stop = new AbortController()
    stop.abort()
    const attempt = vi.fn(() => Promise.resolve('lock'))

    await expect(waitForLock(attempt, quiet, stop.signal)).resolves.toEqual({ status: 'stopped' })
    expect(attempt).not.toHaveBeenCalled()
  })
})
