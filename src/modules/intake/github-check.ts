import { namesKey, readRepo, type GitHubDeps } from '../claim'
import type { Evidence } from './types'

export type GitHubCheckDeps = GitHubDeps

/**
 * Gathers GitHub evidence for each ticket key in one poll. The repository is read once per poll with
 * `readRepo` (GET only), then filtered per key by whole token with `namesKey` on branch name, PR title
 * and PR head branch.
 *
 * A read that fails makes every key `{ kind: 'unknown' }`. `unknown` never means "free". Errors and
 * logs carry fixed words and a status only.
 */
export async function checkTickets(deps: GitHubCheckDeps, keys: readonly string[]): Promise<Map<string, Evidence>> {
  const evidence = new Map<string, Evidence>()
  const uniqueKeys = [...new Set(keys)]
  if (uniqueKeys.length === 0) return evidence

  const read = await readRepo(deps)
  if (!read.ok) {
    deps.log(`github: ${read.error}`)
    for (const key of uniqueKeys) evidence.set(key, { kind: 'unknown' })
    return evidence
  }

  for (const key of uniqueKeys) {
    evidence.set(key, {
      kind: 'known',
      branches: read.branches.filter((branch) => namesKey(branch, key)),
      pullRequests: read.pulls.filter((pr) => namesKey(pr.title, key) || namesKey(pr.headBranch, key)),
    })
  }
  return evidence
}
