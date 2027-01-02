import { ClaimError, type ClaimResult } from '../../modules/claim'
import { cancelMove, failureMove, interruptedMove, successMove, type Job, type Move } from '../../modules/jobs'
import type { AgentPause, AgentRunner, RunResult } from '../../modules/runner'
import { withTimeout, type Delay } from '../../platform/delay'
import type { TicketClaim } from './claim'
import { endRun, errorText, killRun, labelOf, message, recover, releaseLeftRuns, type RecoveryDeps } from './recover'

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
/** How many times the worker tries to write a result before it leaves the job `running` for recovery. */
export const RESULT_WRITE_ATTEMPTS = 5
/** How long the worker waits before its first retry to write a result. */
export const RESULT_RETRY_INITIAL_MS = 1_500

export type WorkerDeps = RecoveryDeps & {
  take: (now: Date) => Promise<Job | null>
  /** True while the job is still `running` on the run it was taken with. */
  isCurrentRun: (job: Job) => Promise<boolean>
  /** Marks a job's ticket as taken on GitHub before its run; null while the claim is off. */
  claim: TicketClaim | null
  runner: AgentRunner
  /** Removes every run container a worker before this one left. Called once, before recovery. */
  removeLeftovers: () => Promise<void>
  /** Takes no job for a while: a problem no job caused. */
  holdJobs: (reason: AgentPause) => void
}

/** The worker lock was lost: nothing more is written or killed, since another worker may own the jobs. */
class LockLostError extends Error {}

/**
 * `deps` with every job write, ticket claim, release and kill refused once the worker lock is lost, since
 * another worker may own the jobs and their runs by then. The job stays `running`, for that worker or the
 * next start to deal with.
 */
export function writeOnlyWhileLocked(deps: WorkerDeps, holdsLock: () => boolean): WorkerDeps {
  const guard = <T>(act: () => Promise<T>) =>
    holdsLock() ? act() : Promise.reject(new LockLostError('the worker lock is lost, nothing is written or killed'))
  const { claim } = deps
  return {
    ...deps,
    claim: claim && {
      ticket: (job, signal) => guard(() => claim.ticket(job, signal)),
      noteFailure: (job, signal) => guard(() => claim.noteFailure(job, signal)),
      noteSubagent: (job, signal) => guard(() => claim.noteSubagent(job, signal)),
      holds: (job, signal) => guard(() => claim.holds(job, signal)),
    },
    removeLeftovers: () => guard(() => deps.removeLeftovers()),
    take: (now) => guard(() => deps.take(now)),
    move: (id, move, now) => guard(() => deps.move(id, move, now)),
    release: (job) => guard(() => deps.release(job)),
    kill: (job) => guard(() => deps.kill(job)),
  }
}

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
const TRANSIENT_MESSAGES = new Set([
  'timeout expired',
  'Connection terminated unexpectedly',
  'Connection terminated',
  'Connection terminated due to connection timeout',
  'timeout exceeded when trying to connect',
  'Query read timeout',
  'connection lost',
])

/**
 * True only for errors that may heal by trying again: connection-level network errors, a connect
 * timeout, Postgres connection exceptions (class 08), shutdown/restart and too many connections.
 * Bad credentials, a missing database, permissions, a constraint and bad configuration are false.
 * Looks at the cause chain too, since a failed query wraps the driver's error.
 */
function isTransientError(error: unknown): boolean {
  for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
    if (TRANSIENT_MESSAGES.has(cause.message)) return true
    const code = 'code' in cause && typeof cause.code === 'string' ? cause.code : undefined
    if (code && (code.startsWith('08') || TRANSIENT_CODES.has(code))) return true
  }
  return false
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
      if (!isTransientError(error)) return { status: 'fatal', reason: errorText(error) }
      log(`cannot take the worker lock, retrying in ${waitMs / 1_000}s: ${errorText(error)}`)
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
async function requeueStopped(deps: WorkerDeps, job: Job, stop: AbortSignal): Promise<void> {
  await writeMove(deps, job, interruptedMove(job), deps.now(), stop)
  deps.log(`${labelOf(job)}: queued again (stopped)`)
}

/** Kills what is left of a run. False, leaving the job `running` for recovery, when that is not confirmed. */
async function killedOrLeft(deps: WorkerDeps, job: Job): Promise<boolean> {
  try {
    await killRun(deps, job)
    return true
  } catch (error) {
    deps.log(`${labelOf(job)}: kill failed (${errorText(error)}), left running for recovery`)
    return false
  }
}

