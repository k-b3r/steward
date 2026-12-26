import type { Job } from '../jobs'
import type { AgentRunner, RunResult } from './types'

/** A runner that runs no agent: it answers with `script(job)`, success by default. */
export function fakeRunner(script: (job: Job) => RunResult = () => ({ ok: true })): AgentRunner {
  return (job) => Promise.resolve(script(job))
}
