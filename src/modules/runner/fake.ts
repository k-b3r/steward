import type { Delay } from '../../platform/delay'
import type { Job } from '../jobs'
import type { AgentKiller, AgentRunner, RunResult } from './types'

/** The longest a fake run can be made to take. */
const MAX_FAKE_RUN_SECONDS = 3_600

/** A runner that runs no agent: it answers with `script(job)`, success by default. */
export function fakeRunner(script: (job: Job) => RunResult = () => ({ ok: true })): AgentRunner {
  return (job) => Promise.resolve(script(job))
}

/**
 * The seconds each fake run takes, from the `FAKE_RUN_SECONDS` setting: 0 when unset or empty. Null when
 * it is not a whole number from 0 to 3600.
 */
export function parseFakeRunSeconds(value: string | undefined): number | null {
  if (!value) return 0
  if (!/^\d+$/.test(value) || Number(value) > MAX_FAKE_RUN_SECONDS) return null
  return Number(value)
}

/**
 * `runner`, after `ms` of pretend work. A stop or a cancel can then be tried by hand before a real runner
 * exists. A signal that aborts during the wait ends it at once, and `runner` is never started: the answer
 * is an `infra` failure, which the worker drops. With `ms` 0 it is `runner` itself.
 */
export function slowRunner(runner: AgentRunner, ms: number, wait: Delay): AgentRunner {
  if (ms === 0) return runner
  return async (job, signal) => {
    await wait(ms, signal)
    if (signal.aborted) return { ok: false, failure: { kind: 'infra', reason: 'aborted before the run started' } }
    return runner(job, signal)
  }
}

/** Stands in until a real runner exists: the fake starts nothing, so nothing is ever left to kill. */
export const fakeKiller: AgentKiller = () => Promise.resolve()
