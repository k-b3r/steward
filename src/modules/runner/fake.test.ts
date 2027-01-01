import { describe, expect, it, vi } from 'vitest'
import type { Job } from '../jobs'
import type { Delay } from '../../platform/delay'
import { fakeKiller, fakeRunner, parseFakeRunSeconds, slowRunner } from './fake'

const job = { id: 'job-1' } as Job
const { signal } = new AbortController()

describe('fakeRunner', () => {
  it('fakeRunner succeeds by default', async () => {
    await expect(fakeRunner()(job, signal)).resolves.toEqual({ ok: true })
  })

  it('fakeRunner answers with what the script returns for the job', async () => {
    const runner = fakeRunner((j) => ({ ok: false, failure: { kind: 'setup', reason: j.id } }))
    await expect(runner(job, signal)).resolves.toEqual({ ok: false, failure: { kind: 'setup', reason: 'job-1' } })
  })
})

describe('fakeKiller', () => {
  it('fakeKiller confirms at once that nothing is left, since the fake starts nothing', async () => {
    await expect(fakeKiller(job)).resolves.toBeUndefined()
  })
})

describe('parseFakeRunSeconds', () => {
  it('parseFakeRunSeconds is 0 when the setting is unset or empty', () => {
    expect([parseFakeRunSeconds(undefined), parseFakeRunSeconds('')]).toEqual([0, 0])
  })

  it('parseFakeRunSeconds reads a whole number of seconds up to an hour', () => {
    expect([parseFakeRunSeconds('0'), parseFakeRunSeconds('60'), parseFakeRunSeconds('3600')]).toEqual([0, 60, 3600])
  })

  it.each(['-1', '1.5', '3601', '60s', ' 60', 'abc'])('parseFakeRunSeconds refuses %j', (value) => {
    expect(parseFakeRunSeconds(value)).toBeNull()
  })
})

describe('slowRunner', () => {
  it('slowRunner waits before it answers, and hands the signal to the wait', async () => {
    const wait = vi.fn<Delay>(() => Promise.resolve())

    await expect(slowRunner(fakeRunner(), 60_000, wait)(job, signal)).resolves.toEqual({ ok: true })

    expect(wait).toHaveBeenCalledWith(60_000, signal)
  })

  it('slowRunner does not run the runner once the signal aborted during the wait', async () => {
    const stop = new AbortController()
    const runner = vi.fn(fakeRunner())
    const wait: Delay = () => {
      stop.abort()
      return Promise.resolve()
    }

    const result = await slowRunner(runner, 60_000, wait)(job, stop.signal)

    expect(runner).not.toHaveBeenCalled()
    expect(result.ok).toBe(false)
  })

  it('slowRunner with no time to take does not wait at all', async () => {
    const wait = vi.fn<Delay>(() => Promise.resolve())

    await slowRunner(fakeRunner(), 0, wait)(job, signal)

    expect(wait).not.toHaveBeenCalled()
  })
})
