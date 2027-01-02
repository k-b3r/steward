import type { Delay } from '../../platform/delay'
import type { Branch, ClaimPull, PullRequest } from './types'

// Confirmed live 2026-12-29 on k-b3r/steward: 26 merged pull requests had a deleted
// branch and `/pulls?state=all` still returned it in `head.ref`. Issue search covers
// title and body, not the head branch, and lags, so all pulls are listed and matched
// locally. A merged PR reports `state: closed` plus a `merged_at` timestamp.
const GITHUB_API_URL = 'https://api.github.com'
const PAGE_SIZE = 100
const MAX_PAGES = 20
const MAX_TRIES = 4
const RETRY_BASE_MS = 1_000
const RETRY_MAX_MS = 30_000
const REQUEST_TIMEOUT_MS = 15_000
const SHA = /^[0-9a-f]{40}$/

/** A GitHub repository as `owner/name`. */
export const REPO_PATTERN = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/

export type GitHubDeps = {
  repo: string
  token: string
  fetch: typeof fetch
  delay: Delay
  /** Receives retry and failure warnings. Never pass the token or ticket text. */
  log: (line: string) => void
}

/** `infra`: the GitHub call may work on a later try. `setup`: retrying cannot help. */
export type GitHubFailure = 'infra' | 'setup'

/** Every branch name and every pull request of the repository, or why they could not all be read. */
type RepoRead = { ok: true; branches: string[]; pulls: PullRequest[] } | { ok: false; error: string }

/** The lists and repository facts the claim starts from; the tip message of the key branch comes on top. */
export type ClaimRepo = {
  branches: Branch[]
  pulls: ClaimPull[]
  defaultBranch: string
  /** Null when GitHub did not say whether the repository is private, which counts as public. */
  repoIsPrivate: boolean | null
}
export type ClaimRepoRead = { ok: true; repo: ClaimRepo } | { ok: false; failure: GitHubFailure; error: string }

/** A commit as the claim needs it: its message and the tree it points at. */
export type CommitRead =
  { ok: true; message: string; tree: string } | { ok: false; failure: GitHubFailure; error: string }

/** A write GitHub answered 422 to (the state says why, so it is read again), or one that failed. */
export type Refusal =
  { ok: false; refused: true } | { ok: false; refused: false; failure: GitHubFailure; error: string }
/** A write's outcome. */
export type WriteResult = { ok: true } | Refusal
/** A new commit's id, or why there is none. */
export type CommitResult = { ok: true; sha: string } | Refusal

type JsonObject = Record<string, unknown>
/** What a write sends. */
type Sent = { json: unknown; mayRepeat?: boolean }

type JsonResult = { ok: true; json: unknown } | { ok: false; failure: GitHubFailure; error: string }
type ListResult<T> = { ok: true; items: T[] } | { ok: false; failure: GitHubFailure; error: string }
/**
 * One request's answer. `refused` is a 422, whose meaning depends on what was sent, so the caller
 * decides what it means. A failure carries whether a later try may work: `infra` for a spent rate limit,
 * a 5xx, a timeout or a network error, `setup` for a wrong login, missing permission or missing path.
 */
type Reply =
  | { ok: true; json: unknown }
  | { ok: false; refused: true; error: string }
  | { ok: false; refused: false; failure: GitHubFailure; error: string }

function fail(error: string): { ok: false; error: string } {
  return { ok: false, error }
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isTimeout(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('name' in error)) return false
  const name: unknown = (error as { name?: unknown }).name
  return name === 'TimeoutError' || name === 'AbortError'
}

function isRetryable(response: Response): boolean {
  const status = response.status
  if (status === 429 || status >= 500) return true
  if (status !== 403) return false
  // GitHub reports rate limits as 403 with no remaining quota or with Retry-After.
  return response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')
}

function retryDelayMs(attempt: number, retryAfter: string | null): number {
  const trimmed = retryAfter?.trim() ?? ''
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed)
    return Number.isFinite(seconds) ? Math.min(Math.round(seconds * 1000), RETRY_MAX_MS) : RETRY_MAX_MS
  }
  return Math.min(RETRY_BASE_MS * 2 ** (attempt - 1), RETRY_MAX_MS)
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
    // The response already failed; releasing its body is best effort.
  }
}

