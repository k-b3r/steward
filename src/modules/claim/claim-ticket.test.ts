import { afterEach, describe, expect, it } from 'vitest'
import type { Job } from '../jobs'
import { claimCommitMessage } from './claim-text'
import { ClaimError, claimTicket, type ClaimDeps } from './claim-ticket'

const TOKEN = 'fake-github-token-for-tests'
const REPO = 'example/steward'
const JOB_ID = '00000000-0000-4000-8000-000000000001'
const LINK = 'https://example.com/example-team/issue/TST-12'
const AUTHOR = { name: 'Steward Bot', email: 'steward@example.com' }
const MAIN = 'a'.repeat(40)
const MAIN_TREE = 'b'.repeat(40)
const OWNER_SHA = 'c'.repeat(40)
const MARKED = claimCommitMessage('TST-12', JOB_ID)
const JOB: Pick<Job, 'id' | 'workItem'> = {
  id: JOB_ID,
  workItem: {
    source: 'linear',
    trackerId: 'tracker-id',
    ticketKey: 'TST-12',
    title: 'SECRET-TITLE',
    body: 'SECRET-BODY',
    url: `${LINK}/secret-title-slug`,
  },
}

type Route = 'GET /' | 'GET /branches' | 'GET /pulls' | 'GET /git/commits' | Write
type Write = 'POST /git/commits' | 'POST /git/refs' | 'POST /pulls'
type Call = { route: Route; url: string; body: Record<string, unknown> | undefined }
/** Answers one request in place of the fake. `apply` does what GitHub would do and returns its answer. */
type Hook = (apply: () => Response) => Response

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers })
const status =
  (code: number, headers: Record<string, string> = {}): Hook =>
  () =>
    json({ message: 'synthetic' }, code, headers)
const lostBefore: Hook = () => {
  throw new TypeError(`connection reset ${TOKEN}`)
}
/** GitHub does the write, then the connection drops before its answer arrives. */
const lostAfter: Hook = (apply) => {
  apply()
  throw new TypeError(`connection reset ${TOKEN}`)
}
/** GitHub does the write, then answers 500: the client sends the same write again. */
const serverErrorAfter: Hook = (apply) => {
  apply()
  return json({ message: 'synthetic' }, 500)
}

function pull(over: Record<string, unknown> = {}) {
  return {
    title: 'TST-12',
    head: { ref: 'TST-12', sha: OWNER_SHA, repo: { full_name: REPO } },
    base: { repo: { full_name: REPO } },
    state: 'open',
    merged_at: null,
    draft: true,
    user: { login: 'owner-login' },
    ...over,
  }
}

/** A repository that behaves like GitHub for the calls a claim makes, with hooks to break any of them. */
class FakeGitHub {
  branches = new Map([['main', MAIN]])
  commits = new Map([[MAIN, { message: 'init', tree: { sha: MAIN_TREE } }]])
  pulls: Array<ReturnType<typeof pull>> = []
  info: unknown = { default_branch: 'main', private: true }
  calls: Call[] = []
  private hooks = new Map<Route, Hook[]>()
  private made = 0

  /** The next requests to `route` are answered by `hooks`, one each. */
  on(route: Route, ...hooks: Hook[]) {
    this.hooks.set(route, hooks)
  }

  writes() {
    return this.calls.filter((call) => call.route.startsWith('POST')).map((call) => call.route)
  }

  bodyOf(route: Write) {
    return this.calls.find((call) => call.route === route)?.body
  }

  /** A branch at a commit of its own with `message`. */
  push(name: string, message: string) {
    this.commits.set(OWNER_SHA, { message, tree: { sha: MAIN_TREE } })
    this.branches.set(name, OWNER_SHA)
  }

  fetch = (async (input: string, init: RequestInit): Promise<Response> => {
    const url = new URL(input)
    const path = url.pathname.replace(`/repos/${REPO}`, '') || '/'
    const route = `${init.method} ${path.replace(/^(\/git\/commits)\/.+$/, '$1')}` as Route
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined
    this.calls.push({ route, url: input, body })
    const authorized = new Headers(init.headers).get('authorization') === `Bearer ${TOKEN}`
    if (init.method !== 'GET' && init.method !== 'POST') throw new Error(`unexpected method ${init.method}`)
    const apply = () => (authorized ? this.answer(route, path, body ?? {}) : json({}, 401))
    return this.hooks.get(route)?.shift()?.(apply) ?? apply()
  }) as unknown as typeof fetch

