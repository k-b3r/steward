import type { WorkItem } from '../jobs'

/** Settings for one poll, read from env by the entry point. */
export type IntakeConfig = {
  /** Most jobs one poll may create. Anything not a whole number above 0 means none. */
  maxNewPerPoll: number
  /** When true the shell only logs the decisions and writes nothing. */
  dryRun: boolean
}

/** A pull request as GitHub reports it. A draft counts as `open`. `headBranch` is the source branch name: a merged PR often has its branch deleted and a title without the key. */
export type PullRequest = { title: string; headBranch: string; state: 'open' | 'merged' | 'closed' }

/** What GitHub said about one ticket. `unknown` means it could not answer. */
export type Evidence =
  { kind: 'unknown' } | { kind: 'known'; branches: readonly string[]; pullRequests: readonly PullRequest[] }

/** A ticket from Linear with the evidence gathered for it. */
export type Candidate = { item: WorkItem; evidence: Evidence }

/** Why a ticket was not created. `taken`: a branch or PR names it. `cap`: this poll hit its limit. `github-unknown`: GitHub could not answer. */
export type Reason = 'taken' | 'cap' | 'github-unknown'

/** The outcome for one ticket. `known` means a job already exists for it. */
export type Decision =
  | { action: 'create'; item: WorkItem }
  | { action: 'known'; item: WorkItem }
  | { action: 'skip'; item: WorkItem; reason: 'taken' }
  | { action: 'defer'; item: WorkItem; reason: 'cap' | 'github-unknown' }

/** Why an issue was dropped. Fixed words only: ticket text never goes in. */
export type SkipReason = 'not-an-object' | 'bad-id' | 'bad-key' | 'bad-title' | 'bad-body' | 'bad-url'

/** `id` is set only when it has the shape of a Linear id, so it is safe to log. */
export type IssueSkip = { id?: string; reason: SkipReason }

export type MapResult = { ok: true; item: WorkItem } | { ok: false; skip: IssueSkip }

/** Counts for the log line at the end of a poll. */
export type PollSummary = {
  created: number
  skipped: number
  deferred: number
  known: number
  malformed: number
}
