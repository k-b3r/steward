import type { Delay } from '../../platform/delay'
import type { WorkItem } from '../jobs'
import { mapIssue } from './map-issue'

// Checked on linear.app/developers, 2026-12-27: Relay cursors, personal key in
// `Authorization` without `Bearer`, 429 with `Retry-After` in seconds. The filter
// fields `assignee.isMe.eq` and `state.name.eq` were verified by a probe on
// 2026-10-28 (old steward) and are not re-verified here.
const LINEAR_GRAPHQL_URL = 'https://api.linear.app/graphql'
const PAGE_SIZE = 50
const MAX_PAGES = 20
const MAX_TRIES = 4
const RETRY_BASE_MS = 1_000
const RETRY_MAX_MS = 30_000
const REQUEST_TIMEOUT_MS = 15_000

const ISSUES_QUERY = `query StewardIntake($after: String, $first: Int!) {
  issues(
    filter: {
      assignee: { isMe: { eq: true } }
      state: { name: { eq: "In Progress" } }
    }
    first: $first
    after: $after
  ) {
    nodes {
      id
      identifier
      title
      description
      url
    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
}`

export type LinearClientDeps = {
  apiKey: string
  fetch: typeof fetch
  delay: Delay
  /** Receives retry and skipped-node warnings. Never pass the API key or ticket text. */
  log: (line: string) => void
}

/** The outcome of one poll's Linear read. `ok: false` never carries partial items. */
export type LinearIssuesResult = { ok: true; items: WorkItem[]; malformed: number } | { ok: false; error: string }

type JsonObject = Record<string, unknown>

type PageResult = { ok: true; nodes: unknown[]; nextCursor: string | null } | { ok: false; error: string }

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

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500
}

function retryAfterMs(header: string | null): number | null {
  if (header === null) return null
  const trimmed = header.trim()
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return null
  const seconds = Number(trimmed)
  if (!Number.isFinite(seconds)) return RETRY_MAX_MS
  return Math.min(Math.round(seconds * 1000), RETRY_MAX_MS)
}

function retryDelayMs(attempt: number, retryAfter: string | null): number {
  const fromHeader = retryAfterMs(retryAfter)
  if (fromHeader !== null) return fromHeader
  return Math.min(RETRY_BASE_MS * 2 ** (attempt - 1), RETRY_MAX_MS)
}

function readGraphQlError(json: JsonObject): string | null {
  const errors = json.errors
  if (errors === undefined || errors === null) return null
  if (!Array.isArray(errors)) return 'Linear response has malformed errors'
  if (errors.length === 0) return null
  const first: unknown = errors[0]
  const message =
    isJsonObject(first) && typeof first.message === 'string' && first.message !== '' ? first.message : 'unknown error'
  return `Linear returned GraphQL errors: ${message}`
}

function readNextCursor(pageInfo: JsonObject): { ok: true; nextCursor: string | null } | { ok: false; error: string } {
  if (typeof pageInfo.hasNextPage !== 'boolean') return fail('Linear pageInfo.hasNextPage is not a boolean')
  const rawCursor = pageInfo.endCursor
  if (rawCursor !== null && rawCursor !== undefined && typeof rawCursor !== 'string') {
    return fail('Linear pageInfo.endCursor is not a string')
  }
  if (!pageInfo.hasNextPage) return { ok: true, nextCursor: null }
  if (typeof rawCursor !== 'string' || rawCursor === '') return fail('Linear page is missing an end cursor')
  return { ok: true, nextCursor: rawCursor }
}

function parsePage(json: unknown): PageResult {
  if (!isJsonObject(json)) return fail('Linear response is not a JSON object')
  const graphQlError = readGraphQlError(json)
  if (graphQlError !== null) return fail(graphQlError)
  const data = json.data
  if (!isJsonObject(data)) return fail('Linear response is missing data')
  const issues = data.issues
  if (!isJsonObject(issues)) return fail('Linear response is missing issues')
  if (!Array.isArray(issues.nodes)) return fail('Linear issues.nodes is not an array')
  const pageInfo = issues.pageInfo
  if (!isJsonObject(pageInfo)) return fail('Linear response is missing pageInfo')
  const cursor = readNextCursor(pageInfo)
  if (!cursor.ok) return cursor
  return { ok: true, nodes: issues.nodes, nextCursor: cursor.nextCursor }
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
    // The response already failed; releasing its body is best effort.
  }
}

async function readJson(response: Response): Promise<PageResult> {
  let json: unknown
  try {
    json = await response.json()
  } catch (error) {
    if (isTimeout(error)) return fail('Linear request timed out')
    return fail('Linear response was not valid JSON')
  }
  return parsePage(json)
}

async function fetchPage(deps: LinearClientDeps, cursor: string | null): Promise<PageResult> {
  for (let attempt = 1; ; attempt += 1) {
    let response: Response
    try {
      response = await deps.fetch(LINEAR_GRAPHQL_URL, {
        method: 'POST',
        headers: {
          Authorization: deps.apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          query: ISSUES_QUERY,
          variables: { after: cursor, first: PAGE_SIZE },
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    } catch (error) {
      if (isTimeout(error)) return fail('Linear request timed out')
      return fail('Linear request failed: network error')
    }

    if (response.ok) return readJson(response)

    const status = response.status
    const retryable = isRetryableStatus(status)
    const retryAfter = response.headers.get('retry-after')
    await cancelBody(response)
    if (!retryable || attempt >= MAX_TRIES) {
      return fail(`Linear request failed with status ${status}`)
    }
    const waitMs = retryDelayMs(attempt, retryAfter)
    deps.log(`linear: retry ${attempt}/${MAX_TRIES} after status ${status} in ${waitMs}ms`)
    await deps.delay(waitMs)
  }
}

/**
 * Reads every Linear issue in "In Progress" assigned to the key's owner, one Relay page
 * at a time. Any failure, cursor problem, page-cap overflow or malformed envelope returns
 * `{ ok: false, error }`; a partial page set is never reported as complete. Malformed
 * nodes are skipped with a warning that carries the safe id and a fixed reason only.
 * The API key is only sent in the `Authorization` header and never written to errors or logs.
 */
export async function fetchIssues(deps: LinearClientDeps): Promise<LinearIssuesResult> {
  const items: WorkItem[] = []
  const seenCursors = new Set<string>()
  let malformed = 0
  let cursor: string | null = null

  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const result = await fetchPage(deps, cursor)
    if (!result.ok) return result

    for (const node of result.nodes) {
      const mapped = mapIssue(node)
      if (mapped.ok) {
        items.push(mapped.item)
        continue
      }
      malformed += 1
      const id = mapped.skip.id === undefined ? '' : ` ${mapped.skip.id}`
      deps.log(`linear: skipped malformed issue${id} (${mapped.skip.reason})`)
    }

    if (result.nextCursor === null) return { ok: true, items, malformed }
    if (seenCursors.has(result.nextCursor)) return fail('Linear paging cursor repeated')
    seenCursors.add(result.nextCursor)
    cursor = result.nextCursor
  }

  return fail(`Linear paging exceeded ${MAX_PAGES} pages`)
}