  private answer(route: Route, path: string, body: Record<string, unknown>): Response {
    if (route === 'GET /') return json(this.info)
    if (route === 'GET /branches') return json([...this.branches].map(([name, sha]) => ({ name, commit: { sha } })))
    if (route === 'GET /pulls') return json(this.pulls)
    if (route === 'GET /git/commits') return json(this.commits.get(path.split('/').at(-1) ?? ''))
    if (route === 'POST /git/commits') {
      const sha = String((this.made += 1)).padStart(40, '0')
      this.commits.set(sha, { message: String(body.message), tree: { sha: String(body.tree) } })
      return json({ sha }, 201)
    }
    if (route === 'POST /git/refs') {
      const name = String(body.ref).replace('refs/heads/', '')
      if (this.branches.has(name)) return json({ message: 'Reference already exists' }, 422)
      this.branches.set(name, String(body.sha))
      return json({}, 201)
    }
    const head = String(body.head)
    const ours = (seen: ReturnType<typeof pull>) => seen.head.ref === head && seen.head.repo?.full_name === REPO
    if (this.pulls.some((seen) => seen.state === 'open' && ours(seen))) return json({}, 422)
    const sha = this.branches.get(head) ?? ''
    this.pulls.push(pull({ title: body.title, head: { ref: head, sha, repo: { full_name: REPO } } }))
    return json({}, 201)
  }
}

/** Every log line and error of a test, checked after it for the token and the ticket text. */
let said: string[] = []
let fakes: FakeGitHub[] = []

afterEach(() => {
  const sent = fakes.flatMap((fake) => fake.calls.map((call) => JSON.stringify(call)))
  expect([...said, ...sent].join('\n')).not.toMatch(new RegExp(`${TOKEN}|SECRET|secret-title`))
  said = []
  fakes = []
})

function github() {
  const fake = new FakeGitHub()
  fakes.push(fake)
  return fake
}

async function claim(fake: FakeGitHub, over: Partial<ClaimDeps> = {}) {
  const deps: ClaimDeps = {
    repo: REPO,
    token: TOKEN,
    account: 'Owner-Login',
    author: AUTHOR,
    fetch: fake.fetch,
    delay: async () => {},
    log: (line) => {
      said.push(line)
    },
    ...over,
  }
  try {
    return await claimTicket(deps, JOB)
  } catch (error) {
    if (!(error instanceof ClaimError)) throw error
    said.push(error.message, error.stack ?? '', JSON.stringify(error))
    return { kind: 'failed' as const, failure: error.failure, error: error.message }
  }
}

const READY = { kind: 'ready' }
const failed = (failure: 'infra' | 'setup') => ({ kind: 'failed', failure })
const ALL_WRITES: Write[] = ['POST /git/commits', 'POST /git/refs', 'POST /pulls']

describe('claimTicket', () => {
  it('claimTicket makes an empty commit with the marker, the branch and a draft pull request', async () => {
    const fake = github()

    await expect(claim(fake)).resolves.toEqual(READY)

    expect(fake.writes()).toEqual(ALL_WRITES)
    const commit = { message: MARKED, tree: MAIN_TREE, parents: [MAIN], author: AUTHOR, committer: AUTHOR }
    expect(fake.bodyOf('POST /git/commits')).toEqual(commit)
    expect(fake.bodyOf('POST /git/refs')).toEqual({ ref: 'refs/heads/TST-12', sha: '1'.padStart(40, '0') })
    expect(fake.bodyOf('POST /pulls')).toMatchObject({ title: 'TST-12', head: 'TST-12', base: 'main', draft: true })
    expect(said).toEqual(['claim: TST-12: claimed'])
  })

  it('claimTicket builds the claim on the repository default branch, whatever it is called', async () => {
    const fake = github()
    fake.info = { default_branch: 'trunk', private: true }
    fake.branches = new Map([['trunk', MAIN]])

    await expect(claim(fake)).resolves.toEqual(READY)

    expect(fake.bodyOf('POST /git/commits')).toMatchObject({ parents: [MAIN] })
    expect(fake.bodyOf('POST /pulls')).toMatchObject({ base: 'trunk' })
  })

  it.each([
    ['private', true, true],
    ['public', false, false],
    ['of unknown visibility', undefined, false],
  ])('claimTicket on a repository that is %s sends the ticket link: %s', async (_name, isPrivate, linked) => {
    const fake = github()
    fake.info = { default_branch: 'main', private: isPrivate }

    await claim(fake)

    const body = String(fake.bodyOf('POST /pulls')?.body)
    const fixed = 'Claimed by steward. To take this ticket over, push a commit to this branch.'
    const marker = `<!-- steward:job=${JOB_ID} -->`
    expect(body).toBe(linked ? `${LINK}\n\n${fixed}\n\n${marker}` : `${fixed}\n\n${marker}`)
  })

  it.each<[string, (fake: FakeGitHub) => void, string]>([
    ['another branch names the key', (fake) => fake.push('feat/tst-12-x', 'work'), 'other-branch'],
    ['the key branch has no marker', (fake) => fake.push('TST-12', 'my work'), 'unmarked-branch'],
    ['the key branch has another job', (fake) => fake.push('TST-12', 'steward-job: other'), 'unmarked-branch'],
    [
      'a merged PR names the key',
      (fake) => fake.pulls.push(pull({ state: 'closed', merged_at: '2027-01-01' })),
      'merged-pull',
    ],
    [
      'its own pull request was closed',
      (fake) => {
        fake.push('TST-12', MARKED)
        fake.pulls.push(pull({ state: 'closed' }))
      },
      'pull-not-draft',
    ],
  ])('claimTicket writes nothing when %s, also when run again', async (_name, arrange, reason) => {
    const fake = github()
    arrange(fake)

    await expect(claim(fake)).resolves.toEqual({ kind: 'owner', reason })
    await expect(claim(fake)).resolves.toEqual({ kind: 'owner', reason })

    expect(fake.writes()).toEqual([])
  })

  it.each([
    ['another repository', { full_name: 'stranger/steward' }],
    ['a deleted repository', null],
  ])('claimTicket ignores an open pull request of a stranger from %s', async (_name, repo) => {
    const fake = github()
    const head = { ref: 'TST-12', sha: OWNER_SHA, repo }
    fake.pulls.push(pull({ head, user: repo ? { login: 'stranger' } : null }))

    await expect(claim(fake)).resolves.toEqual(READY)
  })
})

