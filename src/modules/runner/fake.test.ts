import { describe, expect, it } from 'vitest'
import type { Job } from '../jobs'
import { fakeKiller, fakeRunner } from './fake'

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
