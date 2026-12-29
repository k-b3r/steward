import { failureMove, successMove, type Job, type Move } from '../../modules/jobs'
import type { AgentRunner, RunResult } from '../../modules/runner'
import type { Delay } from '../../platform/delay'

/** How long the worker waits when no job is due, or after an error. */
export const IDLE_MS = 5_000

export type WorkerDeps = {
  claim: (now: Date) => Promise<Job | null>
  move: (id: string, move: Move, now: Date) => Promise<Job>
  runner: AgentRunner
  now: () => Date
  delay: Delay
  log: (line: string) => void
}

/**
 * `deps` with every job write refused once the worker lock is lost, since another worker may own
 * the jobs by then. The job stays `running`, for that worker or the next start to deal with.
 */
export function writeOnlyWhileLocked(deps: WorkerDeps, holdsLock: () => boolean): WorkerDeps {
  const guard = <T>(write: () => Promise<T>) =>
    holdsLock() ? write() : Promise.reject(new Error('the worker lock is lost, nothing is written'))
  return {
    ...deps,
    claim: (now) => guard(() => deps.claim(now)),
    move: (id, move, now) => guard(() => deps.move(id, move, now)),
  }
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

async function runSafely(runner: AgentRunner, job: Job): Promise<RunResult> {
  try {
    return await runner(job)
  } catch (error) {
    return { ok: false, failure: { kind: 'infra', reason: message(error) } }
  }
}

/**
 * Claims one due job, runs it and records the result. Returns false when no job was due.
 * A runner that throws counts as an `infra` failure, so the job does not stay `running`.
 * Errors from `claim` and `move` are thrown to the caller.
 */
export async function runOnce(deps: WorkerDeps): Promise<boolean> {
  const job = await deps.claim(deps.now())
  if (!job) return false
  const label = `job ${job.workItem.ticketKey} (${job.id})`
  deps.log(`${label}: running`)

  const result = await runSafely(deps.runner, job)
  const now = deps.now()
  const move = result.ok ? successMove(job) : failureMove(job, result.failure, now)
  const why = result.ok ? '' : ` (${result.failure.kind}: ${result.failure.reason})`
  await deps.move(job.id, move, now)
  deps.log(`${label}: ${move.to}${why}`)
  return true
}

/**
 * Runs jobs one after another until `signal` aborts; the job in hand is finished first.
 * Waits `IDLE_MS` when nothing is due. An error is logged and waited out, never fatal.
 */
export async function runWorker(deps: WorkerDeps, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    try {
      if (await runOnce(deps)) continue
    } catch (error) {
      deps.log(`worker error: ${message(error)}`)
    }
    if (!signal.aborted) await deps.delay(IDLE_MS)
  }
}
