import { namesKey } from './match-key'
import type { Candidate, Decision, Evidence } from './types'

function isTaken(evidence: Extract<Evidence, { kind: 'known' }>, key: string): boolean {
  if (evidence.branches.some((branch) => namesKey(branch, key))) return true
  // A closed, unmerged PR is abandoned: only open or merged ones count.
  return evidence.pullRequests.some(
    (pr) => pr.state !== 'closed' && (namesKey(pr.title, key) || namesKey(pr.headBranch, key)),
  )
}

/**
 * One decision per candidate, in input order.
 * - `known`: a job already exists for the tracker id (checked first, needs no evidence).
 * - `defer` (`github-unknown`): GitHub could not answer. Never creates: fail closed.
 * - `skip` (`taken`): a branch, or an open or merged PR (by title or head branch), names the ticket key.
 * - `create`: GitHub answered and found nothing, while fewer than `maxNewPerPoll` were created so far.
 * - `defer` (`cap`): would create, but the cap is reached.
 * A `maxNewPerPoll` that is not a whole number above 0 allows no creates.
 */
export function decide(
  candidates: readonly Candidate[],
  knownTrackerIds: ReadonlySet<string>,
  maxNewPerPoll: number,
): Decision[] {
  const cap = Number.isInteger(maxNewPerPoll) && maxNewPerPoll > 0 ? maxNewPerPoll : 0
  let created = 0
  return candidates.map(({ item, evidence }): Decision => {
    if (knownTrackerIds.has(item.trackerId)) return { action: 'known', item }
    if (evidence.kind === 'unknown') return { action: 'defer', item, reason: 'github-unknown' }
    if (isTaken(evidence, item.ticketKey)) return { action: 'skip', item, reason: 'taken' }
    if (created >= cap) return { action: 'defer', item, reason: 'cap' }
    created += 1
    return { action: 'create', item }
  })
}
