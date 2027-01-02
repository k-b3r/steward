import { failureMove, type Job, type Move } from '../../modules/jobs'
import type { AgentKiller } from '../../modules/runner'
import { withTimeout, type Delay } from '../../platform/delay'
import type { TicketClaim } from './claim'

/** How long a kill may take before it counts as failed. */
export const KILL_TIMEOUT_MS = 20_000
const LEFT_RUNNING = { kind: 'infra', reason: 'the worker ended while the job was running' } as const

export type RecoveryDeps = {
  listRunning: () => Promise<Job[]>
  /** The jobs that are not `running` and still carry a run: a cancel not yet confirmed. */
  listLeftRuns: () => Promise<Job[]>
  /** Records that a job's run is gone, so the job may be claimed again. */
  release: (job: Job) => Promise<void>
  kill: AgentKiller
  move: (id: string, move: Move, now: Date) => Promise<Job>
  now: () => Date
  delay: Delay
  log: (line: string) => void
  /** The ticket claim, null or absent while the claim is off. */
  claim?: TicketClaim | null
  /** True while the job is still `running` on the run it was listed with; absent when unknown. */
  isCurrentRun?: (job: Job) => Promise<boolean>
}

export const message = (error: unknown) => (error instanceof Error ? error.message : String(error))
export const labelOf = (job: Job) => `job ${job.workItem.ticketKey} (${job.id})`

const URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi
const ERROR_CODE = /^[A-Z0-9_]+$/
const FAILED_QUERY = /^Failed query:/

/** True for Drizzle's query error, whose message holds the query and its parameters. */
function isQueryError(error: Error): boolean {
  return FAILED_QUERY.test(error.message) || ('query' in error && 'params' in error)
}

function errorCode(error: unknown): string | undefined {
  for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
    if ('code' in cause && typeof cause.code === 'string' && ERROR_CODE.test(cause.code)) return cause.code
  }
  return undefined
}

/**
 * Error text for a log line or a thrown report. A failed query hides its message and shows only
 * the error code, since its parameters can hold ticket text; any URL (which may hold a password) is
 * hidden too. Same rule as `describeError` in the intake poll.
 */
export function errorText(error: unknown): string {
  for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
    if (isQueryError(cause)) {
      const code = errorCode(error)
      return code ? `error ${code}` : 'failed query'
    }
  }
  return message(error).replace(URL_PATTERN, '<url>')
}

/** True unless `isCurrentRun` says the job was cancelled or cannot be checked. */
async function stillRunning(deps: RecoveryDeps, job: Job): Promise<boolean> {
  if (!deps.isCurrentRun) return true
  try {
    return await deps.isCurrentRun(job)
  } catch (error) {
    deps.log(`${labelOf(job)}: cannot check whether it is still running (${errorText(error)}), leaving no comment`)
    return false
  }
}

/** Kills what is left of a job's run. Rejects when that is not confirmed in time. */
export const killRun = (deps: Pick<RecoveryDeps, 'kill' | 'delay'>, job: Job) =>
  withTimeout(deps.kill(job), KILL_TIMEOUT_MS, deps.delay)

/** Kills what is left of a job's run, and only then releases the job. Rejects when the kill is not confirmed. */
export async function endRun(deps: Pick<RecoveryDeps, 'kill' | 'delay' | 'release' | 'log'>, job: Job): Promise<void> {
  await killRun(deps, job)
  await deps.release(job)
  deps.log(`${labelOf(job)}: its run is stopped`)
}

/**
 * Ends the runs a cancel left behind: no worker ran at the time, or a kill failed. Safe to run again:
 * a released job is not listed. Every run is tried, then the failures are thrown together. Stops taking
 * runs once `stop` aborts.
 */
export async function releaseLeftRuns(deps: RecoveryDeps, stop: AbortSignal): Promise<void> {
  const failed: string[] = []
  for (const job of await deps.listLeftRuns()) {
    if (stop.aborted) break
    try {
      await endRun(deps, job)
    } catch (error) {
      failed.push(`${labelOf(job)}: ${errorText(error)}`)
    }
  }
  if (failed.length > 0) throw new Error(failed.join('; '))
}

/**
 * Deals with every job left `running` by a worker that is gone: kills what is left of its run, then
 * records an `infra` failure, which queues it again or fails it when no attempt is left. A job failed
 * this way gets its failure comment first when the claim is on. Then ends the runs of cancelled jobs
 * (`releaseLeftRuns`).
 *
 * Call it only while holding the worker lock and before the first take, so no listed job has a live
 * worker. Safe to run again: a handled job is no longer `running`. A job whose kill or write fails
 * stays `running`; the others are still handled, then it throws. Stops taking jobs once `stop`
 * aborts, logs the ones it leaves, then throws any failures collected so far. An already aborted
 * `stop` does nothing; nothing is listed.
 */
export async function recover(deps: RecoveryDeps, stop: AbortSignal): Promise<void> {
  if (stop.aborted) return
  const failed: string[] = []
  const jobs = await deps.listRunning()
  for (const [index, job] of jobs.entries()) {
    if (stop.aborted) {
      deps.log(`stopping, left running for the next start: ${jobs.slice(index).map(labelOf).join(', ')}`)
      break
    }
    try {
      await killRun(deps, job)
      const now = deps.now()
      // `from`: a job cancelled since it was listed must not be moved.
      const move = { ...failureMove(job, LEFT_RUNNING, now), from: 'running' as const }
      if (move.to === 'failed' && deps.claim && (await stillRunning(deps, job))) {
        try {
          await deps.claim.noteFailure(job, stop)
        } catch (error) {
          deps.log(`${labelOf(job)}: cannot leave the failure comment (${errorText(error)})`)
        }
      }
      await deps.move(job.id, move, now)
      deps.log(`${labelOf(job)}: was left running, now ${move.to}`)
    } catch (error) {
      failed.push(`${labelOf(job)}: ${errorText(error)}`)
    }
  }
  if (!stop.aborted) {
    await releaseLeftRuns(deps, stop).catch((error) => failed.push(errorText(error)))
  }
  if (failed.length > 0) throw new Error(failed.join('; '))
}
