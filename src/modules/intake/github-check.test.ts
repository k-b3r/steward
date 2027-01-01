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
  it('checkTickets lists branches and pull requests once, then filters per key by title and head branch', async () => {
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
    expect(fake.calls.map((call) => String(call.input))).toEqual([BRANCHES_URL, PULLS_URL])
    const headers = new Headers(fake.calls[0]?.init?.headers)
    expect(headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
    expect(headers.get('accept')).toBe('application/vnd.github+json')
    expect(logs.join('\n')).not.toContain(TOKEN)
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

  it('checkTickets marks every key unknown when the pull request list fails', async () => {
    const fake = fakeFetch([() => jsonResponse([branch('TST-1')]), () => statusResponse(404)])
    const { deps, logs } = makeDeps(fake.fetch)

    const result = await checkTickets(deps, ['TST-1', 'TST-2'])

    expect([...result.entries()]).toEqual([
      ['TST-1', { kind: 'unknown' }],
      ['TST-2', { kind: 'unknown' }],
    ])
    expect(fake.calls).toHaveLength(2)
    expect(logs.join('\n')).toContain('status 404')
    expect(logs.join('\n')).not.toContain(TOKEN)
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
})
