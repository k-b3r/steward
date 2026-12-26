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
})
