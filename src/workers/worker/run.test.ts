import { describe, expect, it, vi } from 'vitest'
import type { Job, Move } from '../../modules/jobs'
import { fakeRunner } from '../../modules/runner'
import {
  IDLE_MS,
  LOCK_RETRY_INITIAL_MS,
  LOCK_RETRY_MAX_MS,
  runOnce,
  runWorker,
  waitForLock,
  writeOnlyWhileLocked,
  type WorkerDeps,
} from './run'

const NOW = new Date('2026-11-21T09:00:00Z')
const job = { id: 'job-1', state: 'running', attempt: 0, maxAttempts: 3, workItem: { ticketKey: 'TST-1' } } as Job

function deps(over: Partial<WorkerDeps> = {}) {
  const moves: Move[] = []
  const lines: string[] = []
  const all: WorkerDeps = {
    claim: () => Promise.resolve(job),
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

describe('runOnce', () => {
  it('runOnce returns false and runs nothing when no job is due', async () => {
    const runner = vi.fn()
    const { all, moves } = deps({ claim: () => Promise.resolve(null), runner })
    await expect(runOnce(all)).resolves.toBe(false)
    expect(runner).not.toHaveBeenCalled()
    expect(moves).toEqual([])
  })

  it('runOnce moves a successful job to done', async () => {
    const { all, moves } = deps()
    await expect(runOnce(all)).resolves.toBe(true)
    expect(moves).toEqual([{ to: 'done', attempt: 0, nextRunAt: null }])
  })

  it('runOnce requeues an infra failure and logs its reason', async () => {
    const failure = { kind: 'infra' as const, reason: 'out of memory' }
    const { all, moves, lines } = deps({ runner: fakeRunner(() => ({ ok: false, failure })) })
    await runOnce(all)
    expect(moves).toMatchObject([{ to: 'queued', attempt: 1, failure }])
    expect(lines.join('\n')).toContain('out of memory')
  })

  it('runOnce records a runner that throws as an infra failure', async () => {
    const { all, moves } = deps({ runner: () => Promise.reject(new Error('container vanished')) })
    await runOnce(all)
    expect(moves).toMatchObject([{ to: 'queued', failure: { kind: 'infra', reason: 'container vanished' } }])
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

describe('waitForLock', () => {
  it('waitForLock returns the lock without logging or waiting', async () => {
    const delay = vi.fn(() => Promise.resolve())
    const log = vi.fn()

    await expect(
      waitForLock(() => Promise.resolve('lock'), { delay, log }, new AbortController().signal),
    ).resolves.toEqual({
      status: 'locked',
      lock: 'lock',
    })
    expect(delay).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalled()
  })

  it('waitForLock reports another worker holds the lock without retrying', async () => {
    const attempt = vi.fn(() => Promise.resolve(null))
    const delay = vi.fn(() => Promise.resolve())

    await expect(waitForLock(attempt, { delay, log: () => {} }, new AbortController().signal)).resolves.toEqual({
      status: 'held',
    })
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
        if (attempts <= 70) return Promise.reject(new Error(`connect ECONNREFUSED attempt ${attempts}`))
        return Promise.resolve('lock')
      },
      {
        delay: (ms) => {
          waits.push(ms)
          return Promise.resolve()
        },
        log: (line) => lines.push(line),
      },
      new AbortController().signal,
    )

    expect(result).toEqual({ status: 'locked', lock: 'lock' })
    expect(attempts).toBe(71)
    expect(LOCK_RETRY_INITIAL_MS).toBe(1_000)
    expect(LOCK_RETRY_MAX_MS).toBe(60_000)
    expect(waits.slice(0, 7)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000])
    expect(waits.slice(7).every((ms) => ms === 60_000)).toBe(true)
    expect(lines).toHaveLength(70)
    expect(lines[0]).toContain('database unreachable, retrying in 1s')
    expect(lines[0]).toContain('ECONNREFUSED attempt 1')
    expect(lines[69]).toContain('retrying in 60s')
    expect(lines[69]).toContain('attempt 70')
  })

  it('waitForLock hides a URL or credentials in the error it logs', async () => {
    const lines: string[] = []
    let attempts = 0

    await waitForLock(
      () => {
        attempts += 1
        if (attempts === 1) return Promise.reject(new Error('cannot open postgres://user:s3cret@db.example/steward'))
        return Promise.resolve('lock')
      },
      { delay: () => Promise.resolve(), log: (line) => lines.push(line) },
      new AbortController().signal,
    )

    expect(lines[0]).toContain('cannot open')
    expect(lines[0]).not.toContain('s3cret')
    expect(lines[0]).not.toContain('postgres://')
  })

  it('waitForLock ends at once with stopped when the signal aborts during a wait', async () => {
    const stop = new AbortController()
    const attempt = vi.fn(() => Promise.reject(new Error('connect ECONNREFUSED')))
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

    await expect(waitForLock(attempt, { delay: () => Promise.resolve(), log: () => {} }, stop.signal)).resolves.toEqual(
      {
        status: 'stopped',
      },
    )
    expect(attempt).not.toHaveBeenCalled()
  })
})
