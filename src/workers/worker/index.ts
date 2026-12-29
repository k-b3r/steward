import { claimNextJob, moveJob } from '../../modules/jobs'
import { fakeRunner } from '../../modules/runner'
import { createDb, takeLock } from '../../platform/db'
import { delay } from '../../platform/delay'
import { runWorker, waitForLock, writeOnlyWhileLocked } from './run'

/** The advisory lock that makes this the only worker on its database (the ASCII bytes of "stew"). */
const WORKER_LOCK_KEY = 0x73746577

const url = process.env.DATABASE_URL
if (!url) throw new Error('DATABASE_URL is not set')

const stop = new AbortController()
for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => stop.abort())
const log = (line: string) => process.stdout.write(`${new Date().toISOString()} ${line}\n`)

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
  lock.lost.addEventListener('abort', () => {
    log('worker lock lost, stopping')
    stop.abort()
  })

  const { db, close } = createDb(url)
  log('worker started (fake runner)')
  await runWorker(
    writeOnlyWhileLocked(
      {
        claim: (now) => claimNextJob(db, now),
        move: (id, move, now) => moveJob(db, id, move, now),
        runner: fakeRunner(),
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
  process.exitCode = lock.lost.aborted ? 1 : 0
}
