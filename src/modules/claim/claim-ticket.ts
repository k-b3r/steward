import type { Job } from '../jobs'
import {
  claimBody,
  claimCommitMessage,
  claimTitle,
  failureComment,
  hasHiddenMarker,
  hasSubagentMarker,
  subagentComment,
} from './claim-text'
import {
  createClaimBranch,
  createClaimCommit,
  createComment,
  listComments,
  openDraftPull,
  readClaimRepo,
  readCommit,
  REPO_PATTERN,
  type ClaimAuthor,
  type ClaimRepo,
  type GitHubDeps,
  type GitHubFailure,
  type Refusal,
} from './github-client'
import { holderOf } from './holder'
import type { Claim, Holder, OwnerReason, RepoView } from './types'

export type ClaimDeps = GitHubDeps & {
  /** The GitHub login steward uses, which is the owner's. */
  account: string
  author: ClaimAuthor
}

export type ClaimJob = Pick<Job, 'id' | 'workItem'>
/** `ready`: the ticket is this job's on GitHub, with its draft pull request. `owner`: cancel the job. */
export type ClaimResult = { kind: 'ready' } | { kind: 'owner'; reason: OwnerReason }

/** A claim that could not be made. `failure` says whether a later try may work (`infra`) or never can (`setup`). */
export class ClaimError extends Error {
  readonly failure: GitHubFailure

  constructor(failure: GitHubFailure, message: string) {
    super(message)
    this.name = 'ClaimError'
    this.failure = failure
  }
}

/** The three writes of a claim, named as the plan names them. */
type WriteKind = 'commit' | 'branch' | 'pull request'

type Ctx = { deps: ClaimDeps; job: ClaimJob; claim: Claim }

const claimOf = (deps: ClaimDeps, job: ClaimJob): Claim => ({
  key: job.workItem.ticketKey,
  jobId: job.id,
  account: deps.account,
})

/** A 422 on `kind` (the state says why, so it is read again), or the failure that ends the claim. */
function refusal(kind: WriteKind, result: Refusal): WriteKind {
  if (result.refused) return kind
  throw new ClaimError(result.failure, result.error)
}

/** The repository's lists and, when the key branch is there, the message of the commit at its tip. */
async function readView(ctx: Ctx): Promise<{ repo: ClaimRepo; view: RepoView }> {
  const { deps, claim } = ctx
  const read = await readClaimRepo(deps)
  if (!read.ok) throw new ClaimError(read.failure, read.error)
  const branch = read.repo.branches.find(({ name }) => name === claim.key)
  let tipMessage: string | null = null
  if (branch !== undefined) {
    const tip = await readCommit(deps, branch.sha)
    if (!tip.ok) throw new ClaimError(tip.failure, tip.error)
    tipMessage = tip.message
  }
  return { repo: read.repo, view: { branches: read.repo.branches, pulls: read.repo.pulls, tipMessage } }
}

/** One empty commit on the default branch tip, and the key branch pointing at it in one call. */
async function makeClaim(ctx: Ctx, repo: ClaimRepo, view: RepoView): Promise<WriteKind | null> {
  const { deps, claim } = ctx
  const main = view.branches.find(({ name }) => name === repo.defaultBranch)
  if (main === undefined) throw new ClaimError('infra', `GitHub did not list the default branch ${repo.defaultBranch}`)
  const tip = await readCommit(deps, main.sha)
  if (!tip.ok) throw new ClaimError(tip.failure, tip.error)
  const commit = await createClaimCommit(deps, {
    message: claimCommitMessage(claim.key, claim.jobId),
    tree: tip.tree,
    parent: main.sha,
    author: deps.author,
  })
  if (!commit.ok) return refusal('commit', commit)
  const branch = await createClaimBranch(deps, { name: claim.key, sha: commit.sha })
  if (!branch.ok) return refusal('branch', branch)
  return null
}

/** Opens the draft pull request on the key branch: the title is the key, the body is the claim's text. */
async function openPull(ctx: Ctx, repo: ClaimRepo): Promise<WriteKind | null> {
  const { deps, claim, job } = ctx
  const result = await openDraftPull(deps, {
    title: claimTitle(claim.key),
    head: claim.key,
    base: repo.defaultBranch,
    body: claimBody(job.workItem, claim.jobId, repo.repoIsPrivate),
  })
  return result.ok ? null : refusal('pull request', result)
}

/** Makes the missing pieces of the claim, in order, and stops at the first write GitHub refuses. */
async function act(ctx: Ctx, repo: ClaimRepo, view: RepoView, holder: Holder): Promise<WriteKind | null> {
  if (holder.kind === 'nobody') {
    const refused = await makeClaim(ctx, repo, view)
    if (refused !== null) return refused
  }
  return openPull(ctx, repo)
}

