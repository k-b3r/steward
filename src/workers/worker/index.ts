import { claimNextJob, moveJob } from '../../modules/jobs'
import { fakeRunner } from '../../modules/runner'
import { createDb } from '../../platform/db'
import { delay } from '../../platform/delay'
import { runWorker } from './run'

const url = process.env.DATABASE_URL
if (!url) throw new Error('DATABASE_URL is not set')

const { db, close } = createDb(url)
const stop = new AbortController()
for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => stop.abort())

const log = (line: string) => process.stdout.write(`${new Date().toISOString()} ${line}\n`)
log('worker started (fake runner)')
await runWorker(
  {
    claim: (now) => claimNextJob(db, now),
    move: (id, move, now) => moveJob(db, id, move, now),
    runner: fakeRunner(),
    now: () => new Date(),
    delay,
    log,
  },
  stop.signal,
)
await close()
log('worker stopped')
