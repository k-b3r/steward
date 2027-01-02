import type { Job, WorkItem } from '../jobs'
import { decide } from './decide'
import type { LinearIssuesResult } from './linear-client'
import { isTeamTicket } from './match-team'
import type { Candidate, Decision, Evidence, IntakeConfig, PollSummary } from './types'

/** Attempts a new job gets before it fails for good. */
export const MAX_ATTEMPTS = 3

/** The reads and the one write a poll needs. The worker wires them to the clients and the database. */
export type PollDeps = {
  /** Every ticket in progress that is assigned to the key's owner, or why they could not be read. */
  fetchIssues: () => Promise<LinearIssuesResult>
  /** What GitHub says about each ticket key. */
  checkTickets: (keys: readonly string[]) => Promise<Map<string, Evidence>>
  findKnownTrackerIds: (trackerIds: readonly string[]) => Promise<Set<string>>
  countOpenJobs: () => Promise<number>
  /** Resolves null when the ticket already has a job. */
  createJob: (item: WorkItem, maxAttempts: number) => Promise<Job | null>
  /** Receives one line per ticket and a summary. */
  log: (line: string) => void
}

/**
 * An error whose message is safe to log: fixed text of steward's own, or when a Linear read fails
 * the first GraphQL error message from Linear. Never ticket text or the API key.
 */
export class PollError extends Error {}

const ERROR_CODE = /^[A-Z0-9_]+$/

function codeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  return typeof error.code === 'string' && ERROR_CODE.test(error.code) ? error.code : undefined
}

/**
 * An error for a log line. Only steward's own messages are shown: the message of a failed database
 * query carries its parameters, ticket title and body among them, so only its code is shown.
 */
function describeError(error: unknown): string {
  if (error instanceof PollError) return error.message
  const code = codeOf(error) ?? codeOf((error as { cause?: unknown } | null)?.cause)
  return code ? `error ${code}` : 'unexpected error'
}

async function create(deps: PollDeps, dryRun: boolean, item: WorkItem, summary: PollSummary): Promise<void> {
  const key = item.ticketKey
  if (dryRun) {
    summary.created += 1
    deps.log(`intake: ${key}: would create`)
    return
  }
  try {
    const job = await deps.createJob(item, MAX_ATTEMPTS)
    // Null: the ticket got its job after the known check.
    if (!job) {
      summary.known += 1
      deps.log(`intake: ${key}: known`)
      return
    }
    summary.created += 1
    deps.log(`intake: ${key}: created job ${job.id}`)
  } catch (error) {
    // One ticket that cannot be stored must not keep the others from their turn.
    summary.deferred += 1
    deps.log(`intake: ${key}: defer (create failed: ${describeError(error)})`)
  }
}

async function apply(deps: PollDeps, dryRun: boolean, decision: Decision, summary: PollSummary): Promise<void> {
  const key = decision.item.ticketKey
  switch (decision.action) {
    case 'create':
      await create(deps, dryRun, decision.item, summary)
      break
    case 'known':
      summary.known += 1
      deps.log(`intake: ${key}: known`)
      break
    case 'skip':
      summary.skipped += 1
      deps.log(`intake: ${key}: skip (${decision.reason})`)
      break
    case 'defer':
      summary.deferred += 1
      deps.log(`intake: ${key}: defer (${decision.reason})`)
      break
  }
}

function summaryLine(summary: PollSummary, dryRun: boolean): string {
  const { created, skipped, deferred, known, otherTeam, malformed } = summary
  const made = dryRun ? `would-create=${created}` : `created=${created}`
  return `intake: poll done${dryRun ? ' (dry run)' : ''}: ${made} skipped=${skipped} deferred=${deferred} known=${known} other-team=${otherTeam} malformed=${malformed}`
}

async function poll(deps: PollDeps, config: IntakeConfig, stop: AbortSignal): Promise<PollSummary | null> {
  if (stop.aborted) return null
  const read = await deps.fetchIssues()
  if (!read.ok) throw new PollError(read.error)
  if (stop.aborted) return null
  const tickets = read.items.filter((item) => isTeamTicket(item.ticketKey, config.teamKey))
  const known = await deps.findKnownTrackerIds(tickets.map((item) => item.trackerId))
  const unknown = tickets.filter((item) => !known.has(item.trackerId))
  const evidence = await deps.checkTickets(unknown.map((item) => item.ticketKey))
  const openJobs = await deps.countOpenJobs()
  // A known ticket has no evidence, and `decide` does not look for any.
  const candidates = tickets.map((item): Candidate => ({
    item,
    evidence: evidence.get(item.ticketKey) ?? { kind: 'unknown' },
  }))
  const summary: PollSummary = {
    created: 0,
    skipped: 0,
    deferred: 0,
    known: 0,
    malformed: read.malformed,
    otherTeam: read.items.length - tickets.length,
  }
  for (const candidate of candidates) {
    // A stop or a lost lock arrived: nothing more is created.
    if (stop.aborted) return null
    // One ticket at a time: the limits count the jobs made, so a create that failed takes no slot.
    const maxNewPerPoll = config.maxNewPerPoll - summary.created
    const limits = { maxNewPerPoll, openJobs: openJobs + summary.created, maxOpenJobs: config.maxOpenJobs }
    for (const decision of decide([candidate], known, limits)) await apply(deps, config.dryRun, decision, summary)
  }
  if (stop.aborted) return null
  deps.log(summaryLine(summary, config.dryRun))
  return summary
}

/**
 * One poll. Reads the tickets, keeps those of `config.teamKey`, asks GitHub about the ones with no
 * job yet, decides, logs each ticket and a summary, and calls `createJob` unless `config.dryRun`.
 *
 * Never rejects: a failed poll logs why, without ticket text, and resolves null, so the next one can
 * try again. Resolves null too once `stop` aborts, and calls `createJob` no more.
 */
export async function runPoll(deps: PollDeps, config: IntakeConfig, stop: AbortSignal): Promise<PollSummary | null> {
  try {
    return await poll(deps, config, stop)
  } catch (error) {
    // A stop cuts requests off, which is no failure worth a line.
    if (!stop.aborted) deps.log(`intake: poll failed, trying again next poll: ${describeError(error)}`)
    return null
  }
}
