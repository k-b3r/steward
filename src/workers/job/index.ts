import { findJobsByTicketKey, getJob, listJobs, updateJob } from '../../modules/jobs'
import { createDb } from '../../platform/db'
import { parseCommand, runCommandWithClose, USAGE } from './run'

/** A command gives up on a database that does not answer after this long. */
const DB_TIMEOUT_MS = 10_000

const print = (line: string) => void process.stdout.write(`${line}\n`)
const printError = (line: string) => void process.stderr.write(`${line}\n`)

const command = parseCommand(process.argv.slice(2))
const url = process.env.DATABASE_URL
if (!command) {
  printError(USAGE)
  process.exitCode = 2
} else if (!url) {
  printError('DATABASE_URL is not set')
  process.exitCode = 1
} else {
  const { db, close } = createDb(url, { timeoutMs: DB_TIMEOUT_MS })
  process.exitCode = await runCommandWithClose(
    {
      list: () => listJobs(db),
      findByTicketKey: (ticketKey) => findJobsByTicketKey(db, ticketKey),
      find: (id) => getJob(db, id),
      update: (id, decide) => updateJob(db, id, decide, new Date()),
      print,
      printError,
    },
    command,
    close,
  )
}
