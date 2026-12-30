import { failureMove, successMove, type Job, type Move } from '../../modules/jobs'
import type { AgentRunner, RunResult } from '../../modules/runner'
import type { Delay } from '../../platform/delay'

/** How long the worker waits when no job is due, or after an error. */
export const IDLE_MS = 5_000
/** How long the worker waits before its first retry to open the lock connection. */
export const LOCK_RETRY_INITIAL_MS = 1_000
/** The longest wait between retries to open the lock connection. */
export const LOCK_RETRY_MAX_MS = 60_000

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
