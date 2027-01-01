import { failureMove, interruptedMove, successMove, type Job } from '../../modules/jobs'
import type { AgentRunner, RunResult } from '../../modules/runner'
import { withTimeout, type Delay } from '../../platform/delay'
import { killRun, labelOf, message, recover, releaseLeftRuns, type RecoveryDeps } from './recover'

/** How long the worker waits when no job is due, or after an error. */
export const IDLE_MS = 5_000
/** How long a stop waits for the runner to end before it gives the job up. */
export const ABORT_GRACE_MS = 20_000
/** How long the worker waits before its first retry to open the lock connection. */
export const LOCK_RETRY_INITIAL_MS = 1_000
/** The longest wait between retries to open the lock connection. */
export const LOCK_RETRY_MAX_MS = 60_000

export type WorkerDeps = RecoveryDeps & {
  claim: (now: Date) => Promise<Job | null>
  runner: AgentRunner
}

/**
 * `deps` with every job write, release and kill refused once the worker lock is lost, since another worker
 * may own the jobs and their runs by then. The job stays `running`, for that worker or the next
 * start to deal with.
 */
export function writeOnlyWhileLocked(deps: WorkerDeps, holdsLock: () => boolean): WorkerDeps {
  const guard = <T>(act: () => Promise<T>) =>
    holdsLock() ? act() : Promise.reject(new Error('the worker lock is lost, nothing is written or killed'))
  return {
    ...deps,
    claim: (now) => guard(() => deps.claim(now)),
    move: (id, move, now) => guard(() => deps.move(id, move, now)),
    release: (job) => guard(() => deps.release(job)),
    kill: (job) => guard(() => deps.kill(job)),
  }
}

const URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi

/** Error text for a log line, with any URL (which may hold a password) hidden. */
const safeMessage = (error: unknown) => message(error).replace(URL_PATTERN, '<url>')

const TRANSIENT_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  '57P01',
  '57P02',
  '57P03',
  '53300',
])
const TRANSIENT_MESSAGES = new Set(['timeout expired', 'Connection terminated unexpectedly'])

/**
 * True only for errors that may heal by trying again: connection-level network errors, a connect
 * timeout, Postgres connection exceptions (class 08), shutdown/restart and too many connections.
 * Bad credentials, a missing database, permissions and bad configuration are false.
 */
function isTransientLockError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (TRANSIENT_MESSAGES.has(error.message)) return true
  const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined
  if (!code) return false
  return code.startsWith('08') || TRANSIENT_CODES.has(code)
}

/** What happened while the worker tried to take its lock. */
export type LockWait<T> =
  { status: 'locked'; lock: T } | { status: 'held' } | { status: 'stopped' } | { status: 'fatal'; reason: string }

export type WaitForLockDeps = {
  delay: Delay
  log: (line: string) => void
}

/**
 * Calls `tryLock` until it returns a lock, returns null (another worker holds it), `stop` aborts,
 * or `tryLock` fails with a fatal error. A transient failure is logged and retried: waits start at
 * LOCK_RETRY_INITIAL_MS and double up to LOCK_RETRY_MAX_MS, with no limit on attempts. A fatal
 * failure returns at once with its redacted reason. A stop ends the wait at once.
 * Only the error message is logged, never the connection string.
 */
export async function waitForLock<T>(
  tryLock: () => Promise<T | null>,
  { delay, log }: WaitForLockDeps,
  stop: AbortSignal,
): Promise<LockWait<T>> {
  let waitMs = LOCK_RETRY_INITIAL_MS
  for (;;) {
    if (stop.aborted) return { status: 'stopped' }
    try {
      const lock = await tryLock()
      if (lock) return { status: 'locked', lock }
      return stop.aborted ? { status: 'stopped' } : { status: 'held' }
    } catch (error) {
      if (stop.aborted) return { status: 'stopped' }
      if (!isTransientLockError(error)) return { status: 'fatal', reason: safeMessage(error) }
      log(`cannot take the worker lock, retrying in ${waitMs / 1_000}s: ${safeMessage(error)}`)
    }
    if (stop.aborted) return { status: 'stopped' }
    await delay(waitMs, stop)
    if (stop.aborted) return { status: 'stopped' }
    waitMs = Math.min(waitMs * 2, LOCK_RETRY_MAX_MS)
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
 * When `stop` aborts before the result is in hand, the run is cut off (`endStoppedRun`): the job is
 * queued again only if the runner ends within `ABORT_GRACE_MS` and the kill confirms nothing is
 * left, else it stays `running` for startup recovery. A result already being written is written.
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
 * `stop` aborts, which also cuts off the run in hand. Nothing is claimed before recovery succeeds, or
 * while a run a cancel left behind cannot be confirmed stopped (`releaseLeftRuns`, before each claim).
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
      await releaseLeftRuns(deps, stop)
      if (!stop.aborted && (await runOnce(deps, stop))) continue
    } catch (error) {
      deps.log(`worker error: ${message(error)}`)
    }
    if (!stop.aborted) await pause()
  }
}
