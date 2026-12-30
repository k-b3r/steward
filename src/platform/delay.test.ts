import { afterEach, describe, expect, it, vi } from 'vitest'
import { delay } from './delay'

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