async function readJson(response: Response): Promise<JsonResult> {
  let json: unknown
  try {
    json = await response.json()
  } catch (error) {
    if (isTimeout(error)) return claimFail('infra', 'GitHub request timed out')
    return claimFail('infra', 'GitHub response was not valid JSON')
  }
  return { ok: true, json }
}

/**
 * One call to `url`, with `json` as the request body when given. Retries 429, 5xx and a rate-limit
 * 403 up to MAX_TRIES tries in total (3 retries) with bounded waits. A timeout or network error fails at once, without a
 * retry. Any answer but a 2xx, a timeout or a network error carries its status; `error` is fixed text.
 * With `mayRepeat` false a 5xx is not retried: GitHub may have done the write, and a second copy would show.
 */
async function send(deps: GitHubDeps, method: 'GET' | 'POST', url: string, sent?: Sent): Promise<Reply> {
  const json = sent?.json
  for (let attempt = 1; ; attempt += 1) {
    let response: Response
    try {
      response = await deps.fetch(url, {
        method,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${deps.token}`,
          'User-Agent': 'steward-intake',
          'X-GitHub-Api-Version': '2022-11-28',
          ...(json === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: json === undefined ? undefined : JSON.stringify(json),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    } catch (error) {
      const reason = isTimeout(error) ? 'GitHub request timed out' : 'GitHub request failed: network error'
      return { ok: false, refused: false, failure: 'infra', error: reason }
    }

    if (response.ok) {
      const body = await readJson(response)
      if (!body.ok) return { ok: false, refused: false, failure: 'infra', error: body.error }
      return { ok: true, json: body.json }
    }

    const status = response.status
    const retryable = isRetryable(response) && (sent?.mayRepeat !== false || status < 500)
    const retryAfter = response.headers.get('retry-after')
    await cancelBody(response)
    const error = `GitHub request failed with status ${status}`
    if (status === 422) return { ok: false, refused: true, error }
    if (!retryable) return { ok: false, refused: false, failure: failureOf(status), error }
    // A 429, a 5xx or a rate-limit 403 that outlasts the retries: a later try may work.
    if (attempt >= MAX_TRIES) return { ok: false, refused: false, failure: 'infra', error }
    const waitMs = retryDelayMs(attempt, retryAfter)
    deps.log(`github: retry ${attempt}/${MAX_TRIES} after status ${status} in ${waitMs}ms`)
    await deps.delay(waitMs)
  }
}

/** The GET form of `send`: the JSON, or why there is none. */
async function getJson(deps: GitHubDeps, url: string): Promise<JsonResult> {
  const reply = await send(deps, 'GET', url)
  if (reply.ok) return { ok: true, json: reply.json }
  return claimFail(reply.refused ? 'setup' : reply.failure, reply.error)
}

/** Retrying cannot fix a wrong login, a missing permission or a repository or path that is not there. */
function failureOf(status: number): GitHubFailure {
  return status === 401 || status === 403 || status === 404 ? 'setup' : 'infra'
}

async function fetchPages<T>(
  deps: GitHubDeps,
  urlForPage: (page: number) => string,
  parsePage: (json: unknown) => ListResult<T>,
): Promise<ListResult<T>> {
  const items: T[] = []
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const result = await getJson(deps, urlForPage(page))
    if (!result.ok) return result
    const parsed = parsePage(result.json)
    if (!parsed.ok) return claimFail('infra', parsed.error)
    items.push(...parsed.items)
    if (parsed.items.length < PAGE_SIZE) return { ok: true, items }
  }
  return claimFail('infra', `GitHub paging exceeded ${MAX_PAGES} pages`)
}

/** The login that opened a pull request. GitHub reports a deleted account as null, which names no one. */
function readLogin(user: unknown): string | null {
  if (user === null) return ''
  if (!isJsonObject(user) || typeof user.login !== 'string') return null
  return user.login
}

function readCommentBody(item: unknown): string | null {
  return isJsonObject(item) && typeof item.body === 'string' ? item.body : null
}

function readBranchName(item: unknown): string | null {
  return isJsonObject(item) && typeof item.name === 'string' && item.name !== '' ? item.name : null
}

function readBranchRef(item: unknown): { name: string; sha: string } | null {
  const name = readBranchName(item)
  const sha = isJsonObject(item) && isJsonObject(item.commit) ? item.commit.sha : undefined
  if (name === null || typeof sha !== 'string' || !SHA.test(sha)) return null
  return { name, sha }
}

/** A branch and commit are in another repository when `head.repo` is another repo or is gone. */
function isFork(head: JsonObject, repo: string): boolean | null {
  const { repo: headRepo } = head
  if (headRepo === null) return true
  if (!isJsonObject(headRepo) || typeof headRepo.full_name !== 'string' || headRepo.full_name === '') return null
  return headRepo.full_name.toLowerCase() !== repo.toLowerCase()
}

function readPull(item: unknown): PullRequest | null {
  if (!isJsonObject(item)) return null
  const { title, head, state, merged_at: mergedAt } = item
  if (typeof title !== 'string') return null
  if (!isJsonObject(head) || typeof head.ref !== 'string' || head.ref === '') return null
  if (state !== 'open' && state !== 'closed') return null
  if (mergedAt !== null && (typeof mergedAt !== 'string' || mergedAt === '')) return null
  return { title, headBranch: head.ref, state: mergedAt === null ? state : 'merged' }
}

function readClaimPull(item: unknown, repo: string): ClaimPull | null {
  const pull = readPull(item)
  if (pull === null || !isJsonObject(item)) return null
  const { number, head, draft, user } = item
  // It goes into a path, so only a positive whole number will do.
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) return null
  if (!isJsonObject(head)) return null
  const { sha } = head
  const fork = isFork(head, repo)
  const author = readLogin(user)
  if (typeof sha !== 'string' || !SHA.test(sha) || fork === null || author === null) return null
  if (typeof draft !== 'boolean') return null
  return { ...pull, number, headSha: sha, draft, fork, author }
}

/** A parser of one page of `what`: every item read by `readItem`, or no page at all. */
function parseList<T>(what: 'branches' | 'pulls' | 'comments', readItem: (item: unknown) => T | null) {
  return (json: unknown): ListResult<T> => {
    if (!Array.isArray(json)) return claimFail('infra', `GitHub ${what} response is not an array`)
    const items: T[] = []
    for (const entry of json) {
      const item = readItem(entry)
      if (item === null) return claimFail('infra', `GitHub ${what} response has an unexpected shape`)
      items.push(item)
    }
    return { ok: true, items }
  }
}

/**
 * Lists every branch and every pull request (in every state) of `deps.repo`, each once, page by page.
 * Only GET calls are made.
 *
 * Any failure, timeout, bad JSON, unexpected shape, page-cap overflow or bad repository name gives
 * `ok: false`: never a partial list. `error` and the logs carry fixed words and a status only; the
 * token travels in the `Authorization` header only.
 */
export async function readRepo(deps: GitHubDeps): Promise<RepoRead> {
  if (!REPO_PATTERN.test(deps.repo)) return fail('skipped check: invalid repository name')
  const branches = await fetchPages(deps, (page) => branchesUrl(deps.repo, page), parseList('branches', readBranchName))
  if (!branches.ok) return fail(branches.error)
  const pulls = await fetchPages(deps, (page) => pullsUrl(deps.repo, page), parseList('pulls', readPull))
  if (!pulls.ok) return fail(pulls.error)
  return { ok: true, branches: branches.items, pulls: pulls.items }
}

function readRepoInfo(json: unknown): { defaultBranch: string; repoIsPrivate: boolean | null } | null {
  if (!isJsonObject(json)) return null
  const { default_branch: defaultBranch, private: isPrivate } = json
  if (typeof defaultBranch !== 'string' || defaultBranch === '') return null
  // Anything but a boolean leaves the visibility unknown, which counts as public (claim plan).
  return { defaultBranch, repoIsPrivate: typeof isPrivate === 'boolean' ? isPrivate : null }
}

/** A commit's message and tree, or null for an unexpected shape. */
function readCommitBody(json: unknown): { message: string; tree: string } | null {
  if (!isJsonObject(json) || typeof json.message !== 'string') return null
  const tree = isJsonObject(json.tree) ? json.tree.sha : undefined
  return typeof tree === 'string' && SHA.test(tree) ? { message: json.message, tree } : null
}

function claimFail(failure: GitHubFailure, error: string): { ok: false; failure: GitHubFailure; error: string } {
  return { ok: false, failure, error }
}

/**
 * The repository as the claim starts from: where its default branch is, whether it is private (null when
 * GitHub did not say), every branch with its tip sha and every pull request with the facts a claim needs.
 *
 * Any failed read, unexpected shape or page-cap overflow fails: never a partial list. A 401, a plain 403
 * or a 404 is a `setup` failure; a rate-limit 403 that outlasts the retries is `infra`, as is anything
 * else.
 */
export async function readClaimRepo(deps: GitHubDeps): Promise<ClaimRepoRead> {
  if (!REPO_PATTERN.test(deps.repo)) return claimFail('setup', 'invalid repository name')
  const info = await send(deps, 'GET', `${GITHUB_API_URL}/repos/${deps.repo}`)
  if (!info.ok) return claimFail(info.refused ? 'setup' : info.failure, info.error)
  const facts = readRepoInfo(info.json)
  if (facts === null) return claimFail('infra', 'GitHub repository response had an unexpected shape')

  const branches = await fetchPages(deps, (page) => branchesUrl(deps.repo, page), parseList('branches', readBranchRef))
  if (!branches.ok) return branches
  const parsePulls = parseList('pulls', (item) => readClaimPull(item, deps.repo))
  const pulls = await fetchPages(deps, (page) => pullsUrl(deps.repo, page), parsePulls)
  if (!pulls.ok) return pulls
  return { ok: true, repo: { branches: branches.items, pulls: pulls.items, ...facts } }
}

/**
 * The message and tree of the commit `sha`, or why they could not be read. An invalid repository name
 * or sha is a `setup` failure and sent nowhere; any other failure keeps its kind.
 */
export async function readCommit(deps: GitHubDeps, sha: string): Promise<CommitRead> {
  if (!REPO_PATTERN.test(deps.repo)) return claimFail('setup', 'invalid repository name')
  if (!SHA.test(sha)) return claimFail('setup', 'invalid commit sha')
  const reply = await send(deps, 'GET', `${GITHUB_API_URL}/repos/${deps.repo}/git/commits/${sha}`)
  if (!reply.ok) return claimFail(reply.refused ? 'setup' : reply.failure, reply.error)
  const commit = readCommitBody(reply.json)
  if (commit === null) return claimFail('infra', 'GitHub commit response had an unexpected shape')
  return { ok: true, ...commit }
}

/** The commit author. It comes from config: GitHub's default used a real email (claim plan). */
export type ClaimAuthor = { name: string; email: string }

/** One POST. `parse` reads a 2xx answer and returns the value to keep, or null for an unexpected shape. */
async function write<T>(
  deps: GitHubDeps,
  url: string,
  sent: Sent,
  parse: (body: unknown) => T | null,
): Promise<{ ok: true; value: T } | Refusal> {
  const reply = await send(deps, 'POST', url, sent)
  if (!reply.ok) {
    if (reply.refused) return { ok: false, refused: true }
    return { ok: false, refused: false, failure: reply.failure, error: reply.error }
  }
  const value = parse(reply.json)
  if (value === null) {
    return { ok: false, refused: false, failure: 'infra', error: 'GitHub write response had an unexpected shape' }
  }
  return { ok: true, value }
}

/** A 2xx answer with nothing in it to read: any JSON object is a shape GitHub sends. */
function readObject(json: unknown): true | null {
  return isJsonObject(json) ? true : null
}

/** A write that cannot be sent, and no retry will help: a bad repository name or a bad sha. */
function refusedSetup(error: string): Refusal {
  return { ok: false, refused: false, failure: 'setup', error }
}

function readSha(json: unknown): string | null {
  return isJsonObject(json) && typeof json.sha === 'string' && SHA.test(json.sha) ? json.sha : null
}

/**
 * A new commit on top of `parent`, with the tree `tree`, the message `message` and the author `author`.
 * It has no file change of its own and nothing points at it until `createClaimBranch` does: a failed or
 * repeated call leaves at most an unreferenced commit behind.
 *
 * Refused on a 422 (the state decides what it means); a bad repository name or sha is a `setup` failure,
 * sent nowhere; any other failure keeps its kind.
 */
export async function createClaimCommit(
  deps: GitHubDeps,
  commit: { message: string; tree: string; parent: string; author: ClaimAuthor },
): Promise<CommitResult> {
  const { message, tree, parent, author } = commit
  if (!REPO_PATTERN.test(deps.repo)) return refusedSetup('invalid repository name')
  if (!SHA.test(tree) || !SHA.test(parent)) return refusedSetup('invalid commit sha')
  const json = { message, tree, parents: [parent], author, committer: author }
  const result = await write(deps, `${GITHUB_API_URL}/repos/${deps.repo}/git/commits`, { json }, readSha)
  return result.ok ? { ok: true, sha: result.value } : result
}

/** Creates `refs/heads/<name>` at `sha` in one call, so the branch never exists without its commit. Refused on a 422. */
export async function createClaimBranch(deps: GitHubDeps, branch: { name: string; sha: string }): Promise<WriteResult> {
  if (!REPO_PATTERN.test(deps.repo)) return refusedSetup('invalid repository name')
  if (!SHA.test(branch.sha)) return refusedSetup('invalid commit sha')
  const json = { ref: `refs/heads/${branch.name}`, sha: branch.sha }
  const result = await write(deps, `${GITHUB_API_URL}/repos/${deps.repo}/git/refs`, { json }, readObject)
  return result.ok ? { ok: true } : result
}

/** Opens a draft pull request from `head` into `base`, never editing one. Refused on a 422 (one exists). */
export async function openDraftPull(
  deps: GitHubDeps,
  pull: { title: string; head: string; base: string; body: string },
): Promise<WriteResult> {
  if (!REPO_PATTERN.test(deps.repo)) return refusedSetup('invalid repository name')
  const result = await write(
    deps,
    `${GITHUB_API_URL}/repos/${deps.repo}/pulls`,
    { json: { ...pull, draft: true } },
    readObject,
  )
  return result.ok ? { ok: true } : result
}

/**
 * The text of every comment on pull request `number` (GitHub keeps them with the issues), page by page.
 * Never a partial list: any failed read or unexpected shape fails.
 */
export async function listComments(deps: GitHubDeps, number: number): Promise<ListResult<string>> {
  if (!REPO_PATTERN.test(deps.repo)) return claimFail('setup', 'invalid repository name')
  const urlForPage = (page: number) => `${commentsUrl(deps.repo, number)}?per_page=${PAGE_SIZE}&page=${page}`
  return fetchPages(deps, urlForPage, parseList('comments', readCommentBody))
}

/**
 * Adds `body` as a comment on pull request `number`. GitHub takes the same comment twice, so the call is
 * sent again after a rate limit only, never after a 5xx.
 */
export async function createComment(deps: GitHubDeps, number: number, body: string): Promise<WriteResult> {
  if (!REPO_PATTERN.test(deps.repo)) return refusedSetup('invalid repository name')
  const result = await write(deps, commentsUrl(deps.repo, number), { json: { body }, mayRepeat: false }, readObject)
  return result.ok ? { ok: true } : result
}

function commentsUrl(repo: string, number: number): string {
  return `${GITHUB_API_URL}/repos/${repo}/issues/${number}/comments`
}

function branchesUrl(repo: string, page: number): string {
  return `${GITHUB_API_URL}/repos/${repo}/branches?per_page=${PAGE_SIZE}&page=${page}`
}

function pullsUrl(repo: string, page: number): string {
  return `${GITHUB_API_URL}/repos/${repo}/pulls?state=all&per_page=${PAGE_SIZE}&page=${page}`
}
