import { describe, expect, it, vi } from 'vitest'
import { jobPause, PAUSE_MS } from './pause'

const NOW = new Date('2026-11-21T09:00:00Z')
const after = (ms: number) => new Date(NOW.getTime() + ms)

describe('jobPause', () => {
  it('takes jobs until something holds it', async () => {
    const take = vi.fn(() => Promise.resolve('job'))
    const pause = jobPause(() => NOW, vi.fn())

    await expect(pause.take(take)(NOW)).resolves.toBe('job')
  })

  it('takes no job for an hour after a hold, and logs why', async () => {
    const take = vi.fn(() => Promise.resolve('job'))
    const log = vi.fn()
    const pause = jobPause(() => NOW, log)

    pause.hold('usage-limit')

    await expect(pause.take(take)(after(PAUSE_MS - 1))).resolves.toBeNull()
    expect(take).not.toHaveBeenCalled()
    await expect(pause.take(take)(after(PAUSE_MS))).resolves.toBe('job')
    expect(log).toHaveBeenCalledWith('no job is taken for 60 minutes: usage-limit')
  })
})
