import { ClaimError, type ClaimResult } from '../../modules/claim'
import { cancelMove, failureMove, interruptedMove, successMove, type Job } from '../../modules/jobs'
import type { AgentRunner, RunResult } from '../../modules/runner'
import { withTimeout, type Delay } from '../../platform/delay'
import type { TicketClaim } from './claim'
import { endRun, killRun, labelOf, message, recover, releaseLeftRuns, type RecoveryDeps } from './recover'

/** How long the worker waits when no job is due, or after an error. */
export const IDLE_MS = 5_000
/** How long a stop waits for the runner to end before it gives the job up. */
export const ABORT_GRACE_MS = 20_000
/** How often a running job is checked for a cancel. */
export const CANCEL_CHECK_MS = 2_000
/** How long the runner of a cancelled job gets to end before its containers are killed. */
export const CANCEL_GRACE_MS = 5_000
/** How long the worker waits before its first retry to open the lock connection. */
export const LOCK_RETRY_INITIAL_MS = 1_000
/** The longest wait between retries to open the lock connection. */
export const LOCK_RETRY_MAX_MS = 60_000

export type WorkerDeps = RecoveryDeps & {
  take: (now: Date) => Promise<Job | null>
  /** True while the job is still `running` on the run it was taken with. */
  isCurrentRun: (job: Job) => Promise<boolean>
  /** Marks a job's ticket as taken on GitHub before its run; null while the claim is off. */
  claim: TicketClaim | null
  runner: AgentRunner
}

/**
 * `deps` with every job write, ticket claim, release and kill refused once the worker lock is lost, since
 * another worker may own the jobs and their runs by then. The job stays `running`, for that worker or the
 * next start to deal with.
 */
