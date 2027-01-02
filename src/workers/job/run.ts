import { cancelMove, manualRetryMove, type Job, type Move } from '../../modules/jobs'

export type JobCommand = { name: 'list' } | { name: 'cancel' | 'retry'; target: string }

export const USAGE = `usage:
  pnpm job:list
  pnpm job:cancel <ticket key or job id>
  pnpm job:retry <ticket key or job id>`

const JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** Messages `pg` raises with no code. Any other message can hold a query's values or a URL. */
const SAFE_MESSAGES = new Set([
  'timeout expired',
  'timeout exceeded when trying to connect',
  'Query read timeout',
  'Connection terminated',
  'Connection terminated unexpectedly',
  'Connection terminated due to connection timeout',
])

export type JobDeps = {
  list: () => Promise<Job[]>
  findByTicketKey: (ticketKey: string) => Promise<Job[]>
  find: (id: string) => Promise<Job | null>
  /** Makes the move `decide` answers with while the job is locked; `moved` is false when it answers null. */
  update: (id: string, decide: (job: Job) => Move | null) => Promise<{ job: Job; moved: boolean }>
  print: (line: string) => void
  printError: (line: string) => void
}

/** The command the arguments name, or null when they name none. */
export function parseCommand(args: readonly string[]): JobCommand | null {
  const [name, target, ...rest] = args
  if (rest.length > 0) return null
  if (name === 'list') return target === undefined ? { name } : null
  if ((name === 'cancel' || name === 'retry') && target) return { name, target }
  return null
}

const labelOf = (job: Job) => `job ${job.workItem.ticketKey} (${job.id})`

/** What to print of a database error: its code or one of `pg`'s fixed messages, never the query or its values. */
function reasonOf(error: unknown): string {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if ('code' in cause && typeof cause.code === 'string') return cause.code
    if (SAFE_MESSAGES.has(cause.message)) return cause.message
  }
  return 'unexpected error'
}

/** A column is at least this wide; a longer cell pushes the rest along, still one space apart. */
const COLUMN_WIDTHS = [11, 10, 8, 21]
const row = (cells: string[]) => cells.map((cell, index) => cell.padEnd(COLUMN_WIDTHS[index] ?? 0)).join(' ')

function listLine(job: Job): string {
  const nextRun = job.nextRunAt?.toISOString().replace(/\.\d{3}Z$/, 'Z') ?? '-'
  const line = row([job.workItem.ticketKey, job.state, `${job.attempt}/${job.maxAttempts}`, nextRun, job.id])
  return job.runId && job.state !== 'running' ? `${line}  (old run not stopped yet)` : line
}

async function list(deps: JobDeps): Promise<0 | 1> {
  let jobs: Job[]
  try {
    jobs = await deps.list()
  } catch (error) {
    deps.printError(`cannot read the database (${reasonOf(error)})`)
    return 1
  }
  if (jobs.length === 0) deps.print('no jobs')
  else {
    deps.print(row(['TICKET', 'STATE', 'ATTEMPT', 'NEXT RUN', 'JOB']))
    for (const job of jobs) deps.print(listLine(job))
  }
  return 0
}

/** The jobs `target` names: the one with that job id, else every job with that ticket key. */
async function jobsNamed(deps: JobDeps, target: string): Promise<Job[]> {
  if (!JOB_ID.test(target)) return deps.findByTicketKey(target)
  const job = await deps.find(target)
  return job ? [job] : []
}

/** The one job among `matches`, or null once the reason there is none has been printed. */
function onlyOne(deps: JobDeps, target: string, matches: Job[]): Job | null {
  if (matches.length === 1) return matches[0]!
  if (matches.length === 0) deps.printError(`no job for ${target}`)
  else {
    deps.printError(`${target} names ${matches.length} jobs, use the job id:`)
    for (const job of matches) deps.printError(`  ${job.id} ${job.state}`)
  }
  return null
}

/** Says what a command did, or why it did nothing, and returns the exit code. */
function report(deps: JobDeps, action: 'cancel' | 'retry', job: Job, moved: boolean): 0 | 1 {
  const label = labelOf(job)
  if (moved && action === 'cancel') {
    const stops = job.runId ? '; the worker stops its run within a few seconds, or when it next starts' : ''
    deps.print(`${label}: cancelled${stops}`)
  } else if (moved) {
    const note = job.runId ? ', it starts once the worker has stopped its earlier run' : ', attempts reset to 0'
    deps.print(`${label}: queued again${note}`)
  } else if (job.state === (action === 'cancel' ? 'cancelled' : 'queued')) {
    deps.print(`${label}: already ${job.state}, nothing changed`)
  } else {
    const advice = action === 'retry' && job.state === 'running' ? ', cancel it first' : ''
    deps.printError(`${label}: cannot ${action} a ${job.state} job${advice}`)
    return 1
  }
  return 0
}

async function change(deps: JobDeps, action: 'cancel' | 'retry', target: string): Promise<0 | 1> {
  let matches: Job[]
  try {
    matches = await jobsNamed(deps, target)
  } catch (error) {
    deps.printError(`cannot read the database (${reasonOf(error)})`)
    return 1
  }
  const picked = onlyOne(deps, target, matches)
  if (!picked) return 1
  try {
    const { job, moved } = await deps.update(picked.id, action === 'cancel' ? cancelMove : manualRetryMove)
    return report(deps, action, job, moved)
  } catch (error) {
    deps.printError(`cannot confirm the change (${reasonOf(error)}). Run pnpm job:list to see the job.`)
    return 1
  }
}

/**
 * Runs one command. Resolves 0 when it did what was asked or there was nothing left to do, 1 when it was
 * refused or failed. Prints no ticket text, and of a database error only its code or one of `pg`'s fixed
 * messages.
 */
export function runCommand(deps: JobDeps, command: JobCommand): Promise<0 | 1> {
  return command.name === 'list' ? list(deps) : change(deps, command.name, command.target)
}

/**
 * Runs `command` against `deps`, then closes the database even when the command throws, keeping the
 * command's exit code.
 */
export async function runCommandWithClose(
  deps: JobDeps,
  command: JobCommand,
  close: () => Promise<void>,
): Promise<0 | 1> {
  try {
    return await runCommand(deps, command)
  } finally {
    await close()
  }
}
