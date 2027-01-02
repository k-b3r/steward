import { describe, expect, it } from 'vitest'
import {
  createClaimBranch,
  createClaimCommit,
  openDraftPull,
  readClaimRepo,
  readCommit,
  readRepo,
  type GitHubDeps,
} from './github-client'

const TOKEN = 'fake-github-token-for-tests'
const REPO = 'example/steward'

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
  overrides: Partial<GitHubDeps> = {},
): { deps: GitHubDeps; logs: string[]; delays: number[] } {
  const logs: string[] = []
  const delays: number[] = []
  const deps: GitHubDeps = {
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

describe('readRepo', () => {
  it('readRepo returns every branch name and pull request, reading each list once', async () => {
    const fake = fakeFetch([
      () => jsonResponse([branch('main'), branch('TST-1')]),
      () =>
        jsonResponse([
          pull({ title: 'TST-1: add x', head: { ref: 'work' } }),
          pull({ title: 'old', head: { ref: 'TST-1' }, state: 'closed', merged_at: '2026-01-01T00:00:00Z' }),
          pull({ title: 'dropped', head: { ref: 'other' }, state: 'closed' }),
        ]),
    ])
    const { deps } = makeDeps(fake.fetch)

    await expect(readRepo(deps)).resolves.toEqual({
      ok: true,
      branches: ['main', 'TST-1'],
      pulls: [
        { title: 'TST-1: add x', headBranch: 'work', state: 'open' },
        { title: 'old', headBranch: 'TST-1', state: 'merged' },
        { title: 'dropped', headBranch: 'other', state: 'closed' },
      ],
    })
    expect(fake.calls.map((call) => String(call.input))).toEqual([branchesUrl(1), pullsUrl(1)])
    const headers = new Headers(fake.calls[0]?.init?.headers)
    expect(headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
    expect(headers.get('accept')).toBe('application/vnd.github+json')
  })

  it('readRepo only makes GET calls to the branches and pulls paths', async () => {
    const fake = fakeFetch([() => jsonResponse([]), () => jsonResponse([])])
    const { deps } = makeDeps(fake.fetch)

    await readRepo(deps)

    expect(fake.calls).toHaveLength(2)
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

  it.each(['../bad', 'owner/name/extra', '', 'own er/name'])(
    'readRepo fails for repository %j without calling GitHub',
    async (repo) => {
      const fake = fakeFetch([])
      const { deps } = makeDeps(fake.fetch, { repo })

      await expect(readRepo(deps)).resolves.toEqual({ ok: false, error: 'skipped check: invalid repository name' })
      expect(fake.calls).toHaveLength(0)
    },
  )

  it('readRepo does not list pull requests when the branch list fails', async () => {
    const fake = fakeFetch([() => statusResponse(401)])
    const { deps } = makeDeps(fake.fetch)

    await expect(readRepo(deps)).resolves.toEqual({ ok: false, error: 'GitHub request failed with status 401' })
    expect(fake.calls).toHaveLength(1)
  })

  it('readRepo returns a fixed error and never repeats the token when the network fails', async () => {
    const fake = fakeFetch([
      () => {
        throw new Error(`connect failed with ${TOKEN}`)
      },
    ])
    const { deps, logs } = makeDeps(fake.fetch)

    const result = await readRepo(deps)

    expect(result).toEqual({ ok: false, error: 'GitHub request failed: network error' })
    expect(logs).toEqual([])
    expect(JSON.stringify(result)).not.toContain(TOKEN)
  })

  it('readRepo follows pages for branches and pull requests', async () => {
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

    const result = await readRepo(deps)

    expect(result).toMatchObject({ ok: true })
    if (!result.ok) return
    expect(result.branches).toHaveLength(101)
    expect(result.branches.at(-1)).toBe('TST-1')
    expect(result.pulls).toHaveLength(101)
    expect(result.pulls.at(-1)).toEqual({ title: 'TST-1: later page', headBranch: 'work', state: 'open' })
    expect(fake.calls.map((call) => String(call.input))).toEqual([
      branchesUrl(1),
      branchesUrl(2),
      pullsUrl(1),
      pullsUrl(2),
    ])
  })

  it('readRepo retries a 429 after the base delay and then succeeds', async () => {
    const fake = fakeFetch([() => statusResponse(429), () => jsonResponse([]), () => jsonResponse([])])
    const { deps, logs, delays } = makeDeps(fake.fetch)

    const result = await readRepo(deps)

    expect(result).toEqual({ ok: true, branches: [], pulls: [] })
    expect(fake.calls).toHaveLength(3)
    expect(delays).toEqual([1000])
    expect(logs.some((line) => line.includes('retry') && line.includes('429'))).toBe(true)
    expect(logs.join('\n')).not.toContain(TOKEN)
  })

  it.each<[string, Record<string, string>, number[]]>([
    ['honours Retry-After in seconds on a 429', { 'retry-after': '2' }, [2000]],
    ['caps a huge Retry-After at the maximum wait', { 'retry-after': '999999' }, [30_000]],
    ['ignores an invalid Retry-After and falls back to doubling', { 'retry-after': 'later' }, [1000, 2000]],
  ])('readRepo %s', async (_name, headers, expectedDelays) => {
    const handlers = [
      ...Array.from({ length: expectedDelays.length }, () => () => statusResponse(429, headers)),
      () => jsonResponse([]),
      () => jsonResponse([]),
    ]
    const fake = fakeFetch(handlers)
    const { deps, delays } = makeDeps(fake.fetch)

    const result = await readRepo(deps)

    expect(result).toEqual({ ok: true, branches: [], pulls: [] })
    expect(delays).toEqual(expectedDelays)
  })

  it.each<[string, Record<string, string>, number]>([
    ['x-ratelimit-remaining: 0', { 'x-ratelimit-remaining': '0' }, 1000],
    ['a retry-after header', { 'retry-after': '3' }, 3000],
  ])('readRepo retries a 403 with %s as a rate limit', async (_name, headers, waitMs) => {
    const fake = fakeFetch([() => statusResponse(403, headers), () => jsonResponse([]), () => jsonResponse([])])
    const { deps, delays } = makeDeps(fake.fetch)

    const result = await readRepo(deps)

    expect(result).toEqual({ ok: true, branches: [], pulls: [] })
    expect(delays).toEqual([waitMs])
  })

  it('readRepo retries 5xx four times then fails with the status only', async () => {
    const fake = fakeFetch(Array.from({ length: 4 }, () => () => statusResponse(500)))
    const { deps, logs, delays } = makeDeps(fake.fetch)

    const result = await readRepo(deps)

    expect(result).toEqual({ ok: false, error: 'GitHub request failed with status 500' })
    expect(fake.calls).toHaveLength(4)
    expect(delays).toEqual([1000, 2000, 4000])
    expect(logs.join('\n')).toContain('status 500')
    expect(logs.join('\n')).not.toContain(TOKEN)
    expect(JSON.stringify(result)).not.toContain(TOKEN)
  })

  it('readRepo cancels failed response bodies before retrying and before failing', async () => {
    const retried = trackedStatusResponse(500)
    const terminal = trackedStatusResponse(403)
    const fake = fakeFetch([() => retried.response, () => terminal.response])
    const { deps, delays } = makeDeps(fake.fetch)

    const result = await readRepo(deps)

    expect(result).toEqual({ ok: false, error: 'GitHub request failed with status 403' })
    expect(retried.cancelled()).toBe(true)
    expect(terminal.cancelled()).toBe(true)
    expect(fake.calls).toHaveLength(2)
    expect(delays).toEqual([1000])
  })

  it('readRepo treats a timeout as a failure and sends an abort signal', async () => {
    const fake = fakeFetch([
      () => {
        throw new DOMException('signal timed out', 'TimeoutError')
      },
    ])
    const { deps, delays } = makeDeps(fake.fetch)

    const result = await readRepo(deps)

    expect(result).toEqual({ ok: false, error: 'GitHub request timed out' })
    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0]?.init?.signal).toBeInstanceOf(AbortSignal)
    expect(delays).toEqual([])
  })

  it.each(['TimeoutError', 'AbortError'])('readRepo fails when reading the body throws %s', async (name) => {
    const fake = fakeFetch([() => failingBodyResponse(new DOMException('body aborted', name))])
    const { deps } = makeDeps(fake.fetch)

    const result = await readRepo(deps)

    expect(result).toEqual({ ok: false, error: 'GitHub request timed out' })
    expect(fake.calls).toHaveLength(1)
  })

  it('readRepo treats a response that is not valid JSON as a failure', async () => {
    const fake = fakeFetch([() => new Response('<html>', { status: 200 })])
    const { deps } = makeDeps(fake.fetch)

    const result = await readRepo(deps)

    expect(result).toEqual({ ok: false, error: 'GitHub response was not valid JSON' })
  })

  it.each([{}, [{ name: 5 }], [null], [{ name: '' }], [{ commit: {} }]])(
    'readRepo fails on a malformed branch page %j',
    async (body) => {
      const fake = fakeFetch([() => jsonResponse(body)])
      const { deps } = makeDeps(fake.fetch)

      const result = await readRepo(deps)

      expect(result).toEqual({ ok: false, error: expect.stringContaining('GitHub branches response') })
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
  ])('readRepo fails on a malformed pulls page %j', async (body) => {
    const fake = fakeFetch([() => jsonResponse([branch('main')]), () => jsonResponse(body)])
    const { deps } = makeDeps(fake.fetch)

    const result = await readRepo(deps)

    expect(result).toEqual({ ok: false, error: expect.stringContaining('GitHub pulls response') })
    expect(fake.calls).toHaveLength(2)
  })

  it('readRepo stops at the branch page cap and fails', async () => {
    const fullPage = Array.from({ length: 100 }, (_, index) => branch(`b-${String(index)}`))
    const fake = fakeFetch(Array.from({ length: 20 }, () => () => jsonResponse(fullPage)))
    const { deps } = makeDeps(fake.fetch)

    const result = await readRepo(deps)

    expect(result).toEqual({ ok: false, error: 'GitHub paging exceeded 20 pages' })
    expect(fake.calls).toHaveLength(20)
  })

  it('readRepo stops at the pull request page cap and fails', async () => {
    const fullPage = Array.from({ length: 100 }, (_, index) =>
      pull({ number: index + 1, title: `other ${String(index)}`, head: { ref: `b-${String(index)}` } }),
    )
    const fake = fakeFetch([
      () => jsonResponse([branch('main')]),
      ...Array.from({ length: 20 }, () => () => jsonResponse(fullPage)),
    ])
    const { deps } = makeDeps(fake.fetch)

    const result = await readRepo(deps)

    expect(result).toEqual({ ok: false, error: 'GitHub paging exceeded 20 pages' })
    expect(fake.calls).toHaveLength(21)
  })
})

function claimPull(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 1,
    title: 'TST-1',
    head: { ref: 'TST-1', sha: 'a'.repeat(40), repo: { full_name: REPO } },
    state: 'open',
    merged_at: null,
    draft: true,
    user: { login: 'owner-login' },
    ...overrides,
  }
}

const SHA = 'a'.repeat(40)

describe('readClaimRepo', () => {
  it('readClaimRepo reads the default branch, the privacy, every branch with its sha and every pull', async () => {
    const fake = fakeFetch([
      () => jsonResponse({ default_branch: 'trunk', private: true }),
      () =>
        jsonResponse([
          { name: 'trunk', commit: { sha: SHA } },
          { name: 'TST-1', commit: { sha: SHA } },
        ]),
      () =>
        jsonResponse([
          claimPull(),
          claimPull({ draft: false, head: { ref: 'TST-1', sha: SHA, repo: null }, user: null }),
          claimPull({ head: { ref: 'work', sha: SHA, repo: { full_name: 'stranger/steward' } } }),
          claimPull({ state: 'closed', merged_at: '2026-01-01T00:00:00Z' }),
          claimPull({ head: { ref: 'own', sha: SHA, repo: { full_name: 'EXAMPLE/Steward' } } }),
        ]),
    ])
    const { deps } = makeDeps(fake.fetch)

    await expect(readClaimRepo(deps)).resolves.toEqual({
      ok: true,
      repo: {
        defaultBranch: 'trunk',
        repoIsPrivate: true,
        branches: [
          { name: 'trunk', sha: SHA },
          { name: 'TST-1', sha: SHA },
        ],
        pulls: [
          {
            number: 1,
            title: 'TST-1',
            headBranch: 'TST-1',
            headSha: SHA,
            state: 'open',
            draft: true,
            fork: false,
            author: 'owner-login',
          },
          {
            number: 1,
            title: 'TST-1',
            headBranch: 'TST-1',
            headSha: SHA,
            state: 'open',
            draft: false,
            fork: true,
            author: '',
          },
          {
            number: 1,
            title: 'TST-1',
            headBranch: 'work',
            headSha: SHA,
            state: 'open',
            draft: true,
            fork: true,
            author: 'owner-login',
          },
          {
            number: 1,
            title: 'TST-1',
            headBranch: 'TST-1',
            headSha: SHA,
            state: 'merged',
            draft: true,
            fork: false,
            author: 'owner-login',
          },
          {
            number: 1,
            title: 'TST-1',
            headBranch: 'own',
            headSha: SHA,
            state: 'open',
            draft: true,
            fork: false,
            author: 'owner-login',
          },
        ],
      },
    })
    expect(fake.calls.map((call) => String(call.input))).toEqual([
      `https://api.github.com/repos/${REPO}`,
      branchesUrl(1),
      pullsUrl(1),
    ])
    expect(fake.calls.every((call) => call.init?.method === 'GET')).toBe(true)
  })

  it.each([false, undefined, 'yes'])(
    'readClaimRepo reports the repository visibility as unknown when GitHub says %j',
    async (isPrivate) => {
      const fake = fakeFetch([
        () => jsonResponse({ default_branch: 'main', private: isPrivate }),
        () => jsonResponse([]),
        () => jsonResponse([]),
      ])
      const { deps } = makeDeps(fake.fetch)

      const result = await readClaimRepo(deps)

      expect(result).toMatchObject({ ok: true, repo: { repoIsPrivate: isPrivate === false ? false : null } })
    },
  )

  it('readClaimRepo reads the branch and pull pages and fails when they do not all fit', async () => {
    const fullPage = Array.from({ length: 100 }, (_, index) => ({ name: `b-${String(index)}`, commit: { sha: SHA } }))
    const fake = fakeFetch([
      () => jsonResponse({ default_branch: 'main', private: false }),
      ...Array.from({ length: 20 }, () => () => jsonResponse(fullPage)),
    ])
    const { deps } = makeDeps(fake.fetch)

    await expect(readClaimRepo(deps)).resolves.toEqual({
      ok: false,
      failure: 'infra',
      error: 'GitHub paging exceeded 20 pages',
    })
    expect(fake.calls).toHaveLength(21)
  })

  const repo = () => jsonResponse({ default_branch: 'main', private: true })
  it.each<[string, Array<() => Response>, 'setup' | 'infra']>([
    ['the repository is not there', [() => statusResponse(404)], 'setup'],
    ['the login is refused', [() => statusResponse(401)], 'setup'],
    ['a branch has no commit sha', [repo, () => jsonResponse([{ name: 'main', commit: {} }])], 'infra'],
    ['the pull list is not an array', [repo, () => jsonResponse([]), () => jsonResponse({})], 'infra'],
  ])('readClaimRepo fails when %s', async (_name, handlers, failure) => {
    const fake = fakeFetch(handlers)
    const { deps } = makeDeps(fake.fetch)

    const result = await readClaimRepo(deps)

    expect(result).toMatchObject({ ok: false, failure })
    expect(JSON.stringify(result)).not.toContain(TOKEN)
  })

  it.each<[string, unknown]>([
    ['draft not a boolean', claimPull({ draft: 'yes' })],
    ['head sha too short', claimPull({ head: { ref: 'TST-1', sha: 'abc', repo: null } })],
    ['fork repository without a name', claimPull({ head: { ref: 'TST-1', sha: SHA, repo: {} } })],
    ['author without a login', claimPull({ user: {} })],
    ['number missing', claimPull({ number: undefined })],
    ['number not a positive whole number', claimPull({ number: '7/../../secrets' })],
  ])('readClaimRepo fails on a pull whose %s', async (_name, pull) => {
    const fake = fakeFetch([
      () => jsonResponse({ default_branch: 'main', private: true }),
      () => jsonResponse([]),
      () => jsonResponse([pull]),
    ])
    const { deps } = makeDeps(fake.fetch)

    await expect(readClaimRepo(deps)).resolves.toEqual({
      ok: false,
      failure: 'infra',
      error: 'GitHub pulls response has an unexpected shape',
    })
  })

  it('readClaimRepo sends nothing for an invalid repository name', async () => {
    const fake = fakeFetch([])
    const { deps } = makeDeps(fake.fetch, { repo: '../bad' })

    await expect(readClaimRepo(deps)).resolves.toEqual({
      ok: false,
      failure: 'setup',
      error: 'invalid repository name',
    })
    expect(fake.calls).toHaveLength(0)
  })

  it('readClaimRepo fails setup when a 401 lands on the fourth try', async () => {
    const fake = fakeFetch([
      () => statusResponse(500),
      () => statusResponse(500),
      () => statusResponse(500),
      () => statusResponse(401),
    ])
    const { deps, delays } = makeDeps(fake.fetch)

    await expect(readClaimRepo(deps)).resolves.toEqual({
      ok: false,
      failure: 'setup',
      error: 'GitHub request failed with status 401',
    })
    expect(delays).toEqual([1000, 2000, 4000])
  })

  it('readClaimRepo fails on a malformed repository answer without reading further', async () => {
    const fake = fakeFetch([() => jsonResponse({ private: true })])
    const { deps } = makeDeps(fake.fetch)

    await expect(readClaimRepo(deps)).resolves.toEqual({
      ok: false,
      failure: 'infra',
      error: 'GitHub repository response had an unexpected shape',
    })
    expect(fake.calls).toHaveLength(1)
  })
})

describe('readCommit', () => {
  it('readCommit returns the message and the tree of a commit', async () => {
    const fake = fakeFetch([() => jsonResponse({ message: 'claim TST-1', tree: { sha: SHA } })])
    const { deps } = makeDeps(fake.fetch)

    await expect(readCommit(deps, SHA)).resolves.toEqual({ ok: true, message: 'claim TST-1', tree: SHA })
    expect(fake.calls.map((call) => String(call.input))).toEqual([
      `https://api.github.com/repos/${REPO}/git/commits/${SHA}`,
    ])
  })

  it.each<[string, Partial<GitHubDeps>, string]>([
    ['an invalid repository name', { repo: '../bad' }, 'invalid repository name'],
    ['a sha that is not a sha', {}, 'invalid commit sha'],
  ])('readCommit sends nothing for %s', async (_name, over, error) => {
    const fake = fakeFetch([])
    const { deps } = makeDeps(fake.fetch, over)
    const sha = over.repo === undefined ? 'short' : SHA

    await expect(readCommit(deps, sha)).resolves.toEqual({ ok: false, failure: 'setup', error })
    expect(fake.calls).toHaveLength(0)
  })

  it('readCommit fails on an unexpected shape and gives a 404 the setup kind', async () => {
    const wrongShape = makeDeps(fakeFetch([() => jsonResponse({ message: 'no tree' })]).fetch).deps
    const missing = makeDeps(fakeFetch([() => statusResponse(404)]).fetch).deps

    await expect(readCommit(wrongShape, SHA)).resolves.toEqual({
      ok: false,
      failure: 'infra',
      error: 'GitHub commit response had an unexpected shape',
    })
    await expect(readCommit(missing, SHA)).resolves.toEqual({
      ok: false,
      failure: 'setup',
      error: 'GitHub request failed with status 404',
    })
  })
})

describe('the claim writes', () => {
  const AUTHOR = { name: 'Steward Bot', email: 'steward@example.com' }
  const commit = { message: 'claim TST-1\n\nsteward-job: job-1', tree: 'b'.repeat(40), parent: SHA, author: AUTHOR }

  it('createClaimCommit sends an empty commit on the parent with the author as committer', async () => {
    const fake = fakeFetch([() => jsonResponse({ sha: SHA }, 201)])
    const { deps } = makeDeps(fake.fetch)

    await expect(createClaimCommit(deps, commit)).resolves.toEqual({ ok: true, sha: SHA })
    expect(fake.calls.map((call) => call.init?.method)).toEqual(['POST'])
    expect(String(fake.calls[0]?.input)).toBe(`https://api.github.com/repos/${REPO}/git/commits`)
    expect(JSON.parse(String(fake.calls[0]?.init?.body))).toEqual({
      message: commit.message,
      tree: commit.tree,
      parents: [SHA],
      author: AUTHOR,
      committer: AUTHOR,
    })
    const headers = new Headers(fake.calls[0]?.init?.headers)
    expect(headers.get('content-type')).toBe('application/json')
    expect(headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
  })

  it('createClaimBranch creates refs/heads/<name> at the commit in one call', async () => {
    const fake = fakeFetch([() => jsonResponse({ ref: 'refs/heads/TST-1' }, 201)])
    const { deps } = makeDeps(fake.fetch)

    await expect(createClaimBranch(deps, { name: 'TST-1', sha: SHA })).resolves.toEqual({ ok: true })
    expect(String(fake.calls[0]?.input)).toBe(`https://api.github.com/repos/${REPO}/git/refs`)
    expect(JSON.parse(String(fake.calls[0]?.init?.body))).toEqual({ ref: 'refs/heads/TST-1', sha: SHA })
  })

  it('openDraftPull opens a draft pull request and never forces or asks for a ready one', async () => {
    const fake = fakeFetch([() => jsonResponse({ number: 1 }, 201)])
    const { deps } = makeDeps(fake.fetch)
    const pull = { title: 'TST-1', head: 'TST-1', base: 'main', body: 'Claimed' }

    await expect(openDraftPull(deps, pull)).resolves.toEqual({ ok: true })
    expect(String(fake.calls[0]?.input)).toBe(`https://api.github.com/repos/${REPO}/pulls`)
    expect(JSON.parse(String(fake.calls[0]?.init?.body))).toEqual({ ...pull, draft: true })
  })

  it.each<[string, (deps: GitHubDeps) => Promise<unknown>]>([
    ['createClaimCommit', (deps) => createClaimCommit(deps, commit)],
    ['createClaimBranch', (deps) => createClaimBranch(deps, { name: 'TST-1', sha: SHA })],
    ['openDraftPull', (deps) => openDraftPull(deps, { title: 'T', head: 'T', base: 'main', body: 'b' })],
  ])('%s reports a 422 as refused, not as a failure', async (_name, call) => {
    const fake = fakeFetch([() => statusResponse(422)])

    await expect(call(makeDeps(fake.fetch).deps)).resolves.toEqual({ ok: false, refused: true })
    expect(fake.calls).toHaveLength(1)
  })

  it.each([
    {
      name: 'a 500 it keeps answering',
      code: 500,
      failure: 'infra',
      error: 'GitHub request failed with status 500',
      waits: [1000, 2000, 4000],
    },
    { name: 'a plain 403', code: 403, failure: 'setup', error: 'GitHub request failed with status 403', waits: [] },
  ] as const)('openDraftPull fails on $name', async ({ code, failure, error, waits }) => {
    const handlers = Array.from({ length: waits.length + 1 }, () => () => statusResponse(code))
    const fake = fakeFetch(handlers)
    const { deps, delays } = makeDeps(fake.fetch)

    const result = await openDraftPull(deps, { title: 'T', head: 'T', base: 'main', body: 'b' })

    expect(result).toEqual({ ok: false, refused: false, failure, error })
    expect(delays).toEqual(waits)
  })

  it('openDraftPull fails when the 201 answer is not JSON', async () => {
    const fake = fakeFetch([() => new Response('<html>', { status: 201 })])
    const { deps } = makeDeps(fake.fetch)

    await expect(openDraftPull(deps, { title: 'T', head: 'T', base: 'main', body: 'b' })).resolves.toEqual({
      ok: false,
      refused: false,
      failure: 'infra',
      error: 'GitHub response was not valid JSON',
    })
  })

  it.each<[string, (deps: GitHubDeps) => Promise<unknown>, Partial<GitHubDeps>]>([
    ['a bad repository name', (deps) => createClaimCommit(deps, commit), { repo: '../bad' }],
    ['a bad parent sha', (deps) => createClaimCommit(deps, { ...commit, parent: 'short' }), {}],
    ['a bad tree sha', (deps) => createClaimCommit(deps, { ...commit, tree: 'short' }), {}],
    ['a bad branch sha', (deps) => createClaimBranch(deps, { name: 'TST-1', sha: 'short' }), {}],
    [
      'a bad repository name for a pull',
      (deps) => openDraftPull(deps, { title: 'T', head: 'T', base: 'm', body: 'b' }),
      { repo: '../bad' },
    ],
  ])('the claim writes send nothing for %s', async (_name, call, over) => {
    const fake = fakeFetch([])
    const { deps } = makeDeps(fake.fetch, over)

    await expect(call(deps)).resolves.toMatchObject({ ok: false, refused: false, failure: 'setup' })
    expect(fake.calls).toHaveLength(0)
  })

  it('createClaimCommit fails on a 201 whose sha is missing', async () => {
    const fake = fakeFetch([() => jsonResponse({}, 201)])
    const { deps } = makeDeps(fake.fetch)

    await expect(createClaimCommit(deps, commit)).resolves.toEqual({
      ok: false,
      refused: false,
      failure: 'infra',
      error: 'GitHub write response had an unexpected shape',
    })
  })
})