describe('claimTicket after a crash, one test per row of the claim plan table', () => {
  it('claimTicket claims when the job was taken and nothing was sent', async () => {
    const fake = github()
    fake.on('GET /', lostBefore)

    await expect(claim(fake)).resolves.toMatchObject(failed('infra'))
    expect(fake.writes()).toEqual([])
    await expect(claim(fake)).resolves.toEqual(READY)
  })

  it('claimTicket makes a new commit when a commit was made but no branch', async () => {
    const fake = github()
    fake.on('POST /git/refs', lostBefore)

    await expect(claim(fake)).resolves.toMatchObject(failed('infra'))
    await expect(claim(fake)).resolves.toEqual(READY)

    expect(fake.branches.get('TST-12')).toBe('2'.padStart(40, '0'))
    expect(fake.pulls).toHaveLength(1)
  })

  it.each<[string, Hook]>([
    ['the answer for the branch was lost', lostAfter],
    ['the branch was made but the answer has an unexpected shape', (apply) => (apply(), json(null))],
  ])('claimTicket opens the pull request on its own branch when %s', async (_name, hook) => {
    const fake = github()
    fake.on('POST /git/refs', hook)

    await expect(claim(fake)).resolves.toMatchObject(failed('infra'))
    const earlier = fake.writes().length
    await expect(claim(fake)).resolves.toEqual(READY)

    expect(fake.writes().slice(earlier)).toEqual(['POST /pulls'])
  })

  it.each<[string, Hook[]]>([
    ['the answer for the pull request was lost', [lostAfter]],
    ['the answer for the pull request cannot be read', [(apply) => (apply(), new Response('<html>', { status: 201 }))]],
    ['the agent ran and the job was not moved', []],
    ['the run succeeded and the job was not moved', []],
  ])('claimTicket resumes and writes nothing when %s', async (_name, hooks) => {
    const fake = github()
    fake.on('POST /pulls', ...hooks)
    await claim(fake)
    const earlier = fake.writes().length

    await expect(claim(fake)).resolves.toEqual(READY)

    expect(fake.writes().slice(earlier)).toEqual([])
    expect(said.at(-1)).toBe('claim: TST-12: already claimed')
  })
})