/**
 * Ends a run the stop cut off. The job is queued again only when the runner has ended and the kill
 * confirms nothing is left. Otherwise it stays `running`, and startup recovery deals with it.
 */
async function endStoppedRun(deps: WorkerDeps, job: Job, run: Promise<Outcome>, stop: AbortSignal): Promise<void> {
  const ended = await withTimeout(run, ABORT_GRACE_MS, deps.delay).then(
    () => true,
    () => false,
  )
  if (!(await killedOrLeft(deps, job))) return
  if (ended) await requeueStopped(deps, job, stop)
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
      if (!failing) deps.log(`${labelOf(job)}: cannot check for a cancel (${errorText(error)}), trying again`)
      failing = true
    }
  }
}

/** Kills what is left of a cancelled run and releases its job. A failed kill is left to `releaseLeftRuns`. */
async function endCancelledRun(deps: WorkerDeps, job: Job): Promise<void> {
  try {
    await endRun(deps, job)
  } catch (error) {
    deps.log(
      `${labelOf(job)}: its run is not confirmed stopped (${errorText(error)}), trying again before the next job`,
    )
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
    deps.log(`${labelOf(job)}: cannot check for a cancel (${errorText(error)}), writing the result`)
    return true
  })
}

/** Like `stillCurrent`, for a write retry: a check that fails says yes and lets the write try again. */
async function stillOnRun(deps: WorkerDeps, job: Job): Promise<boolean> {
  return deps.isCurrentRun(job).catch(() => true)
}

/**
 * Writes the move for a job the worker still runs, trying again with doubling waits if the write fails.
 * Throws at once when no retry can help: the worker lock is lost, or the job is no longer running on
 * this run (a cancel or a newer run). After `RESULT_WRITE_ATTEMPTS` tries it throws the last error and
 * leaves the job `running`, for the next start to recover. A move that landed before its answer was lost
 * fails the run check and its original error is thrown; if that check fails too, the retry is refused
 * as no longer the job's run.
 */
async function writeMove(deps: WorkerDeps, job: Job, move: Move, now: Date, stop: AbortSignal): Promise<void> {
  let waitMs = RESULT_RETRY_INITIAL_MS
  for (let attempt = 1; ; attempt++) {
    try {
      await deps.move(job.id, move, now)
      return
    } catch (error) {
      if (error instanceof LockLostError || attempt >= RESULT_WRITE_ATTEMPTS || !isTransientError(error)) throw error
      if (stop.aborted) throw error
      if (!(await stillOnRun(deps, job))) throw error
      deps.log(`${labelOf(job)}: write failed (${errorText(error)}), trying again in ${waitMs / 1_000}s`)
      await deps.delay(waitMs, stop)
      if (stop.aborted) throw error
      waitMs *= 2
      if (!(await stillOnRun(deps, job))) throw error
    }
  }
}

/** Ends the run of a job a person cancelled as its run ended: nothing of its result is written. */
async function dropResult(deps: WorkerDeps, job: Job): Promise<void> {
  deps.log(`${labelOf(job)}: cancelled, its result is dropped`)
  await endCancelledRun(deps, job)
}

/** The notes a finished run leaves on its pull request. */
type Notes = { subagentFailed: boolean; failed: boolean }

/**
 * Leaves the notes on the ticket's pull request. One that cannot be left is logged: the job still moves. False
 * when there was none to leave.
 */
async function leaveNotes(deps: WorkerDeps, job: Job, notes: Notes, signal: AbortSignal): Promise<boolean> {
  const { claim } = deps
  if (!claim) return false
  const wanted = [
    ...(notes.subagentFailed ? [{ name: 'sub-agent note', leave: claim.noteSubagent }] : []),
    ...(notes.failed ? [{ name: 'failure comment', leave: claim.noteFailure }] : []),
  ]
  for (const { name, leave } of wanted) {
    try {
      await leave(job, signal)
    } catch (error) {
      deps.log(`${labelOf(job)}: cannot leave the ${name} (${errorText(error)})`)
    }
  }
  return wanted.length > 0
}

