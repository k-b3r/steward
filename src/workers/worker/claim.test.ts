import { describe, expect, it, vi } from 'vitest'
import { ClaimError, type ClaimSettings } from '../../modules/claim'
import type { Job } from '../../modules/jobs'
import type { Delay } from '../../platform/delay'
import { loadClaim, ticketClaim, type ClaimWiring } from './claim'

const SETTINGS: ClaimSettings = {
  ghAccount: 'fake-account',
  githubRepo: 'example/repo',
  author: { name: 'Steward Bot', email: 'steward@example.com' },
}
const ENV = {
  CLAIM_ENABLED: 'true',
  GH_ACCOUNT: 'fake-account',
  GITHUB_REPO: 'example/repo',
  CLAIM_AUTHOR_NAME: 'Steward Bot',
  CLAIM_AUTHOR_EMAIL: 'steward@example.com',
}
const TOKEN = 'fake-github-token-for-tests'
const SHA = 'a'.repeat(40)
const job = {
  id: 'job-1',
  workItem: { ticketKey: 'TST-1', url: 'https://example.com/example-team/issue/TST-1' },
} as Job

const gotToken = () => Promise.resolve({ ok: true as const, token: TOKEN })
const noToken = () => Promise.resolve({ ok: false as const, error: 'gh auth token failed (exit 1)' })

/** What GitHub answers, by method and path, for a repository where nobody holds the ticket. */
const ANSWERS: Record<string, unknown> = {
  'GET /repos/example/repo': { default_branch: 'main', private: true },
  'GET /repos/example/repo/branches': [{ name: 'main', commit: { sha: SHA } }],
  'GET /repos/example/repo/pulls': [],
  [`GET /repos/example/repo/git/commits/${SHA}`]: { message: 'init', tree: { sha: SHA } },
  'POST /repos/example/repo/git/commits': { sha: SHA },
  'POST /repos/example/repo/git/refs': {},
  'POST /repos/example/repo/pulls': {},
}
const WRITES = ['POST /repos/example/repo/git/commits', 'POST /repos/example/repo/git/refs']

/** A fake GitHub. Like `fetch`, it sends nothing for a signal that has already aborted. */
function github(answer: (route: string) => Response = (route) => new Response(JSON.stringify(ANSWERS[route]))) {
  const sent: string[] = []
  const logins = new Set<string | null>()
  const fetchFake = (input: string, init: RequestInit): Promise<Response> => {
    if (init.signal?.aborted) return Promise.reject(new DOMException('aborted', 'AbortError'))
    const route = `${init.method} ${new URL(input).pathname}`
    sent.push(route)
    logins.add(new Headers(init.headers).get('authorization'))
    return Promise.resolve(answer(route))
  }
  return { fetch: fetchFake as unknown as typeof fetch, sent, logins }
}

function wiring(over: Partial<ClaimWiring> = {}) {
  const lines: string[] = []
  const fake = github()
  const all: ClaimWiring = {
    readToken: vi.fn(gotToken),
    fetch: fake.fetch,
    delay: () => Promise.resolve(),
    log: (line) => lines.push(line),
    ...over,
  }
  return { all, lines, fake }
}

const live = () => new AbortController().signal

describe('loadClaim', () => {
  it('loadClaim asks for no token while the claim is off', async () => {
    const readToken = vi.fn()

    await expect(loadClaim({ GH_ACCOUNT: 'fake-account' }, false, readToken)).resolves.toEqual({
      ok: true,
      settings: null,
    })
    expect(readToken).not.toHaveBeenCalled()
  })

  it('loadClaim refuses to turn the claim on while the runner is fake, without calling gh', async () => {
    const readToken = vi.fn()

    await expect(loadClaim(ENV, true, readToken)).resolves.toEqual({
      ok: false,
      error: 'CLAIM_ENABLED: claiming is blocked until a real runner exists',
    })
    expect(readToken).not.toHaveBeenCalled()
  })

  it('loadClaim gives the settings once gh has a token for the account', async () => {
    const readToken = vi.fn(gotToken)

    await expect(loadClaim(ENV, false, readToken)).resolves.toEqual({ ok: true, settings: SETTINGS })
    expect(readToken).toHaveBeenCalledWith('fake-account')
  })

  it('loadClaim names GH_ACCOUNT, not its value, when gh has no token for it', async () => {
    await expect(loadClaim(ENV, false, noToken)).resolves.toEqual({
      ok: false,
      error: 'GH_ACCOUNT: gh auth token failed (exit 1). Check that the account is logged in: gh auth status',
    })
  })
})

