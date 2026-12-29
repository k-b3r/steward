import { describe, expect, it, vi } from 'vitest'
import type { Job, Move } from '../../modules/jobs'
import { fakeRunner, type AgentRunner } from '../../modules/runner'
import type { Delay } from '../../platform/delay'
import { ABORT_GRACE_MS, IDLE_MS, runOnce, runWorker, writeOnlyWhileLocked, type WorkerDeps } from './run'

const NOW = new Date('2026-11-21T09:00:00Z')
const job = { id: 'job-1', state: 'running', attempt: 0, maxAttempts: 3, workItem: { ticketKey: 'TST-1' } } as Job

function deps(over: Partial<WorkerDeps> = {}) {
  const moves: Move[] = []
  const lines: string[] = []
  const all: WorkerDeps = {
    claim: () => Promise.resolve(job),
    listRunning: () => Promise.resolve([]),
    kill: () => Promise.resolve(),
    move: (_id, move) => {
      moves.push(move)
      return Promise.resolve(job)
    },
    runner: fakeRunner(),
    now: () => NOW,
    delay: () => Promise.resolve(),
    log: (line) => lines.push(line),
    ...over,
  }
  return { all, moves, lines }
}

const live = () => new AbortController().signal
const never: Delay = () => new Promise(() => {})
const REQUEUED: Move = { from: 'running', to: 'queued', attempt: 0, nextRunAt: null }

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
    const { all, moves } = deps({ claim: () => Promise.resolve(null), runner })
    await expect(runOnce(all, live())).resolves.toBe(false)
    expect(runner).not.toHaveBeenCalled()
    expect(moves).toEqual([])
  })

  it('runOnce moves a successful job to done', async () => {
    const { all, moves } = deps()
    await expect(runOnce(all, live())).resolves.toBe(true)
    expect(moves).toEqual([{ to: 'done', attempt: 0, nextRunAt: null }])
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

  it('a stop that arrives during the claim queues the job again without starting a run', async () => {
    const stop = new AbortController()
    const runner = vi.fn()
    const kill = vi.fn()
    const claim = () => {
      stop.abort()
      return Promise.resolve(job)
    }
    const { all, moves } = deps({ claim, runner, kill })

    await runOnce(all, stop.signal)

    expect(runner).not.toHaveBeenCalled()
    expect(kill).not.toHaveBeenCalled()
    expect(moves).toEqual([REQUEUED])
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

    expect(moves).toEqual([{ to: 'done', attempt: 0, nextRunAt: null }])
    expect(kill).not.toHaveBeenCalled()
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

describe('runWorker', () => {
  it('runWorker waits IDLE_MS when nothing is due and stops once aborted', async () => {
    const stop = new AbortController()
    const waits: number[] = []
    const { all } = deps({
      claim: () => Promise.resolve(null),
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
    const delay = vi.fn(() => Promise.resolve())
    let claims = 0
    const { all } = deps({
      claim: () => {
        if (++claims === 2) stop.abort()
        return Promise.resolve(job)
      },
      delay,
    })
    await runWorker(all, stop.signal)
    expect(claims).toBe(2)
    expect(delay).not.toHaveBeenCalled()
  })

  it('runWorker claims nothing until recovery has succeeded, retrying after IDLE_MS', async () => {
    const stop = new AbortController()
    const calls: string[] = []
    let lists = 0
    const { all, lines } = deps({
      listRunning: () => {
        calls.push('recover')
        return ++lists === 1 ? Promise.reject(new Error('connection lost')) : Promise.resolve([])
      },
      claim: () => {
        calls.push('claim')
        stop.abort()
        return Promise.resolve(null)
      },
      delay: (ms) => {
        calls.push(`wait ${ms}`)
        return Promise.resolve()
      },
    })

    await runWorker(all, stop.signal)

    expect(calls).toEqual(['recover', `wait ${IDLE_MS}`, 'recover', 'claim'])
    expect(lines.join('\n')).toContain('recovery failed: connection lost')
  })

  it('runWorker ends a pause at once when told to stop, while idle or between recovery tries', async () => {
    for (const listRunning of [() => Promise.resolve([]), () => Promise.reject(new Error('down'))]) {
      const stop = new AbortController()
      const delay: Delay = (ms) => {
        void Promise.resolve().then(() => stop.abort())
        return never(ms)
      }
      const { all } = deps({ claim: () => Promise.resolve(null), listRunning, delay })

      await expect(runWorker(all, stop.signal)).resolves.toBeUndefined()
    }
  })

  it('runWorker logs an error, waits and carries on', async () => {
    const stop = new AbortController()
    let claims = 0
    const { all, lines } = deps({
      claim: () => {
        if (++claims === 1) return Promise.reject(new Error('connection lost'))
        stop.abort()
        return Promise.resolve(null)
      },
    })
    await runWorker(all, stop.signal)
    expect(claims).toBe(2)
    expect(lines.join('\n')).toContain('connection lost')
  })
})

describe('writeOnlyWhileLocked', () => {
  it('writeOnlyWhileLocked refuses to claim or move a job once the lock is lost', async () => {
    const claim = vi.fn(() => Promise.resolve(job))
    const { all, moves } = deps({ claim })
    let held = true
    const guarded = writeOnlyWhileLocked(all, () => held)
    await expect(guarded.claim(NOW)).resolves.toBe(job)

    held = false
    await expect(guarded.claim(NOW)).rejects.toThrow(/lock is lost/)
    await expect(guarded.move('job-1', { to: 'done', attempt: 0, nextRunAt: null }, NOW)).rejects.toThrow(
      /lock is lost/,
    )

    expect(claim).toHaveBeenCalledTimes(1)
    expect(moves).toEqual([])
  })
})
