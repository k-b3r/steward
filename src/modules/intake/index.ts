export type {
  Candidate,
  Decision,
  Evidence,
  IntakeConfig,
  IntakeLimits,
  IssueSkip,
  MapResult,
  PollSummary,
  PullRequest,
  Reason,
  SkipReason,
} from './types'
export type { GitHubCheckDeps } from './github-check'
export type { LinearClientDeps, LinearIssuesResult } from './linear-client'
export { decide } from './decide'
export { checkTickets } from './github-check'
export { fetchIssues } from './linear-client'
export { mapIssue } from './map-issue'
export { namesKey } from './match-key'
