import { afterEach, describe, expect, it, vi } from 'vitest'
import { delay, withTimeout, type Delay } from './delay'

afterEach(() => {
  vi.useRealTimers()
})

describe('delay', () => {
  it('delay resolves only after the given milliseconds have passed', async () => {
    vi.useFakeTimers()
    let done = false
    const waiting = delay(1000).then(() => {
      done = true
    })

    await vi.advanceTimersByTimeAsync(999)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await waiting
    expect(done).toBe(true)
  })

  it('delay resolves at once and starts no timer when the signal is already aborted', async () => {
    vi.useFakeTimers()
    const stop = new AbortController()
    stop.abort()

    await delay(60_000, stop.signal)

    expect(vi.getTimerCount()).toBe(0)
  })

  it('delay resolves at once and clears its timer when the signal aborts', async () => {
    vi.useFakeTimers()
    const stop = new AbortController()
    let done = false
    const waiting = delay(60_000, stop.signal).then(() => {
      done = true
    })

    await vi.advanceTimersByTimeAsync(1000)
    stop.abort()
    await waiting

    expect(done).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })
})

const never: Delay = () => new Promise(() => {})

describe('withTimeout', () => {
  it('withTimeout gives the value of work that settles in time', async () => {
    await expect(withTimeout(Promise.resolve('done'), 1000, never)).resolves.toBe('done')
  })

  it('withTimeout rejects once the wait is over and the work has not settled', async () => {
    const waits: number[] = []
    const over: Delay = (ms) => {
      waits.push(ms)
      return Promise.resolve()
    }

    await expect(withTimeout(new Promise(() => {}), 5000, over)).rejects.toThrow('timed out after 5000 ms')
    expect(waits).toEqual([5000])
  })

  it('withTimeout clears its timer once the work has settled, whether it succeeded or failed', async () => {
    vi.useFakeTimers()

    await withTimeout(Promise.resolve('done'), 1000, delay)
    await expect(withTimeout(Promise.reject(new Error('boom')), 1000, delay)).rejects.toThrow('boom')

    expect(vi.getTimerCount()).toBe(0)
  })
})
