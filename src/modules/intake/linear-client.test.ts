import { describe, expect, it } from 'vitest'
import { fetchIssues, type LinearClientDeps } from './linear-client'

const API_KEY = 'fake-linear-key-for-tests'
const SECRET_TEXT = 'SECRET-TICKET-TEXT'
const EXPECTED_ISSUES_QUERY = `query StewardIntake($after: String, $first: Int!) {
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

type FetchCall = {
  input: string | URL | Request
  init: RequestInit | undefined
}

type FakeFetch = {
  fetch: typeof fetch
  calls: FetchCall[]
}

function failingBodyResponse(error: unknown): Response {
  const body = new ReadableStream({
    start(controller) {
      controller.error(error)
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function statusResponse(status: number, headers: Record<string, string> = {}): Response {
  return jsonResponse({ errors: [{ message: `synthetic ${String(status)}` }] }, status, headers)
}

function trackedStatusResponse(
  status: number,
  headers: Record<string, string> = {},
): { response: Response; cancelled: () => boolean } {
  let cancelled = false
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"errors":[{"message":"synthetic"}]}'))
    },
    cancel() {
      cancelled = true
    },
  })
  return {
    response: new Response(body, { status, headers: { 'content-type': 'application/json', ...headers } }),
    cancelled: () => cancelled,
  }
}

function fakeFetch(handlers: Array<() => Response>): FakeFetch {
  const calls: FetchCall[] = []
  let index = 0
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ input, init })
    const handler = handlers[index]
    index += 1
    if (handler === undefined) throw new Error('unexpected extra fetch call')
    return handler()
  }
  return { fetch: fetchImpl as typeof fetch, calls }
}

function linearNode(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'lin-1',
    identifier: 'TST-1',
    title: 'Synthetic ticket',
    description: 'Synthetic body',
    url: 'https://example.com/TST-1',
    ...overrides,
  }
}

function pageOf(
  nodes: unknown[],
  pageInfo: { hasNextPage: boolean; endCursor: string | null } = { hasNextPage: false, endCursor: null },
): unknown {
  return { data: { issues: { nodes, pageInfo } } }
}

function makeDeps(fetchImpl: typeof fetch): { deps: LinearClientDeps; logs: string[]; delays: number[] } {
  const logs: string[] = []
  const delays: number[] = []
  const deps: LinearClientDeps = {
    apiKey: API_KEY,
    fetch: fetchImpl,
    delay: async (ms) => {
      delays.push(ms)
    },
    log: (line) => {
      logs.push(line)
    },
  }
  return { deps, logs, delays }
}

type RequestBody = {
  query: string
  variables: { after: string | null; first: number }
}

function requestBody(call: FetchCall): RequestBody {
  return JSON.parse(String(call.init?.body)) as RequestBody
}

describe('fetchIssues', () => {
  it('fetchIssues posts the exact In Progress filter with the raw API key and first 50', async () => {
    const fake = fakeFetch([() => jsonResponse(pageOf([linearNode()]))])
    const { deps } = makeDeps(fake.fetch)

    const result = await fetchIssues(deps)

    expect(result).toEqual({
      ok: true,
      malformed: 0,
      items: [
        {
          source: 'linear',
          trackerId: 'lin-1',
          ticketKey: 'TST-1',
          title: 'Synthetic ticket',
          body: 'Synthetic body',
          url: 'https://example.com/TST-1',
        },
      ],
    })
    expect(fake.calls).toHaveLength(1)
    const [call] = fake.calls
    expect(String(call?.input)).toBe('https://api.linear.app/graphql')
    expect(call?.init?.method).toBe('POST')
    const headers = new Headers(call?.init?.headers)
    expect(headers.get('authorization')).toBe(API_KEY)
    expect(headers.get('authorization')).not.toContain('Bearer')
    expect(headers.get('content-type')).toContain('application/json')
    const body = requestBody(call as FetchCall)
    expect(body.query).toBe(EXPECTED_ISSUES_QUERY)
    expect(body.variables).toEqual({ after: null, first: 50 })
  })

  it('fetchIssues follows Relay cursors across pages and combines the items', async () => {
    const first = pageOf([linearNode()], { hasNextPage: true, endCursor: 'cursor-1' })
    const second = pageOf([linearNode({ id: 'lin-2', identifier: 'TST-2' })])
    const fake = fakeFetch([() => jsonResponse(first), () => jsonResponse(second)])
    const { deps } = makeDeps(fake.fetch)

    const result = await fetchIssues(deps)

    expect(result.ok).toBe(true)
    if (result.ok) expect(result.items.map((item) => item.ticketKey)).toEqual(['TST-1', 'TST-2'])
    expect(fake.calls).toHaveLength(2)
    expect(requestBody(fake.calls[0] as FetchCall).variables.after).toBeNull()
    expect(requestBody(fake.calls[1] as FetchCall).variables.after).toBe('cursor-1')
  })

  it('fetchIssues skips a malformed node with an id-only warning and keeps the other nodes', async () => {
    const badNode = linearNode({ id: 'lin-bad', title: SECRET_TEXT, url: 'not a url' })
    const fake = fakeFetch([
      () => jsonResponse(pageOf([linearNode(), badNode, linearNode({ id: 'lin-3', identifier: 'TST-3' })])),
    ])
    const { deps, logs } = makeDeps(fake.fetch)

    const result = await fetchIssues(deps)

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.items.map((item) => item.ticketKey)).toEqual(['TST-1', 'TST-3'])
      expect(result.malformed).toBe(1)
    }
    expect(logs.some((line) => line.includes('lin-bad'))).toBe(true)
    expect(logs.join('\n')).not.toContain(SECRET_TEXT)
    expect(logs.join('\n')).not.toContain(API_KEY)
  })

  it('fetchIssues warns on a malformed node without an id and still completes', async () => {
    const fake = fakeFetch([() => jsonResponse(pageOf([null, linearNode()]))])
    const { deps, logs } = makeDeps(fake.fetch)

    const result = await fetchIssues(deps)

    expect(result).toEqual({
      ok: true,
      malformed: 1,
      items: [expect.objectContaining({ ticketKey: 'TST-1' })],
    })
    expect(logs.some((line) => line.includes('not-an-object'))).toBe(true)
  })

  it('fetchIssues retries a 429 after the base delay and then succeeds', async () => {
    const fake = fakeFetch([() => statusResponse(429), () => jsonResponse(pageOf([linearNode()]))])
    const { deps, logs, delays } = makeDeps(fake.fetch)

    const result = await fetchIssues(deps)

    expect(result.ok).toBe(true)
    expect(fake.calls).toHaveLength(2)
    expect(delays).toEqual([1000])
    expect(logs.some((line) => line.includes('retry') && line.includes('429'))).toBe(true)
    expect(logs.join('\n')).not.toContain(API_KEY)
  })

  it('fetchIssues honours Retry-After in seconds on a 429', async () => {
    const fake = fakeFetch([
      () => statusResponse(429, { 'retry-after': '2' }),
      () => jsonResponse(pageOf([linearNode()])),
    ])
    const { deps, delays } = makeDeps(fake.fetch)

    const result = await fetchIssues(deps)

    expect(result.ok).toBe(true)
    expect(delays).toEqual([2000])
  })

  it('fetchIssues caps a huge Retry-After at the maximum wait', async () => {
    const fake = fakeFetch([
      () => statusResponse(429, { 'retry-after': '999999' }),
      () => jsonResponse(pageOf([linearNode()])),
    ])
    const { deps, delays } = makeDeps(fake.fetch)

    const result = await fetchIssues(deps)

    expect(result.ok).toBe(true)
    expect(delays).toEqual([30_000])
  })

  it('fetchIssues ignores an invalid Retry-After and falls back to doubling', async () => {
    const fake = fakeFetch([
      () => statusResponse(429, { 'retry-after': 'later' }),
      () => statusResponse(429),
      () => jsonResponse(pageOf([linearNode()])),
    ])
    const { deps, delays } = makeDeps(fake.fetch)

    const result = await fetchIssues(deps)

    expect(result.ok).toBe(true)
    expect(delays).toEqual([1000, 2000])
  })

  it('fetchIssues retries 5xx four times then fails with the status only', async () => {
    const responses = Array.from({ length: 4 }, () => trackedStatusResponse(500))
    const fake = fakeFetch(responses.map((tracked) => () => tracked.response))
    const { deps, delays, logs } = makeDeps(fake.fetch)

    const result = await fetchIssues(deps)

    expect(result).toEqual({ ok: false, error: 'Linear request failed with status 500' })
    expect(fake.calls).toHaveLength(4)
    expect(delays).toEqual([1000, 2000, 4000])
    expect(responses.every((tracked) => tracked.cancelled())).toBe(true)
    expect(logs.join('\n')).not.toContain(API_KEY)
    expect(JSON.stringify(result)).not.toContain(API_KEY)
  })

  it('fetchIssues cancels a failed response body before retrying and before returning', async () => {
    const retried = trackedStatusResponse(429)
    const terminal = trackedStatusResponse(400)
    const fake = fakeFetch([() => retried.response, () => terminal.response])
    const { deps, delays } = makeDeps(fake.fetch)

    const result = await fetchIssues(deps)

    expect(result).toEqual({ ok: false, error: 'Linear request failed with status 400' })
    expect(retried.cancelled()).toBe(true)
    expect(terminal.cancelled()).toBe(true)
    expect(delays).toEqual([1000])
  })

  it.each([400, 401, 403, 404])('fetchIssues does not retry status %i and returns the status', async (status) => {
    const fake = fakeFetch([() => statusResponse(status)])
    const { deps, delays } = makeDeps(fake.fetch)

    const result = await fetchIssues(deps)

    expect(result).toEqual({ ok: false, error: `Linear request failed with status ${String(status)}` })
    expect(fake.calls).toHaveLength(1)
    expect(delays).toEqual([])
  })

  it('fetchIssues returns the first GraphQL error message from a 200 body only', async () => {
    const body = {
      errors: [{ message: 'first failure' }, { message: 'second failure' }],
      data: null,
    }
    const fake = fakeFetch([() => jsonResponse(body)])
    const { deps, delays } = makeDeps(fake.fetch)

    const result = await fetchIssues(deps)

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toContain('first failure')
      expect(result.error).not.toContain('second failure')
    }
    expect(fake.calls).toHaveLength(1)
    expect(delays).toEqual([])
  })

  it('fetchIssues treats an empty GraphQL errors array as no error', async () => {
    const body = { errors: [], ...(pageOf([linearNode()]) as Record<string, unknown>) }
    const fake = fakeFetch([() => jsonResponse(body)])
    const { deps } = makeDeps(fake.fetch)

    const result = await fetchIssues(deps)

    expect(result.ok).toBe(true)
  })

  it('fetchIssues returns a fixed error and no key when the network fails', async () => {
    const fake = fakeFetch([
      () => {
        throw new Error(`connect failed with ${API_KEY}`)
      },
    ])
    const { deps, delays, logs } = makeDeps(fake.fetch)

    const result = await fetchIssues(deps)

    expect(result).toEqual({ ok: false, error: 'Linear request failed: network error' })
    expect(fake.calls).toHaveLength(1)
    expect(delays).toEqual([])
    expect(logs.join('\n')).not.toContain(API_KEY)
    expect(JSON.stringify(result)).not.toContain(API_KEY)
  })

  it('fetchIssues treats a timeout as failed and sends an abort signal', async () => {
    const fake = fakeFetch([
      () => {
        throw new DOMException('signal timed out', 'TimeoutError')
      },
    ])
    const { deps, delays } = makeDeps(fake.fetch)

    const result = await fetchIssues(deps)

    expect(result).toEqual({ ok: false, error: 'Linear request timed out' })
    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0]?.init?.signal).toBeInstanceOf(AbortSignal)
    expect(delays).toEqual([])
  })

  it.each(['TimeoutError', 'AbortError'])(
    'fetchIssues reports a timeout when reading the body throws %s',
    async (name) => {
      const fake = fakeFetch([() => failingBodyResponse(new DOMException('body aborted', name))])
      const { deps } = makeDeps(fake.fetch)

      const result = await fetchIssues(deps)

      expect(result).toEqual({ ok: false, error: 'Linear request timed out' })
      expect(fake.calls).toHaveLength(1)
    },
  )

  it('fetchIssues fails on a response that is not valid JSON', async () => {
    const fake = fakeFetch([() => new Response('<html>', { status: 200 })])
    const { deps } = makeDeps(fake.fetch)

    const result = await fetchIssues(deps)

    expect(result).toEqual({ ok: false, error: 'Linear response was not valid JSON' })
  })

  it.each([
    null,
    {},
    { data: {} },
    { data: { issues: { nodes: {} } } },
    { data: { issues: { nodes: [], pageInfo: {} } } },
    { data: { issues: { nodes: [], pageInfo: { hasNextPage: 'yes', endCursor: null } } } },
    { data: { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: 5 } } } },
    { errors: 'not an array' },
  ])('fetchIssues fails on a malformed page envelope %j', async (body) => {
    const fake = fakeFetch([() => jsonResponse(body)])
    const { deps } = makeDeps(fake.fetch)

    const result = await fetchIssues(deps)

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).not.toContain('SECRET')
    expect(fake.calls).toHaveLength(1)
  })

  it.each([null, ''])('fetchIssues fails when hasNextPage is true and the cursor is %j', async (endCursor) => {
    const page = pageOf([linearNode()], { hasNextPage: true, endCursor })
    const fake = fakeFetch([() => jsonResponse(page)])
    const { deps } = makeDeps(fake.fetch)

    const result = await fetchIssues(deps)

    expect(result).toEqual({ ok: false, error: 'Linear page is missing an end cursor' })
    expect(fake.calls).toHaveLength(1)
  })

  it('fetchIssues fails on a repeated cursor and returns no partial result', async () => {
    const first = pageOf([linearNode()], { hasNextPage: true, endCursor: 'same' })
    const second = pageOf([linearNode({ id: 'lin-2', identifier: 'TST-2' })], {
      hasNextPage: true,
      endCursor: 'same',
    })
    const fake = fakeFetch([() => jsonResponse(first), () => jsonResponse(second)])
    const { deps } = makeDeps(fake.fetch)

    const result = await fetchIssues(deps)

    expect(result).toEqual({ ok: false, error: 'Linear paging cursor repeated' })
    expect('items' in result).toBe(false)
    expect(fake.calls).toHaveLength(2)
  })

  it('fetchIssues stops at the page cap and returns no complete result', async () => {
    const handlers = Array.from(
      { length: 20 },
      (_, index) => () =>
        jsonResponse(
          pageOf([linearNode({ id: `lin-${String(index)}`, identifier: `TST-${String(index)}` })], {
            hasNextPage: true,
            endCursor: `cursor-${String(index)}`,
          }),
        ),
    )
    const fake = fakeFetch(handlers)
    const { deps } = makeDeps(fake.fetch)

    const result = await fetchIssues(deps)

    expect(result).toEqual({ ok: false, error: 'Linear paging exceeded 20 pages' })
    expect('items' in result).toBe(false)
    expect(fake.calls).toHaveLength(20)
  })

  it('fetchIssues discards earlier pages when a later page fails', async () => {
    const first = pageOf([linearNode()], { hasNextPage: true, endCursor: 'cursor-1' })
    const fake = fakeFetch([() => jsonResponse(first), ...Array.from({ length: 4 }, () => () => statusResponse(500))])
    const { deps, delays } = makeDeps(fake.fetch)

    const result = await fetchIssues(deps)

    expect(result).toEqual({ ok: false, error: 'Linear request failed with status 500' })
    expect('items' in result).toBe(false)
    expect(fake.calls).toHaveLength(5)
    expect(delays).toEqual([1000, 2000, 4000])
  })

  it('fetchIssues never logs the API key or ticket text on retries and skipped nodes', async () => {
    const badNode = linearNode({ id: 'lin-bad', title: SECRET_TEXT, url: 'not a url' })
    const fake = fakeFetch([
      () => statusResponse(429),
      () => jsonResponse(pageOf([linearNode({ title: SECRET_TEXT }), badNode])),
    ])
    const { deps, logs } = makeDeps(fake.fetch)

    const result = await fetchIssues(deps)

    expect(result.ok).toBe(true)
    expect(logs.length).toBeGreaterThan(0)
    expect(logs.join('\n')).not.toContain(API_KEY)
    expect(logs.join('\n')).not.toContain(SECRET_TEXT)
    expect(JSON.stringify(result)).not.toContain(API_KEY)
  })
})
