import { describe, expect, it } from 'vitest'
import { checkTickets, type GitHubCheckDeps } from './github-check'

const TOKEN = 'fake-github-token-for-tests'
const REPO = 'example/steward'
const BRANCHES_URL = 'https://api.github.com/repos/example/steward/branches?per_page=100&page=1'
const PULLS_URL = 'https://api.github.com/repos/example/steward/pulls?state=all&per_page=100&page=1'

type FetchCall = {
  input: string | URL | Request
  init: RequestInit | undefined
}

type FakeFetch = {
  fetch: typeof fetch
  calls: FetchCall[]
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function statusResponse(status: number, headers: Record<string, string> = {}): Response {
  return jsonResponse({ message: `synthetic ${String(status)}` }, status, headers)
}

function trackedStatusResponse(
  status: number,
  headers: Record<string, string> = {},
): { response: Response; cancelled: () => boolean } {
  let cancelled = false
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"message":"synthetic"}'))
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

function failingBodyResponse(error: unknown): Response {
  const body = new ReadableStream({
    start(controller) {
      controller.error(error)
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })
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

function branch(name: string): Record<string, unknown> {
  return { name, commit: { sha: 'abc' } }
}

function pull(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 1,
    title: 'TST-1: synthetic',
    head: { ref: 'feat/tst-1' },
    state: 'open',
    merged_at: null,
    draft: false,
    ...overrides,
  }
}

function branchesUrl(page: number): string {
  return `https://api.github.com/repos/${REPO}/branches?per_page=100&page=${String(page)}`
}

function pullsUrl(page: number): string {
  return `https://api.github.com/repos/${REPO}/pulls?state=all&per_page=100&page=${String(page)}`
}

function makeDeps(
  fetchImpl: typeof fetch,
  overrides: Partial<GitHubCheckDeps> = {},
): { deps: GitHubCheckDeps; logs: string[]; delays: number[] } {
  const logs: string[] = []
  const delays: number[] = []
  const deps: GitHubCheckDeps = {
    repo: REPO,
    token: TOKEN,
    fetch: fetchImpl,
    delay: async (ms) => {
      delays.push(ms)
    },
    log: (line) => {
      logs.push(line)
    },
    ...overrides,
  }
  return { deps, logs, delays }
}

describe('checkTickets', () => {
  it('checkTickets lists branches once, then pull requests per key, matching title and head branch', async () => {
    const fake = fakeFetch([
      () => jsonResponse([branch('main'), branch('TST-1'), branch('TST-12'), branch('feat/tst-2-x')]),
      () =>
        jsonResponse([
          pull({ title: 'TST-1: add x', head: { ref: 'work' } }),
          pull({
            title: 'add pagination',
            head: { ref: 'TST-1' },
            state: 'closed',
            merged_at: '2026-01-01T00:00:00Z',
          }),
          pull({ title: 'TST-1: old', head: { ref: 'old-branch' }, state: 'closed' }),
          pull({ title: 'TST-12: other', head: { ref: 'TST-12' } }),
          pull({ title: 'unrelated', head: { ref: 'work-2' } }),
        ]),
      () =>
        jsonResponse([
          pull({
            title: 'wip',
            head: { ref: 'feat/tst-2-x' },
            state: 'closed',
            merged_at: '2026-01-02T00:00:00Z',
          }),
        ]),
    ])
    const { deps, logs } = makeDeps(fake.fetch)

    const result = await checkTickets(deps, ['TST-1', 'TST-2'])

    expect(result.get('TST-1')).toEqual({
      kind: 'known',
      branches: ['TST-1'],
      pullRequests: [
        { title: 'TST-1: add x', headBranch: 'work', state: 'open' },
        { title: 'add pagination', headBranch: 'TST-1', state: 'merged' },
        { title: 'TST-1: old', headBranch: 'old-branch', state: 'closed' },
      ],
    })
    expect(result.get('TST-2')).toEqual({
      kind: 'known',
      branches: ['feat/tst-2-x'],
      pullRequests: [{ title: 'wip', headBranch: 'feat/tst-2-x', state: 'merged' }],
    })
    expect(fake.calls.map((call) => String(call.input))).toEqual([BRANCHES_URL, PULLS_URL, PULLS_URL])
    const headers = new Headers(fake.calls[0]?.init?.headers)
    expect(headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
    expect(headers.get('accept')).toBe('application/vnd.github+json')
    expect(logs.join('\n')).not.toContain(TOKEN)
  })

  it('checkTickets only makes GET calls to the branches and pulls paths', async () => {
    const fake = fakeFetch([() => jsonResponse([]), () => jsonResponse([]), () => jsonResponse([])])
    const { deps } = makeDeps(fake.fetch)

    await checkTickets(deps, ['TST-1', 'TST-2'])

    expect(fake.calls).toHaveLength(3)
    for (const call of fake.calls) {
      expect(call.init?.method).toBe('GET')
      expect(call.init?.body).toBeUndefined()
      const url = new URL(String(call.input))
      expect(`${url.origin}${url.pathname}`).toMatch(
        /^https:\/\/api\.github\.com\/repos\/example\/steward\/(branches|pulls)$/,
      )
      expect(url.searchParams.get('per_page')).toBe('100')
    }
  })

  it('checkTickets follows pages for branches and pull requests', async () => {
    const branchPageOne = Array.from({ length: 100 }, (_, index) => branch(`b-${String(index)}`))
    const pullPageOne = Array.from({ length: 100 }, (_, index) =>
      pull({ number: index + 1, title: `other ${String(index)}`, head: { ref: `b-${String(index)}` } }),
    )
    const fake = fakeFetch([
      () => jsonResponse(branchPageOne),
      () => jsonResponse([branch('TST-1')]),
      () => jsonResponse(pullPageOne),
      () => jsonResponse([pull({ title: 'TST-1: later page', head: { ref: 'work' } })]),
    ])
    const { deps } = makeDeps(fake.fetch)

    const result = await checkTickets(deps, ['TST-1'])

    expect(result.get('TST-1')).toEqual({
      kind: 'known',
      branches: ['TST-1'],
      pullRequests: [{ title: 'TST-1: later page', headBranch: 'work', state: 'open' }],
    })
    expect(fake.calls.map((call) => String(call.input))).toEqual([
      branchesUrl(1),
      branchesUrl(2),
      pullsUrl(1),
      pullsUrl(2),
    ])
  })

  it.each(['../bad', 'owner/name/extra', '', 'own er/name'])(
    'checkTickets treats repository %j as unknown without calling GitHub',
    async (repo) => {
      const fake = fakeFetch([])
      const { deps, logs } = makeDeps(fake.fetch, { repo })

      const result = await checkTickets(deps, ['TST-1'])

      expect(result.get('TST-1')).toEqual({ kind: 'unknown' })
      expect(fake.calls).toHaveLength(0)
      expect(logs.join('\n')).toContain('invalid repository name')
      expect(logs.join('\n')).not.toContain(TOKEN)
    },
  )

  it('checkTickets marks every key unknown when the branch list fails', async () => {
    const fake = fakeFetch([() => statusResponse(401)])
    const { deps, logs } = makeDeps(fake.fetch)

    const result = await checkTickets(deps, ['TST-1', 'TST-2'])

    expect([...result.entries()]).toEqual([
      ['TST-1', { kind: 'unknown' }],
      ['TST-2', { kind: 'unknown' }],
    ])
    expect(fake.calls).toHaveLength(1)
    expect(logs.join('\n')).toContain('status 401')
    expect(logs.join('\n')).not.toContain(TOKEN)
  })

  it('checkTickets keeps other keys known when one pull request list fails', async () => {
    const fake = fakeFetch([() => jsonResponse([branch('TST-1')]), () => statusResponse(404), () => jsonResponse([])])
    const { deps, logs } = makeDeps(fake.fetch)

    const result = await checkTickets(deps, ['TST-1', 'TST-2'])

    expect(result.get('TST-1')).toEqual({ kind: 'unknown' })
    expect(result.get('TST-2')).toEqual({ kind: 'known', branches: [], pullRequests: [] })
    expect(fake.calls).toHaveLength(3)
    expect(logs.join('\n')).toContain('status 404')
    expect(logs.join('\n')).not.toContain(TOKEN)
  })

  it('checkTickets retries a 429 after the base delay and then succeeds', async () => {
    const fake = fakeFetch([() => statusResponse(429), () => jsonResponse([]), () => jsonResponse([])])
    const { deps, logs, delays } = makeDeps(fake.fetch)

    const result = await checkTickets(deps, ['TST-1'])

    expect(result.get('TST-1')).toEqual({ kind: 'known', branches: [], pullRequests: [] })
    expect(fake.calls).toHaveLength(3)
    expect(delays).toEqual([1000])
    expect(logs.some((line) => line.includes('retry') && line.includes('429'))).toBe(true)
    expect(logs.join('\n')).not.toContain(TOKEN)
  })

  it.each<[string, Record<string, string>, number[]]>([
    ['honours Retry-After in seconds on a 429', { 'retry-after': '2' }, [2000]],
    ['caps a huge Retry-After at the maximum wait', { 'retry-after': '999999' }, [30_000]],
    ['ignores an invalid Retry-After and falls back to doubling', { 'retry-after': 'later' }, [1000, 2000]],
  ])('checkTickets %s', async (_name, headers, expectedDelays) => {
    const handlers = [
      ...Array.from({ length: expectedDelays.length }, () => () => statusResponse(429, headers)),
      () => jsonResponse([]),
      () => jsonResponse([]),
    ]
    const fake = fakeFetch(handlers)
    const { deps, delays } = makeDeps(fake.fetch)

    const result = await checkTickets(deps, ['TST-1'])

    expect(result.get('TST-1')).toEqual({ kind: 'known', branches: [], pullRequests: [] })
    expect(delays).toEqual(expectedDelays)
  })

  it.each<[string, Record<string, string>, number]>([
    ['x-ratelimit-remaining: 0', { 'x-ratelimit-remaining': '0' }, 1000],
    ['a retry-after header', { 'retry-after': '3' }, 3000],
  ])('checkTickets retries a 403 with %s as a rate limit', async (_name, headers, waitMs) => {
    const fake = fakeFetch([() => statusResponse(403, headers), () => jsonResponse([]), () => jsonResponse([])])
    const { deps, delays } = makeDeps(fake.fetch)

    const result = await checkTickets(deps, ['TST-1'])

    expect(result.get('TST-1')).toEqual({ kind: 'known', branches: [], pullRequests: [] })
    expect(delays).toEqual([waitMs])
  })

  it('checkTickets retries 5xx four times then marks unknown with the status only', async () => {
    const fake = fakeFetch(Array.from({ length: 4 }, () => () => statusResponse(500)))
    const { deps, logs, delays } = makeDeps(fake.fetch)

    const result = await checkTickets(deps, ['TST-1'])

    expect(result.get('TST-1')).toEqual({ kind: 'unknown' })
    expect(fake.calls).toHaveLength(4)
    expect(delays).toEqual([1000, 2000, 4000])
    expect(logs.join('\n')).toContain('status 500')
    expect(logs.join('\n')).not.toContain(TOKEN)
    expect(JSON.stringify([...result.entries()])).not.toContain(TOKEN)
  })

  it('checkTickets cancels failed response bodies before retrying and before failing', async () => {
    const retried = trackedStatusResponse(500)
    const terminal = trackedStatusResponse(403)
    const fake = fakeFetch([() => retried.response, () => terminal.response])
    const { deps, delays } = makeDeps(fake.fetch)

    const result = await checkTickets(deps, ['TST-1'])

    expect(result.get('TST-1')).toEqual({ kind: 'unknown' })
    expect(retried.cancelled()).toBe(true)
    expect(terminal.cancelled()).toBe(true)
    expect(fake.calls).toHaveLength(2)
    expect(delays).toEqual([1000])
  })

  it('checkTickets returns a fixed error and never logs the token when the network fails', async () => {
    const fake = fakeFetch([
      () => {
        throw new Error(`connect failed with ${TOKEN}`)
      },
    ])
    const { deps, logs } = makeDeps(fake.fetch)

    const result = await checkTickets(deps, ['TST-1'])

    expect(result.get('TST-1')).toEqual({ kind: 'unknown' })
    expect(logs).toEqual(['github: GitHub request failed: network error'])
    expect(logs.join('\n')).not.toContain(TOKEN)
    expect(JSON.stringify([...result.entries()])).not.toContain(TOKEN)
  })

  it('checkTickets treats a timeout as unknown and sends an abort signal', async () => {
    const fake = fakeFetch([
      () => {
        throw new DOMException('signal timed out', 'TimeoutError')
      },
    ])
    const { deps, delays } = makeDeps(fake.fetch)

    const result = await checkTickets(deps, ['TST-1'])

    expect(result.get('TST-1')).toEqual({ kind: 'unknown' })
    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0]?.init?.signal).toBeInstanceOf(AbortSignal)
    expect(delays).toEqual([])
  })

  it.each(['TimeoutError', 'AbortError'])(
    'checkTickets reports unknown when reading the body throws %s',
    async (name) => {
      const fake = fakeFetch([() => failingBodyResponse(new DOMException('body aborted', name))])
      const { deps } = makeDeps(fake.fetch)

      const result = await checkTickets(deps, ['TST-1'])

      expect(result.get('TST-1')).toEqual({ kind: 'unknown' })
      expect(fake.calls).toHaveLength(1)
    },
  )

  it('checkTickets treats a response that is not valid JSON as unknown', async () => {
    const fake = fakeFetch([() => new Response('<html>', { status: 200 })])
    const { deps } = makeDeps(fake.fetch)

    const result = await checkTickets(deps, ['TST-1'])

    expect(result.get('TST-1')).toEqual({ kind: 'unknown' })
  })

  it.each([{}, [{ name: 5 }], [null], [{ name: '' }], [{ commit: {} }]])(
    'checkTickets returns unknown for a malformed branch page %j',
    async (body) => {
      const fake = fakeFetch([() => jsonResponse(body)])
      const { deps } = makeDeps(fake.fetch)

      const result = await checkTickets(deps, ['TST-1'])

      expect(result.get('TST-1')).toEqual({ kind: 'unknown' })
      expect(fake.calls).toHaveLength(1)
    },
  )

  it.each([
    {},
    [null],
    [pull({ title: 5 })],
    [pull({ head: null })],
    [pull({ head: { ref: 5 } })],
    [pull({ state: 'merged' })],
    [pull({ merged_at: undefined })],
    [pull({ merged_at: 5 })],
  ])('checkTickets returns unknown for a malformed pulls page %j', async (body) => {
    const fake = fakeFetch([() => jsonResponse([branch('main')]), () => jsonResponse(body)])
    const { deps } = makeDeps(fake.fetch)

    const result = await checkTickets(deps, ['TST-1'])

    expect(result.get('TST-1')).toEqual({ kind: 'unknown' })
    expect(fake.calls).toHaveLength(2)
  })

  it('checkTickets stops at the branch page cap and returns unknown', async () => {
    const fullPage = Array.from({ length: 100 }, (_, index) => branch(`b-${String(index)}`))
    const fake = fakeFetch(Array.from({ length: 20 }, () => () => jsonResponse(fullPage)))
    const { deps } = makeDeps(fake.fetch)

    const result = await checkTickets(deps, ['TST-1'])

    expect(result.get('TST-1')).toEqual({ kind: 'unknown' })
    expect(fake.calls).toHaveLength(20)
  })

  it('checkTickets stops at the pull request page cap and returns unknown', async () => {
    const fullPage = Array.from({ length: 100 }, (_, index) =>
      pull({ number: index + 1, title: `other ${String(index)}`, head: { ref: `b-${String(index)}` } }),
    )
    const fake = fakeFetch([
      () => jsonResponse([branch('main')]),
      ...Array.from({ length: 20 }, () => () => jsonResponse(fullPage)),
    ])
    const { deps } = makeDeps(fake.fetch)

    const result = await checkTickets(deps, ['TST-1'])

    expect(result.get('TST-1')).toEqual({ kind: 'unknown' })
    expect(fake.calls).toHaveLength(21)
  })
})
