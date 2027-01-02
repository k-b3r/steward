import {
  claimNextJob,
  countOpenJobs,
  createJob,
  findKnownTrackerIds,
  isRunCurrent,
  listLeftoverRuns,
  listRunningJobs,
  moveJob,
  releaseRun,
} from '../../modules/jobs'
import { fakeKiller, fakeRunner, parseFakeRunSeconds, slowRunner } from '../../modules/runner'
import { createDb, takeLock } from '../../platform/db'
import { delay } from '../../platform/delay'
import { flushed } from '../../platform/flush'
import { readGhToken } from '../../platform/gh-token'
import { loadClaim, ticketClaim } from './claim'
import { loadIntake, runWorkerAndIntake } from './intake'
import { jobPause } from './pause'
import { waitForLock, writeOnlyWhileLocked } from './run'

/** The advisory lock that makes this the only worker on its database (the ASCII bytes of "stew"). */
const WORKER_LOCK_KEY = 0x73746577
/** A stop that takes longer is cut off. Below systemd's default stop timeout of 90 s. */
const STOP_DEADLINE_MS = 60_000
/** Only the fake runner is wired here. While it is, the claim cannot be turned on. */
const RUNNER_IS_FAKE = true

const url = process.env.DATABASE_URL
if (!url) throw new Error('DATABASE_URL is not set')
// Intake is off unless INTAKE_ENABLED is exactly `true`. A bad setting stops the start.
const intake = await loadIntake(process.env, readGhToken)
if (!intake.ok) throw new Error(intake.error)
// The claim is off unless CLAIM_ENABLED is exactly `true`.
const claim = await loadClaim(process.env, RUNNER_IS_FAKE, readGhToken)
if (!claim.ok) throw new Error(claim.error)
// 0 (the default) is the plain fake runner: a run ends at once.
const fakeRunSeconds = parseFakeRunSeconds(process.env.FAKE_RUN_SECONDS)
if (fakeRunSeconds === null) throw new Error('FAKE_RUN_SECONDS must be a whole number from 0 to 3600')

const log = (line: string) => process.stdout.write(`${new Date().toISOString()} ${line}\n`)
const stop = new AbortController()
/** Only a running worker has a run or a timer that needs a stop deadline. */
let started = false
function stopBecause(why: string) {
  // tsx can pass one Ctrl-C on twice, so a repeat must not force an exit.
  if (stop.signal.aborted) return
  log(`${why}, stopping`)
  stop.abort()
  if (!started) return
  void delay(STOP_DEADLINE_MS).then(() => {
    log('the stop took too long, exiting; the next start recovers the job')
    process.exit(1)
  })
}
for (const event of ['SIGINT', 'SIGTERM'] as const) process.on(event, () => stopBecause(event))

const waited = await waitForLock(() => takeLock(url, WORKER_LOCK_KEY, stop.signal), { delay, log }, stop.signal)
if (waited.status === 'fatal') {
  log(`cannot take the worker lock: ${waited.reason}`)
  process.exitCode = 1
} else if (waited.status === 'stopped') {
  log('worker stopped')
} else if (waited.status === 'held') {
  log('another worker holds the lock on this database, not starting')
  process.exitCode = 1
} else if (stop.signal.aborted) {
  await waited.lock.release()
  log('worker stopped')
} else {
  const lock = waited.lock
  lock.lost.addEventListener('abort', () => stopBecause('worker lock lost'))

  const { db, close } = createDb(url)
  started = true
  log(`worker started (fake runner${fakeRunSeconds ? `, ${fakeRunSeconds} s a run` : ''})`)
  const holdsLock = () => !lock.lost.aborted
  const pause = jobPause(() => new Date(), log)
  await runWorkerAndIntake(
    writeOnlyWhileLocked(
      {
        take: pause.take((now) => claimNextJob(db, now)),
        isCurrentRun: (job) => isRunCurrent(db, job),
        listRunning: () => listRunningJobs(db),
        listLeftRuns: () => listLeftoverRuns(db),
        release: (job) => releaseRun(db, job),
        move: (id, move, now) => moveJob(db, id, move, now),
        claim: claim.settings && ticketClaim({ readToken: readGhToken, fetch, delay, log }, claim.settings),
        runner: slowRunner(fakeRunner(), fakeRunSeconds * 1_000, delay),
        kill: fakeKiller,
        removeLeftovers: () => Promise.resolve(),
        holdJobs: pause.hold,
        now: () => new Date(),
        delay,
        log,
      },
      holdsLock,
    ),
    {
      jobs: {
        findKnownTrackerIds: (ids) => findKnownTrackerIds(db, 'linear', ids),
        countOpenJobs: () => countOpenJobs(db),
        createJob: (item, maxAttempts) => createJob(db, item, maxAttempts, new Date()),
      },
      readToken: readGhToken,
      fetch,
      delay,
      log,
      holdsLock,
    },
    intake.settings,
    stop.signal,
  )
  await close()
  await lock.release()
  log('worker stopped')
  // An abandoned run or a pending timer must not keep the process alive, so the exit is forced, once
  // the log is out. The stop deadline still runs, so a reader that never takes it cannot hang this.
  await flushed(process.stdout)
  process.exit(lock.lost.aborted ? 1 : 0)
}