export function writeOnlyWhileLocked(deps: WorkerDeps, holdsLock: () => boolean): WorkerDeps {
  const guard = <T>(act: () => Promise<T>) =>
    holdsLock() ? act() : Promise.reject(new Error('the worker lock is lost, nothing is written or killed'))
  const { claim } = deps
  return {
    ...deps,
    claim: claim && {
      ticket: (job, signal) => guard(() => claim.ticket(job, signal)),
      noteFailure: (job, signal) => guard(() => claim.noteFailure(job, signal)),
    },
    take: (now) => guard(() => deps.take(now)),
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

/** What came of a run: the agent's result, or the claim finding that the owner holds the ticket. */
type Outcome = RunResult | Extract<ClaimResult, { kind: 'owner' }>

/**
 * Claims the job's ticket, when the claim is on, then runs the agent. No agent runs for a ticket the owner
 * holds, nor once `signal` has aborted, which can happen while the claim is made.
 */
async function claimAndRun(deps: WorkerDeps, job: Job, signal: AbortSignal): Promise<Outcome> {
  if (deps.claim) {
    const claimed = await deps.claim.ticket(job, signal)
    if (claimed.kind === 'owner') return claimed
    // The worker drops what a run that was cut off answers.
    if (signal.aborted) return { ok: false, failure: { kind: 'infra', reason: 'aborted before the run started' } }
  }
  return deps.runner(job, signal)
}

/** `claimAndRun`, with what it throws as a failed run: of the claim's kind for a claim, else `infra`. */
async function runSafely(deps: WorkerDeps, job: Job, signal: AbortSignal): Promise<Outcome> {
  try {
    return await claimAndRun(deps, job, signal)
  } catch (error) {
    const kind = error instanceof ClaimError ? error.failure : 'infra'
    return { ok: false, failure: { kind, reason: message(error) } }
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
async function endStoppedRun(deps: WorkerDeps, job: Job, run: Promise<Outcome>): Promise<void> {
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
 * Aborts `cancelled` once `job` is no longer running on its own run: a person cancelled it. A check
 * that fails is logged once and tried again. Ends when `until` aborts.
 */
async function watchForCancel(deps: WorkerDeps, job: Job, cancelled: AbortController, until: AbortSignal) {
  let failing = false
  while (!until.aborted) {
    await deps.delay(CANCEL_CHECK_MS, until)
    if (until.aborted) return
    try {
      if (!(await deps.isCurrentRun(job))) return cancelled.abort()
      failing = false
    } catch (error) {
      if (!failing) deps.log(`${labelOf(job)}: cannot check for a cancel (${safeMessage(error)}), trying again`)
      failing = true
    }
  }
}

/** Kills what is left of a cancelled run and releases its job. A failed kill is left to `releaseLeftRuns`. */
async function endCancelledRun(deps: WorkerDeps, job: Job): Promise<void> {
  try {
    await endRun(deps, job)
  } catch (error) {
    deps.log(`${labelOf(job)}: its run is not confirmed stopped (${message(error)}), trying again before the next job`)
  }
}

/**
 * Stops the run of a job a person cancelled; nothing of its result is written. The runner gets
 * `CANCEL_GRACE_MS` to end, then whatever is left is killed. The job is released once the kill is
 * confirmed, whether or not the runner has settled, so one that ignores the cancel cannot hang the worker.
 */
async function stopCancelledRun(deps: WorkerDeps, job: Job, run: Promise<Outcome>): Promise<void> {
  deps.log(`${labelOf(job)}: cancelled, stopping its run`)
  // `run` never rejects, so only the grace running out can: either way the kill comes next.
  await withTimeout(run, CANCEL_GRACE_MS, deps.delay).catch(() => {})
  await endCancelledRun(deps, job)
}

/** True while the job is still on this run. A check that fails says yes: the move is refused if it is not. */
async function stillCurrent(deps: WorkerDeps, job: Job): Promise<boolean> {
  return deps.isCurrentRun(job).catch((error: unknown) => {
    deps.log(`${labelOf(job)}: cannot check for a cancel (${safeMessage(error)}), writing the result`)
    return true
  })
}

/** Ends the run of a job a person cancelled as its run ended: nothing of its result is written. */
async function dropResult(deps: WorkerDeps, job: Job): Promise<void> {
  deps.log(`${labelOf(job)}: cancelled, its result is dropped`)
  await endCancelledRun(deps, job)
}

/** Says on the ticket's pull request that the job failed. What cannot be said is logged: the job still moves. */
async function noteSafely(deps: WorkerDeps, claim: TicketClaim, job: Job, signal: AbortSignal): Promise<void> {
  try {
    await claim.noteFailure(job, signal)
  } catch (error) {
    deps.log(`${labelOf(job)}: cannot leave the failure comment (${safeMessage(error)})`)
  }
}

/** Cancels a job whose ticket the owner holds. No agent ran, so its run is released at once. */
async function cancelForOwner(deps: WorkerDeps, job: Job, reason: string): Promise<void> {
  // A taken job is `running`, so there is a move to make. It is refused once a person has changed the job.
  await deps.move(job.id, cancelMove(job)!, deps.now())
  deps.log(`${labelOf(job)}: cancelled, the owner holds the ticket (${reason})`)
  await endCancelledRun(deps, job)
}

/**
 * Takes one due job, runs it and records the result. Returns false when no job was due.
 * A runner that throws counts as an `infra` failure, so the job does not stay `running`.
 * When the claim is on, the ticket is claimed before the agent runs: a ticket the owner holds cancels the
 * job and runs no agent, and a claim that fails is a failed run of the claim's kind. A job that moves to
 * `failed` first gets its failure comment; an automatic retry gets none.
 * While the run goes on, the job is checked every `CANCEL_CHECK_MS`: once cancelled, the run is stopped
 * (`stopCancelledRun`) and no result is written, as when the cancel comes in just as the run ends.
 * When `stop` aborts before the result is in hand, the run is cut off (`endStoppedRun`): the job is
 * queued again only if the runner ends within `ABORT_GRACE_MS` and the kill confirms nothing is
 * left, else it stays `running` for startup recovery. A result already being written is written.
 * Errors from `take` and `move` are thrown to the caller.
 */
export async function runOnce(deps: WorkerDeps, stop: AbortSignal): Promise<boolean> {
  const job = await deps.take(deps.now())
  if (!job) return false
  // The stop arrived while the job was being taken: start no run.
  if (stop.aborted) {
    await requeueStopped(deps, job)
    return true
  }
  const label = labelOf(job)
  deps.log(`${label}: running`)

  const cancelled = new AbortController()
  const finished = new AbortController()
  const signal = AbortSignal.any([stop, cancelled.signal])
  const run = runSafely(deps, job, signal)
  void watchForCancel(deps, job, cancelled, AbortSignal.any([finished.signal, stop]))
  const result = await unlessAborted(run, signal)
  finished.abort()
  if (!result) {
    if (stop.aborted) await endStoppedRun(deps, job, run)
    else await stopCancelledRun(deps, job, run)
    return true
  }
  // A cancel can come in after the last check: its result is dropped.
  if (!(await stillCurrent(deps, job))) {
    await dropResult(deps, job)
    return true
  }
  if ('kind' in result) {
    await cancelForOwner(deps, job, result.reason)
    return true
  }
  const now = deps.now()
  const move = result.ok ? successMove(job) : failureMove(job, result.failure, now)
  const why = result.ok ? '' : ` (${result.failure.kind}: ${result.failure.reason})`
  if (move.to === 'failed' && deps.claim) {
    await noteSafely(deps, deps.claim, job, stop)
    // That takes a while, and a person may have cancelled the job meanwhile.
    if (!(await stillCurrent(deps, job))) {
      await dropResult(deps, job)
      return true
    }
  }
  await deps.move(job.id, move, now)
  deps.log(`${label}: ${move.to}${why}`)
  return true
}

/**
 * Recovers the jobs left `running` by an earlier worker, then runs jobs one after another until
 * `stop` aborts, which also cuts off the run in hand. Nothing is taken before recovery succeeds, or
 * while a run a cancel left behind cannot be confirmed stopped (`releaseLeftRuns`, before each take).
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
