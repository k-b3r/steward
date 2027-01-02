/** A pull request as GitHub reports it. A draft counts as `open`. `headBranch` is the source branch name: a merged PR often has its branch deleted and a title without the key. */
export type PullRequest = { title: string; headBranch: string; state: 'open' | 'merged' | 'closed' }