/** Moves the job by the result of its run. A job that fails, or kept work of a failed sub-agent, is noted first. */
async function recordResult(deps: WorkerDeps, job: Job, result: Ended, stop: AbortSignal): Promise<void> {
  const now = deps.now()
  const move = result.ok ? successMove(job) : failureMove(job, result.failure, now)
  const why = result.ok ? '' : ` (${result.failure.kind}: ${result.failure.reason})`
  const noted = await leaveNotes(
    deps,
    job,
    { subagentFailed: result.subagentFailed === true, failed: move.to === 'failed' },
    stop,
  )
  // That takes a while, and a person may have cancelled the job meanwhile.
  if (noted && !(await stillCurrent(deps, job))) return dropResult(deps, job)
  await writeMove(deps, job, move, now, stop)
  deps.log(`${labelOf(job)}: ${move.to}${why}`)
}

/** Cancels a job whose ticket the owner holds. No agent ran, so its run is released at once. */
async function cancelForOwner(deps: WorkerDeps, job: Job, reason: string, stop: AbortSignal): Promise<void> {
  // A taken job is `running`, so there is a move to make. It is refused once a person has changed the job.
  await writeMove(deps, job, cancelMove(job)!, deps.now(), stop)
  deps.log(`${labelOf(job)}: cancelled, the owner holds the ticket (${reason})`)
  await endCancelledRun(deps, job)
}

/** A run's result that moves the job by its outcome, as opposed to a requeue or the owner's claim. */
type Ended = Extract<RunResult, { ok: true } | { failure: unknown }>

/** The login or usage limit a run hit, if any: the worker takes no job for a while then. */
function pauseOf(result: Outcome): AgentPause | undefined {
  if ('kind' in result) return undefined
  return 'requeue' in result ? result.requeue : result.pause
}

/**
 * Takes one due job, runs it and records the result. Returns false when no job was due.
 * A runner that throws counts as an `infra` failure, so the job does not stay `running`.
 * When the claim is on, the ticket is claimed before the agent runs: a ticket the owner holds cancels the
 * job and runs no agent, and a claim that fails is a failed run of the claim's kind. A job that moves to
 * `failed` first gets its failure comment; an automatic retry gets none. A kept run with a failed sub-agent
 * gets a note of that.
 * While the run goes on, the job is checked every `CANCEL_CHECK_MS`: once cancelled, the run is stopped
 * (`stopCancelledRun`) and no result is written, as when the cancel comes in just as the run ends.
 * When `stop` aborts before the result is in hand, the run is cut off (`endStoppedRun`): the job is
 * queued again only if the runner ends within `ABORT_GRACE_MS` and the kill confirms nothing is
 * left, else it stays `running` for startup recovery. A result already being written is written.
 * A run that ended is killed too, before the job moves: the move drops the run id. When that is not
 * confirmed, the job stays `running` for startup recovery.
 * A result that hit a login, usage limit or missing image holds job taking (`holdJobs`); a `requeue`
 * result queues the job again without using an attempt.
 * Errors from `take` and `move` are thrown to the caller.
 */
export async function runOnce(deps: WorkerDeps, stop: AbortSignal): Promise<boolean> {
  const job = await deps.take(deps.now())
  if (!job) return false
  // The stop arrived while the job was being taken: start no run.
  if (stop.aborted) {
    await requeueStopped(deps, job, stop)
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
    if (stop.aborted) await endStoppedRun(deps, job, run, stop)
    else await stopCancelledRun(deps, job, run)
    return true
  }
  const pause = pauseOf(result)
  if (pause) deps.holdJobs(pause)
  // A cancel can come in after the last check: its result is dropped.
  if (!(await stillCurrent(deps, job))) {
    await dropResult(deps, job)
    return true
  }
  // No agent ran, and the cancel kills the run itself.
  if ('kind' in result) {
    await cancelForOwner(deps, job, result.reason, stop)
    return true
  }
  if (!(await killedOrLeft(deps, job))) return true
  if ('requeue' in result) {
    await writeMove(deps, job, interruptedMove(job), deps.now(), stop)
    deps.log(`${label}: queued again (${result.requeue}), no attempt used`)
  } else await recordResult(deps, job, result, stop)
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
      // What a worker before this one left running.
      await deps.removeLeftovers()
      await recover(deps, stop)
      break
    } catch (error) {
      deps.log(`recovery failed: ${errorText(error)}`)
    }
    if (!stop.aborted) await pause()
  }
  while (!stop.aborted) {
    try {
      await releaseLeftRuns(deps, stop)
      if (!stop.aborted && (await runOnce(deps, stop))) continue
    } catch (error) {
      deps.log(`worker error: ${errorText(error)}`)
    }
    if (!stop.aborted) await pause()
  }
}
