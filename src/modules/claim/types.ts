/** A pull request as GitHub reports it. A draft counts as `open`. `headBranch` is the source branch name: a merged PR often has its branch deleted and a title without the key. */
export type PullRequest = { title: string; headBranch: string; state: 'open' | 'merged' | 'closed' }

/** A branch and the commit at its tip. */
export type Branch = { name: string; sha: string }

/** A pull request with the facts that say who holds a ticket, beyond what intake reads. */
export type ClaimPull = PullRequest & {
  number: number
  headSha: string
  draft: boolean
  /** The head branch is in another repository. */
  fork: boolean
  /** The login that opened it. */
  author: string
}

/** What the repository shows, as far as a claim needs it. */
export type RepoView = {
  branches: readonly Branch[]
  pulls: readonly ClaimPull[]
  /** The message of the commit at the tip of the branch named exactly the key; null when there is no such branch. */
  tipMessage: string | null
}

/** What the claim needs to be told when it is on. `ghAccount` is the login steward uses, which is the owner's. */
export type ClaimSettings = {
  ghAccount: string
  /** `owner/name`. */
  githubRepo: string
  /** The author of the claim commit. */
  author: { name: string; email: string }
}

/** One job's claim on one ticket. `account` is the GitHub login steward uses, which is the owner's. */
export type Claim = { key: string; jobId: string; account: string }

/** Which rule says the owner holds a ticket: fixed words, safe to log. */
export type OwnerReason = 'merged-pull' | 'other-branch' | 'other-pull' | 'unmarked-branch' | 'pull-not-draft'

/** Who holds a ticket. `job` is this claim's own job; `hasPull` says whether its pull request is there. */
export type Holder = { kind: 'nobody' } | { kind: 'owner'; reason: OwnerReason } | { kind: 'job'; hasPull: boolean }
