import { Writable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { flushed } from './flush'

const tick = () => new Promise((resolve) => setImmediate(resolve))

describe('flushed', () => {
  it('flushed resolves only once the stream has taken everything written before it', async () => {
    const taken: (() => void)[] = []
    const lagging = new Writable({ write: (_chunk, _encoding, done) => void taken.push(done) })
    lagging.write('last words')
    let settled = false
    const waiting = flushed(lagging).then(() => {
      settled = true
    })

    await tick()
    expect(settled).toBe(false)
    taken[0]!()
    await tick()
    expect(settled).toBe(false)
    taken[1]!()
    await waiting
  })
})