/**
 * Marks the ticket as taken on GitHub, or says the owner has it. A claim is a branch named exactly the
 * ticket key, one empty commit on the default branch tip whose message ends with `steward-job: <job id>`,
 * and a draft pull request.
 *
 * Reads the repository every time, so a rerun after a crash at any point finishes the claim without
 * creating a second branch or pull request: who holds the ticket (`holderOf`) decides what is still
 * missing; a commit an earlier try made and left unreferenced may be left unused. Nothing is ever forced
 * and an existing branch or pull request is never edited. A write GitHub answers 422 to makes the
 * state read again and the decision made again; the same write refused twice is a `setup` failure.
 *
 * Resolves `ready` when the ticket is this job's with its draft pull request open, `owner` when the
 * ticket is held by the owner (the caller cancels the job). Throws `ClaimError` on any failure: in
 * doubt, nothing is taken.
 */
export async function claimTicket(deps: ClaimDeps, job: ClaimJob): Promise<ClaimResult> {
  if (!REPO_PATTERN.test(deps.repo)) throw new ClaimError('setup', 'invalid repository name')
  if (deps.author.name.trim() === '' || deps.author.email.trim() === '') {
    throw new ClaimError('setup', 'the claim commit author has no name or email')
  }
  const claim = claimOf(deps, job)
  const ctx: Ctx = { deps, job, claim }
  const refusedWrites = new Set<WriteKind>()
  for (;;) {
    const { repo, view } = await readView(ctx)
    const holder = holderOf(claim, view)
    if (holder.kind === 'owner') {
      deps.log(`claim: ${claim.key}: the owner holds it (${holder.reason})`)
      return { kind: 'owner', reason: holder.reason }
    }
    if (holder.kind === 'job' && holder.hasPull) {
      deps.log(`claim: ${claim.key}: already claimed`)
      return { kind: 'ready' }
    }
    const refused = await act(ctx, repo, view, holder)
    if (refused === null) {
      deps.log(`claim: ${claim.key}: ${holder.kind === 'nobody' ? 'claimed' : 'pull request opened'}`)
      return { kind: 'ready' }
    }
    if (refusedWrites.has(refused)) {
      throw new ClaimError('setup', `GitHub refused the ${refused} twice (status 422)`)
    }
    refusedWrites.add(refused)
  }
}

/** One comment of a job: its name in the log, its text, and how to find it again. */
type Note = { name: string; text: (jobId: string) => string; isIn: (body: string, jobId: string) => boolean }

const FAILURE: Note = { name: 'failure comment', text: failureComment, isIn: hasHiddenMarker }
const SUBAGENT: Note = { name: 'sub-agent note', text: subagentComment, isIn: hasSubagentMarker }

/** Adds `note` once to this job's draft pull request, only while the ticket is still this job's. */
async function addNote(deps: ClaimDeps, job: ClaimJob, note: Note): Promise<void> {
  const claim = claimOf(deps, job)
  const { view } = await readView({ deps, job, claim })
  const pull = view.pulls.find((seen) => !seen.fork && seen.headBranch === claim.key && seen.state === 'open')
  if (holderOf(claim, view).kind !== 'job' || pull === undefined) {
    deps.log(`claim: ${claim.key}: no ${note.name}, it is not a claim of this job with a pull request`)
    return
  }
  const comments = await listComments(deps, pull.number)
  if (!comments.ok) throw new ClaimError(comments.failure, comments.error)
  if (comments.items.some((body) => note.isIn(body, claim.jobId))) {
    deps.log(`claim: ${claim.key}: the ${note.name} is already there`)
    return
  }
  const posted = await createComment(deps, pull.number, note.text(claim.jobId))
  if (!posted.ok) {
    if (posted.refused) throw new ClaimError('setup', 'GitHub refused the comment (status 422)')
    throw new ClaimError(posted.failure, posted.error)
  }
  deps.log(`claim: ${claim.key}: ${note.name} added`)
}

/**
 * Says on this job's draft pull request that its agent run failed: one comment, a fixed sentence and the
 * hidden marker, never error text. Nothing is written unless the repository still shows the ticket as this
 * job's claim with its pull request (`holderOf`), or when a comment with the marker is there already, so it
 * is safe to run again. Throws `ClaimError` on any failure.
 */
export function noteFailure(deps: ClaimDeps, job: ClaimJob): Promise<void> {
  return addNote(deps, job, FAILURE)
}

/** Like `noteFailure`, for a sub-agent that failed while the run's work was kept. It has its own marker. */
export function noteSubagentFailure(deps: ClaimDeps, job: ClaimJob): Promise<void> {
  return addNote(deps, job, SUBAGENT)
}

/**
 * True while the repository still shows the ticket as this job's claim with its open draft pull request
 * (`holderOf`). Asked before a push: a branch the owner pushed to, and a pull request they closed or marked
 * ready, are the owner's. Writes nothing. Throws `ClaimError` on any failure.
 */
export async function claimHolds(deps: ClaimDeps, job: ClaimJob): Promise<boolean> {
  const claim = claimOf(deps, job)
  const { view } = await readView({ deps, job, claim })
  const holder = holderOf(claim, view)
  return holder.kind === 'job' && holder.hasPull
}
