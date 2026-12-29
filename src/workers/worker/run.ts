import { failureMove, interruptedMove, successMove, type Job } from '../../modules/jobs'
import type { AgentRunner, RunResult } from '../../modules/runner'
import { withTimeout } from '../../platform/delay'
import { killRun, labelOf, message, recover, type RecoveryDeps } from './recover'

/** How long the worker waits when no job is due, or after an error. */
export const IDLE_MS = 5_000
/** How long a stop waits for the runner to end before it gives the job up. */
export const ABORT_GRACE_MS = 20_000

export type WorkerDeps = RecoveryDeps & {
  claim: (now: Date) => Promise<Job | null>
  runner: AgentRunner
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

async function runSafely(runner: AgentRunner, job: Job, signal: AbortSignal): Promise<RunResult> {
  try {
    return await runner(job, signal)
  } catch (error) {
    return { ok: false, failure: { kind: 'infra', reason: message(error) } }
  }
}

/** `work`'s value, or null when `signal` has aborted by the time the value would be used. */
async function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T | null> {
  let wake = () => {}
  const aborted = new Promise<null>((resolve) => {
    wake = () => resolve(null)
    signal.addEventListener('abort', wake)
    if (signal.aborted) wake()
  })
  try {
    const value = await Promise.race([work, aborted])
    return signal.aborted ? null : value
  } finally {
    signal.removeEventListener('abort', wake)
  }
}

/** Queues a run cut off by a stop again, at once and without using an attempt. */
async function requeueStopped(deps: WorkerDeps, job: Job): Promise<void> {
  await deps.move(job.id, interruptedMove(job), deps.now())
  deps.log(`${labelOf(job)}: queued again (stopped)`)
}

/**
 * Ends a run the stop cut off. The job is queued again only when the runner has ended and the kill
 * confirms nothing is left. Otherwise it stays `running`, and startup recovery deals with it.
 */
async function endStoppedRun(deps: WorkerDeps, job: Job, run: Promise<RunResult>): Promise<void> {
  const ended = await withTimeout(run, ABORT_GRACE_MS, deps.delay).then(
    () => true,
    () => false,
  )
  try {
    await killRun(deps, job)
  } catch (error) {
    deps.log(`${labelOf(job)}: kill failed (${message(error)}), left running for recovery`)
    return
  }
  if (ended) await requeueStopped(deps, job)
  else deps.log(`${labelOf(job)}: the runner ignored the stop, left running for recovery`)
}

/**
 * Claims one due job, runs it and records the result. Returns false when no job was due.
 * A runner that throws counts as an `infra` failure, so the job does not stay `running`.
 * When `stop` aborts before the result is in hand, the run is cut off and the job is queued again
 * (`endStoppedRun`). A result already being written is written.
 * Errors from `claim` and `move` are thrown to the caller.
 */
export async function runOnce(deps: WorkerDeps, stop: AbortSignal): Promise<boolean> {
  const job = await deps.claim(deps.now())
  if (!job) return false
  // The stop arrived while the claim was in flight: start no run.
  if (stop.aborted) {
    await requeueStopped(deps, job)
    return true
  }
  const label = labelOf(job)
  deps.log(`${label}: running`)

  const run = runSafely(deps.runner, job, stop)
  const result = await unlessAborted(run, stop)
  if (!result) {
    await endStoppedRun(deps, job, run)
    return true
  }
  const now = deps.now()
  const move = result.ok ? successMove(job) : failureMove(job, result.failure, now)
  const why = result.ok ? '' : ` (${result.failure.kind}: ${result.failure.reason})`
  await deps.move(job.id, move, now)
  deps.log(`${label}: ${move.to}${why}`)
  return true
}

/**
 * Recovers the jobs left `running` by an earlier worker, then runs jobs one after another until
 * `stop` aborts, which also cuts off the run in hand. Nothing is claimed before recovery succeeds.
 * Waits `IDLE_MS` when nothing is due. An error is logged and waited out, never fatal.
 */
export async function runWorker(deps: WorkerDeps, stop: AbortSignal): Promise<void> {
  const pause = () => unlessAborted(deps.delay(IDLE_MS), stop)
  while (!stop.aborted) {
    try {
      await recover(deps, stop)
      break
    } catch (error) {
      deps.log(`recovery failed: ${message(error)}`)
    }
    if (!stop.aborted) await pause()
  }
  while (!stop.aborted) {
    try {
      if (await runOnce(deps, stop)) continue
    } catch (error) {
      deps.log(`worker error: ${message(error)}`)
    }
    if (!stop.aborted) await pause()
  }
}
