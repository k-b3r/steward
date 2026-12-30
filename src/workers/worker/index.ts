import { claimNextJob, listRunningJobs, moveJob } from '../../modules/jobs'
import { fakeKiller, fakeRunner } from '../../modules/runner'
import { createDb, takeLock } from '../../platform/db'
import { delay } from '../../platform/delay'
import { flushed } from '../../platform/flush'
import { runWorker, waitForLock, writeOnlyWhileLocked } from './run'

/** The advisory lock that makes this the only worker on its database (the ASCII bytes of "stew"). */
const WORKER_LOCK_KEY = 0x73746577
/** A stop that takes longer is cut off. Below systemd's default stop timeout of 90 s. */
const STOP_DEADLINE_MS = 60_000

const url = process.env.DATABASE_URL
if (!url) throw new Error('DATABASE_URL is not set')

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
  log('worker started (fake runner)')
  await runWorker(
    writeOnlyWhileLocked(
      {
        claim: (now) => claimNextJob(db, now),
        listRunning: () => listRunningJobs(db),
        move: (id, move, now) => moveJob(db, id, move, now),
        runner: fakeRunner(),
        kill: fakeKiller,
        now: () => new Date(),
        delay,
        log,
      },
      () => !lock.lost.aborted,
    ),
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
