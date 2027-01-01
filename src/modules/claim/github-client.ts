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

/** Every branch name and every pull request of the repository, or why they could not all be read. */
export type RepoRead = { ok: true; branches: string[]; pulls: PullRequest[] } | { ok: false; error: string }

type JsonObject = Record<string, unknown>

type JsonResult = { ok: true; json: unknown } | { ok: false; error: string }
type ListResult<T> = { ok: true; items: T[] } | { ok: false; error: string }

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
    if (isTimeout(error)) return fail('GitHub request timed out')
    return fail('GitHub response was not valid JSON')
  }
  return { ok: true, json }
}

async function getJson(deps: GitHubDeps, url: string): Promise<JsonResult> {
  for (let attempt = 1; ; attempt += 1) {
    let response: Response
    try {
      response = await deps.fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${deps.token}`,
          'User-Agent': 'steward-intake',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    } catch (error) {
      if (isTimeout(error)) return fail('GitHub request timed out')
      return fail('GitHub request failed: network error')
    }

    if (response.ok) return readJson(response)

    const status = response.status
    const retryable = isRetryable(response)
    const retryAfter = response.headers.get('retry-after')
    await cancelBody(response)
    if (!retryable || attempt >= MAX_TRIES) return fail(`GitHub request failed with status ${status}`)
    const waitMs = retryDelayMs(attempt, retryAfter)
    deps.log(`github: retry ${attempt}/${MAX_TRIES} after status ${status} in ${waitMs}ms`)
    await deps.delay(waitMs)
  }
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
    if (!parsed.ok) return parsed
    items.push(...parsed.items)
    if (parsed.items.length < PAGE_SIZE) return { ok: true, items }
  }
  return fail(`GitHub paging exceeded ${MAX_PAGES} pages`)
}

function parseBranches(json: unknown): ListResult<string> {
  if (!Array.isArray(json)) return fail('GitHub branches response is not an array')
  const items: string[] = []
  for (const item of json) {
    if (!isJsonObject(item) || typeof item.name !== 'string' || item.name === '') {
      return fail('GitHub branches response has an unexpected shape')
    }
    items.push(item.name)
  }
  return { ok: true, items }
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

function parsePulls(json: unknown): ListResult<PullRequest> {
  if (!Array.isArray(json)) return fail('GitHub pulls response is not an array')
  const items: PullRequest[] = []
  for (const item of json) {
    const pull = readPull(item)
    if (pull === null) return fail('GitHub pulls response has an unexpected shape')
    items.push(pull)
  }
  return { ok: true, items }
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
  const branches = await fetchPages(deps, (page) => branchesUrl(deps.repo, page), parseBranches)
  if (!branches.ok) return branches
  const pulls = await fetchPages(deps, (page) => pullsUrl(deps.repo, page), parsePulls)
  if (!pulls.ok) return pulls
  return { ok: true, branches: branches.items, pulls: pulls.items }
}

function branchesUrl(repo: string, page: number): string {
  return `${GITHUB_API_URL}/repos/${repo}/branches?per_page=${PAGE_SIZE}&page=${page}`
}

function pullsUrl(repo: string, page: number): string {
  return `${GITHUB_API_URL}/repos/${repo}/pulls?state=all&per_page=${PAGE_SIZE}&page=${page}`
}