describe('ticketClaim', () => {
  it('ticketClaim claims the ticket in the set repository, with a token read for each claim', async () => {
    const { all, fake, lines } = wiring()
    const claim = ticketClaim(all, SETTINGS)

    await expect(claim.ticket(job, live())).resolves.toEqual({ kind: 'ready' })
    await claim.ticket(job, live())

    expect(fake.sent).toEqual(expect.arrayContaining([...WRITES, 'POST /repos/example/repo/pulls']))
    expect([...fake.logins]).toEqual([`Bearer ${TOKEN}`])
    expect(all.readToken).toHaveBeenCalledTimes(2)
    expect(lines).toContain('claim: TST-1: claimed')
    expect(lines.join('\n')).not.toContain(TOKEN)
  })

  it('ticketClaim fails as infra and sends nothing when gh has no token', async () => {
    const { all, fake } = wiring({ readToken: noToken })

    const failed = ticketClaim(all, SETTINGS).ticket(job, live())

    await expect(failed).rejects.toBeInstanceOf(ClaimError)
    await expect(failed).rejects.toMatchObject({ failure: 'infra', message: 'gh auth token failed (exit 1)' })
    expect(fake.sent).toEqual([])
  })

  it('ticketClaim sends no write once its signal aborts, as on a stop, a cancel or a lost lock', async () => {
    const stop = new AbortController()
    const fake = github((route) => {
      if (route === 'GET /repos/example/repo/pulls') stop.abort()
      return new Response(JSON.stringify(ANSWERS[route]))
    })
    const { all, lines } = wiring({ fetch: fake.fetch })

    await expect(ticketClaim(all, SETTINGS).ticket(job, stop.signal)).rejects.toBeInstanceOf(ClaimError)

    expect(fake.sent.at(-1)).toBe('GET /repos/example/repo/pulls')
    expect(fake.sent.filter((route) => route.startsWith('POST'))).toEqual([])
    expect(lines).toEqual([])
  })

  it('ticketClaim leaves the failure comment on the draft pull request of the claim', async () => {
    const claimed: Record<string, unknown> = {
      'GET /repos/example/repo/branches': [
        { name: 'main', commit: { sha: SHA } },
        { name: 'TST-1', commit: { sha: SHA } },
      ],
      'GET /repos/example/repo/pulls': [
        {
          number: 7,
          title: 'TST-1',
          head: { ref: 'TST-1', sha: SHA, repo: { full_name: 'example/repo' } },
          state: 'open',
          merged_at: null,
          draft: true,
          user: { login: 'fake-account' },
        },
      ],
      [`GET /repos/example/repo/git/commits/${SHA}`]: {
        message: 'claim TST-1\n\nsteward-job: job-1',
        tree: { sha: SHA },
      },
      'GET /repos/example/repo/issues/7/comments': [],
      'POST /repos/example/repo/issues/7/comments': {},
    }
    const fake = github((route) => new Response(JSON.stringify(claimed[route] ?? ANSWERS[route])))
    const { all } = wiring({ fetch: fake.fetch })

    await ticketClaim(all, SETTINGS).noteFailure(job, live())

    expect(fake.sent.at(-1)).toBe('POST /repos/example/repo/issues/7/comments')
  })

  it('ticketClaim asks whether the ticket is still the job and leaves the sub-agent note, both on GitHub', async () => {
    const fake = github()
    const { all } = wiring({ fetch: fake.fetch })
    const claim = ticketClaim(all, SETTINGS)

    await expect(claim.holds(job, live())).resolves.toBe(false)
    await claim.noteSubagent(job, live())

    expect(fake.sent.filter((route) => route.startsWith('POST'))).toEqual([])
    expect(fake.sent).toContain('GET /repos/example/repo/pulls')
  })

  it('ticketClaim ends a retry wait with its signal', async () => {
    const stop = new AbortController()
    const delay = vi.fn<Delay>(() => {
      stop.abort()
      return Promise.resolve()
    })
    const fake = github(() => new Response('{}', { status: 500 }))
    const { all } = wiring({ fetch: fake.fetch, delay })

    await expect(ticketClaim(all, SETTINGS).ticket(job, stop.signal)).rejects.toBeInstanceOf(ClaimError)

    expect(delay).toHaveBeenCalledWith(1_000, stop.signal)
    expect(fake.sent).toHaveLength(1)
  })
})