describe('claimTicket on a 422', () => {
  it('claimTicket leaves the ticket to an owner who made the branch between the read and the create', async () => {
    const fake = github()
    fake.on('POST /git/refs', (apply) => {
      fake.push('TST-12', 'my work')
      return apply()
    })

    await expect(claim(fake)).resolves.toEqual({ kind: 'owner', reason: 'unmarked-branch' })

    expect(fake.writes()).toEqual(['POST /git/commits', 'POST /git/refs'])
    expect(fake.branches.get('TST-12')).toBe(OWNER_SHA)
  })

  it.each<[string, Write]>([
    ['branch', 'POST /git/refs'],
    ['pull request', 'POST /pulls'],
  ])('claimTicket reads again when the retry of a made %s is refused', async (_name, route) => {
    const fake = github()
    fake.on(route, serverErrorAfter)

    await expect(claim(fake)).resolves.toEqual(READY)

    expect(fake.branches.size).toBe(2)
    expect(fake.pulls).toHaveLength(1)
  })

  it('claimTicket leaves the ticket to an owner whose pull request from its branch got there first', async () => {
    const fake = github()
    fake.on('POST /pulls', (apply) => {
      fake.pulls.push(pull({ draft: false }))
      return apply()
    })

    await expect(claim(fake)).resolves.toEqual({ kind: 'owner', reason: 'pull-not-draft' })
  })

  it.each(ALL_WRITES)('claimTicket tries %s once more after a 422, then succeeds', async (route) => {
    const fake = github()
    fake.on(route, status(422))

    await expect(claim(fake)).resolves.toEqual(READY)
  })

  it.each<[Write, string, Write[]]>([
    ['POST /git/commits', 'commit', ['POST /git/commits', 'POST /git/commits']],
    ['POST /git/refs', 'branch', ['POST /git/commits', 'POST /git/refs', 'POST /git/commits', 'POST /git/refs']],
    // Also what a repository without draft pull requests answers.
    ['POST /pulls', 'pull request', [...ALL_WRITES, 'POST /pulls']],
  ])('claimTicket gives up for good when %s is refused twice', async (route, name, writes) => {
    const fake = github()
    fake.on(route, status(422), status(422))

    const error = `GitHub refused the ${name} twice (status 422)`
    await expect(claim(fake)).resolves.toEqual({ ...failed('setup'), error })

    expect(fake.writes()).toEqual(writes)
  })
})

describe('claimTicket failures', () => {
  const limited = status(403, { 'x-ratelimit-remaining': '0' })

  it.each<[Route, string, Hook[], 'infra' | 'setup']>([
    ['GET /', '401', [status(401)], 'setup'],
    ['GET /', '404', [status(404)], 'setup'],
    ['GET /pulls', '403', [status(403)], 'setup'],
    ['POST /git/commits', '403', [status(403)], 'setup'],
    ['POST /git/refs', '404', [status(404)], 'setup'],
    ['POST /pulls', '409', [status(409)], 'infra'],
    ['GET /branches', 'a rate limit every time', [limited, limited, limited, limited], 'infra'],
    ['POST /git/refs', '500 every time', Array<Hook>(4).fill(status(500)), 'infra'],
    ['POST /pulls', 'a lost connection', [lostBefore], 'infra'],
  ])('claimTicket fails when %s answers %s', async (route, _name, hooks, kind) => {
    const fake = github()
    fake.on(route, ...hooks)

    await expect(claim(fake)).resolves.toMatchObject(failed(kind))

    expect(fake.calls.filter((call) => call.route === route)).toHaveLength(hooks.length)
    expect(fake.calls.at(-1)?.route).toBe(route)
  })

  it('claimTicket waits out a passing error on a write', async () => {
    const fake = github()
    fake.on('POST /git/commits', status(429))

    await expect(claim(fake)).resolves.toEqual(READY)
  })

  it.each<[Route, unknown]>([
    ['GET /', { private: true }],
    ['GET /branches', [{ name: 'main', commit: { sha: '../pulls' } }]],
    ['GET /branches', []],
    ['GET /pulls', [pull({ draft: undefined })]],
    ['GET /pulls', [pull({ user: {} })]],
    ['GET /pulls', [pull({ head: { ref: 'x', sha: 'short', repo: null } })]],
    ['GET /pulls', [pull({ head: { ref: 'x', sha: MAIN, repo: {} } })]],
    ['GET /pulls', [pull({ head: { ref: 'x', sha: MAIN } })]],
    ['GET /git/commits', { message: 'init' }],
    ['POST /git/commits', {}],
  ])('claimTicket goes no further on an answer to %s it cannot read: %j', async (route, answer) => {
    const fake = github()
    fake.on(route, () => json(answer, route.startsWith('POST') ? 201 : 200))

    await expect(claim(fake)).resolves.toMatchObject(failed('infra'))

    expect(fake.writes().filter((write) => write !== route)).toEqual([])
  })

  it('claimTicket does not take a tip it cannot read for a free or a claimed ticket', async () => {
    const fake = github()
    fake.push('TST-12', MARKED)
    fake.on('GET /git/commits', status(500), status(500), status(500), status(500))

    await expect(claim(fake)).resolves.toMatchObject(failed('infra'))
    expect(fake.writes()).toEqual([])
  })

  it.each<[string, Partial<ClaimDeps>]>([
    ['the repository name is invalid', { repo: '../bad' }],
    ['the commit author has no name', { author: { name: ' ', email: AUTHOR.email } }],
    ['the commit author has no email', { author: { name: AUTHOR.name, email: '' } }],
  ])('claimTicket sends nothing when %s', async (_name, over) => {
    const fake = github()

    await expect(claim(fake, over)).resolves.toMatchObject(failed('setup'))

    expect(fake.calls).toEqual([])
  })
})
