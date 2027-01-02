export type { GitHubDeps } from './github-client'
/** @public The worker wires the claim with these. */
export type { ClaimSettings } from './types'
/** @public */
export type { ClaimSettingsResult, Env } from './settings'
/** @public */
export { parseClaimSettings } from './settings'
export type { PullRequest } from './types'
/** @public The claim's rule for who holds a ticket (the plan's public API); no caller outside the module yet. */
export type { Claim, Holder, RepoView } from './types'
export { readRepo, REPO_PATTERN } from './github-client'
/** @public */
export { holderOf } from './holder'
export { namesKey } from './match-key'
/** @public The claim itself, for the worker that calls it (step 4 of the claim plan). */
export { ClaimError, claimTicket, noteFailure } from './claim-ticket'
/** @public The push check and the sub-agent note of the real runner. */
export { claimHolds, noteSubagentFailure } from './claim-ticket'
/** @public */
export type { ClaimDeps, ClaimJob, ClaimResult } from './claim-ticket'
