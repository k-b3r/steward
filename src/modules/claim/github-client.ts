import type { Delay } from '../../platform/delay'
import type { PullRequest } from './types'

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
type GitHubFailure = 'infra' | 'setup'

/** Every branch name and every pull request of the repository, or why they could not all be read. */
type RepoRead = { ok: true; branches: string[]; pulls: PullRequest[] } | { ok: false; error: string }

type JsonObject = Record<string, unknown>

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
 */
async function send(deps: GitHubDeps, method: 'GET' | 'POST', url: string, json?: unknown): Promise<Reply> {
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
    const retryable = isRetryable(response)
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

function readBranchName(item: unknown): string | null {
  return isJsonObject(item) && typeof item.name === 'string' && item.name !== '' ? item.name : null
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

/** A parser of one page of `what`: every item read by `readItem`, or no page at all. */
function parseList<T>(what: 'branches' | 'pulls', readItem: (item: unknown) => T | null) {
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

function claimFail(failure: GitHubFailure, error: string): { ok: false; failure: GitHubFailure; error: string } {
  return { ok: false, failure, error }
}

function branchesUrl(repo: string, page: number): string {
  return `${GITHUB_API_URL}/repos/${repo}/branches?per_page=${PAGE_SIZE}&page=${page}`
}

function pullsUrl(repo: string, page: number): string {
  return `${GITHUB_API_URL}/repos/${repo}/pulls?state=all&per_page=${PAGE_SIZE}&page=${page}`
}
