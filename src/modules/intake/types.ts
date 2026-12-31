import type { WorkItem } from '../jobs'

/** Settings for one poll, read from env by the entry point. */
export type IntakeConfig = {
  /** Only tickets of this team are looked at: the key prefix before the dash, matched ignoring case. */
  teamKey: string
  /** Most jobs one poll may create. Anything not a whole number above 0 means none. */
  maxNewPerPoll: number
  /** Most jobs allowed in `queued` or `running` after a poll creates any. Anything not a whole number above 0 means none. */
  maxOpenJobs: number
  /** When true the shell only logs the decisions and writes nothing. */
  dryRun: boolean
}

/** What intake needs when it is on, parsed from env by `parseIntakeSettings`. */
export type IntakeSettings = IntakeConfig & {
  linearApiKey: string
  /** The `gh` account whose token reads GitHub. */
  ghAccount: string
  /** The one repository checked for branches and pull requests, as `owner/name`. */
  githubRepo: string
  pollSeconds: number
}

/** Limits and current open count for one decision pass. */
export type IntakeLimits = {
  /** Most jobs one poll may create. Anything not a whole number above 0 means none. */
  maxNewPerPoll: number
  /** Jobs in `queued` or `running` before this poll creates any. Anything not a whole number at least 0 allows none. */
  openJobs: number
  /** Most jobs allowed in `queued` or `running` after this poll creates any. Anything not a whole number above 0 allows none. */
  maxOpenJobs: number
}

/** A pull request as GitHub reports it. A draft counts as `open`. `headBranch` is the source branch name: a merged PR often has its branch deleted and a title without the key. */
export type PullRequest = { title: string; headBranch: string; state: 'open' | 'merged' | 'closed' }

/** What GitHub said about one ticket. `unknown` means it could not answer. */
export type Evidence =
  { kind: 'unknown' } | { kind: 'known'; branches: readonly string[]; pullRequests: readonly PullRequest[] }

/** A ticket from Linear with the evidence gathered for it. */
export type Candidate = { item: WorkItem; evidence: Evidence }

/** Why a ticket was not created. `taken`: a branch or PR names it. `github-unknown`: GitHub could not answer. `open-limit`: open jobs plus creates in this poll reached the open limit. `cap`: this poll hit its new-job limit. */
export type Reason = 'taken' | 'github-unknown' | 'open-limit' | 'cap'

/** The outcome for one ticket. `known` means a job already exists for it. */
export type Decision =
  | { action: 'create'; item: WorkItem }
  | { action: 'known'; item: WorkItem }
  | { action: 'skip'; item: WorkItem; reason: 'taken' }
  | { action: 'defer'; item: WorkItem; reason: 'github-unknown' | 'open-limit' | 'cap' }

/** Why an issue was dropped. Fixed words only: ticket text never goes in. */
export type SkipReason = 'not-an-object' | 'bad-id' | 'bad-key' | 'bad-title' | 'bad-body' | 'bad-url'

/** `id` is set only when it has the shape of a Linear id, so it is safe to log. */
export type IssueSkip = { id?: string; reason: SkipReason }

export type MapResult = { ok: true; item: WorkItem } | { ok: false; skip: IssueSkip }

/** Counts for the log line at the end of a poll. In dry run, `created` counts the jobs it would create. */
export type PollSummary = {
  created: number
  skipped: number
  deferred: number
  known: number
  malformed: number
  /** Tickets of another team than `IntakeConfig.teamKey`, ignored before any check. */
  otherTeam: number
}
