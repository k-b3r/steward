import { describe, expect, it } from 'vitest'
import type { Job } from '../jobs'
import { fakeRunner } from './fake'

const job = { id: 'job-1' } as Job

describe('fakeRunner', () => {
  it('fakeRunner succeeds by default', async () => {
    await expect(fakeRunner()(job)).resolves.toEqual({ ok: true })
  })

  it('fakeRunner answers with what the script returns for the job', async () => {
    const runner = fakeRunner((j) => ({ ok: false, failure: { kind: 'setup', reason: j.id } }))
    await expect(runner(job)).resolves.toEqual({ ok: false, failure: { kind: 'setup', reason: 'job-1' } })
  })
})
