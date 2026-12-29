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
})
