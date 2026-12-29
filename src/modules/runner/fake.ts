import type { Job } from '../jobs'
import type { AgentKiller, AgentRunner, RunResult } from './types'

/** A runner that runs no agent: it answers with `script(job)`, success by default. */
export function fakeRunner(script: (job: Job) => RunResult = () => ({ ok: true })): AgentRunner {
  return (job) => Promise.resolve(script(job))
}

/** Stands in until a real runner exists: the fake starts nothing, so nothing is ever left to kill. */
export const fakeKiller: AgentKiller = () => Promise.resolve()
