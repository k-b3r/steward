import { hasClaimMarker } from './claim-text'
import { namesKey } from './match-key'
import type { Claim, ClaimPull, Holder, OwnerReason, RepoView } from './types'

const NOBODY: Holder = { kind: 'nobody' }

function owner(reason: OwnerReason): Holder {
  return { kind: 'owner', reason }
}

/** An unmerged PR from a fork by another account: anyone can open one, so it holds nothing. */
function isStrangers(pull: ClaimPull, account: string): boolean {
  return pull.fork && pull.state !== 'merged' && pull.author.toLowerCase() !== account.toLowerCase()
}

/**
 * Who holds the ticket `claim.key`, from what the repository shows. The first rule that fits wins:
 * 1. a merged PR names the key: `owner`, `merged-pull`;
 * 2. a branch other than the one named exactly the key names it (`tst-12`, `feat/TST-12-x`): `owner`, `other-branch`;
 * 3. an open PR from another branch names the key: `owner`, `other-pull`;
 * 4. the branch named exactly the key lacks this job's marker at its tip: `owner`, `unmarked-branch`;
 * 5. a PR of that branch is closed or no longer a draft: `owner`, `pull-not-draft`;
 * 6. that branch has an open draft PR: `job`, with a PR;
 * 7. that branch has no PR: `job`, without one;
 * 8. otherwise: `nobody`.
 *
 * A PR names the key by its title or head branch, and a branch by its name, as whole tokens (`namesKey`).
 * A PR is "of" the key branch when it is not from a fork and its head branch is exactly the key. Ignored: an
 * unmerged PR from a fork by another login than `claim.account` (any letter case), and a closed, unmerged PR
 * that is not at the key branch's tip. An open PR of the key branch when `view.branches` lacks that branch is
 * `unmarked-branch`: its tip cannot be checked.
 */
export function holderOf(claim: Claim, view: RepoView): Holder {
  const { key } = claim
  const pulls = view.pulls.filter((pull) => !isStrangers(pull, claim.account))
  const names = (pull: ClaimPull) => namesKey(pull.title, key) || namesKey(pull.headBranch, key)
  const ofKeyBranch = (pull: ClaimPull) => !pull.fork && pull.headBranch === key

  if (pulls.some((pull) => pull.state === 'merged' && names(pull))) return owner('merged-pull')
  if (view.branches.some(({ name }) => name !== key && namesKey(name, key))) return owner('other-branch')
  if (pulls.some((pull) => pull.state === 'open' && !ofKeyBranch(pull) && names(pull))) return owner('other-pull')

  const branch = view.branches.find(({ name }) => name === key)
  if (!branch) {
    const unlisted = pulls.some((pull) => pull.state === 'open' && ofKeyBranch(pull))
    return unlisted ? owner('unmarked-branch') : NOBODY
  }
  if (view.tipMessage === null || !hasClaimMarker(view.tipMessage, claim.jobId)) return owner('unmarked-branch')

  // A closed PR of an earlier branch of the same name does not sit at this tip.
  const own = pulls.filter((pull) => ofKeyBranch(pull) && (pull.state === 'open' || pull.headSha === branch.sha))
  if (own.some((pull) => pull.state !== 'open' || !pull.draft)) return owner('pull-not-draft')
  return { kind: 'job', hasPull: own.length > 0 }
}
