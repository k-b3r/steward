import { namesKey } from './match-key'
import type { Candidate, Decision, Evidence, IntakeLimits } from './types'

function isTaken(evidence: Extract<Evidence, { kind: 'known' }>, key: string): boolean {
  if (evidence.branches.some((branch) => namesKey(branch, key))) return true
  // A closed, unmerged PR is abandoned: only open or merged ones count.
  return evidence.pullRequests.some(
    (pr) => pr.state !== 'closed' && (namesKey(pr.title, key) || namesKey(pr.headBranch, key)),
  )
}

/**
 * One decision per candidate, in input order. Checks run in this order:
 * - `known`: a job already exists for the tracker id (checked first, needs no evidence).
 * - `defer` (`github-unknown`): GitHub could not answer. Never creates: fail closed.
 * - `skip` (`taken`): a branch, or an open or merged PR (by title or head branch), names the ticket key.
 * - `defer` (`open-limit`): would create, but `openJobs` plus creates made earlier in this poll
 *   has reached `maxOpenJobs`.
 * - `defer` (`cap`): would create, but `maxNewPerPoll` creates were already made in this poll.
 * - `create`: GitHub answered and found nothing, with room under both limits.
 * A `maxNewPerPoll` or `maxOpenJobs` that is not a whole number above 0 allows no creates.
 * An `openJobs` that is not a whole number at least 0 allows no creates too (fail closed).
 */
export function decide(
  candidates: readonly Candidate[],
  knownTrackerIds: ReadonlySet<string>,
  limits: IntakeLimits,
): Decision[] {
  const cap = Number.isInteger(limits.maxNewPerPoll) && limits.maxNewPerPoll > 0 ? limits.maxNewPerPoll : 0
  const openLimit = Number.isInteger(limits.maxOpenJobs) && limits.maxOpenJobs > 0 ? limits.maxOpenJobs : 0
  const openJobs =
    Number.isInteger(limits.openJobs) && limits.openJobs >= 0 ? limits.openJobs : Number.POSITIVE_INFINITY
  let created = 0
  return candidates.map(({ item, evidence }): Decision => {
    if (knownTrackerIds.has(item.trackerId)) return { action: 'known', item }
    if (evidence.kind === 'unknown') return { action: 'defer', item, reason: 'github-unknown' }
    if (isTaken(evidence, item.ticketKey)) return { action: 'skip', item, reason: 'taken' }
    if (openJobs + created >= openLimit) return { action: 'defer', item, reason: 'open-limit' }
    if (created >= cap) return { action: 'defer', item, reason: 'cap' }
    created += 1
    return { action: 'create', item }
  })
}
