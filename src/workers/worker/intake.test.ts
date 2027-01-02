import { describe, expect, it, vi } from 'vitest'
import type { Job } from '../../modules/jobs'
import type { IntakeSettings } from '../../modules/intake'
import type { AgentRunner } from '../../modules/runner'
import type { Delay } from '../../platform/delay'
import { loadIntake, runIntake, runWorkerAndIntake, type IntakeDeps } from './intake'
import type { WorkerDeps } from './run'

const SETTINGS: IntakeSettings = {
  linearApiKey: 'fake-linear-key',
  ghAccount: 'fake-account',
  githubRepo: 'example/repo',
  teamKey: 'TST',
  pollSeconds: 60,
  maxNewPerPoll: 3,
  maxOpenJobs: 3,
  dryRun: false,
}
const ENV = {
  INTAKE_ENABLED: 'true',
  LINEAR_API_KEY: 'fake-linear-key',
  GH_ACCOUNT: 'fake-account',
  GITHUB_REPO: 'example/repo',
  INTAKE_TEAM_KEY: 'TST',
}
const ISSUE = { id: 'id-1', identifier: 'TST-1', title: 't', description: null, url: 'https://example.com/x' }
const PAGE = { data: { issues: { nodes: [ISSUE], pageInfo: { hasNextPage: false, endCursor: null } } } }

const json = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body)))
const isLinear = (input: unknown) => String(input).startsWith('https://api.linear.app/')
/** Linear has one ticket, GitHub has no branch and no pull request. */
const healthy = ((input: unknown) => json(isLinear(input) ? PAGE : [])) as typeof fetch

/** Intake deps over fakes. The wait between polls stops the worker after `polls` of them. */
function fakeIntake(over: Partial<IntakeDeps> = {}, polls = 1) {
  const stop = new AbortController()
  const lines: string[] = []
  const waits: number[] = []
  const deps: IntakeDeps = {
    jobs: {
      findKnownTrackerIds: vi.fn(() => Promise.resolve(new Set<string>())),
      countOpenJobs: vi.fn(() => Promise.resolve(0)),
      createJob: vi.fn(() => Promise.resolve({ id: 'job-1' } as Job)),
    },
    readToken: vi.fn(() => Promise.resolve({ ok: true as const, token: 'fake-token' })),
    fetch: vi.fn(healthy),
    delay: (ms) => {
      waits.push(ms)
      if (waits.length >= polls) stop.abort()
      return Promise.resolve()
    },
    log: (line) => lines.push(line),
    holdsLock: () => true,
    ...over,
  }
  return { deps, stop, lines, waits }
}

describe('loadIntake', () => {
  it('loadIntake asks for no token while intake is off', async () => {
    const readToken = vi.fn()

    await expect(loadIntake({ GH_ACCOUNT: 'fake-account' }, readToken)).resolves.toEqual({ ok: true, settings: null })
    expect(readToken).not.toHaveBeenCalled()
  })

  it('loadIntake gives the settings once gh has a token for the account', async () => {
    const readToken = vi.fn(() => Promise.resolve({ ok: true as const, token: 'fake-token' }))

    await expect(loadIntake(ENV, readToken)).resolves.toMatchObject({ ok: true, settings: { teamKey: 'TST' } })
    expect(readToken).toHaveBeenCalledWith('fake-account')
  })

  it('loadIntake names GH_ACCOUNT, not its value, when gh has no token for it', async () => {
    const readToken = () => Promise.resolve({ ok: false as const, error: 'gh auth token failed (exit 1)' })

    await expect(loadIntake(ENV, readToken)).resolves.toEqual({
      ok: false,
      error: 'GH_ACCOUNT: gh auth token failed (exit 1). Check that the account is logged in: gh auth status',
    })
  })

  it('loadIntake passes on a bad setting without calling gh', async () => {
    const readToken = vi.fn()

    await expect(loadIntake({ INTAKE_ENABLED: 'true' }, readToken)).resolves.toMatchObject({ ok: false })
    expect(readToken).not.toHaveBeenCalled()
  })
})

describe('runIntake', () => {
  it('runIntake does nothing at all when intake is off', async () => {
    const { deps, lines, waits } = fakeIntake()

    await runIntake(deps, null, new AbortController().signal)

    expect(deps.fetch).not.toHaveBeenCalled()
    expect(deps.readToken).not.toHaveBeenCalled()
    for (const call of Object.values(deps.jobs)) expect(call).not.toHaveBeenCalled()
    expect([lines, waits]).toEqual([[], []])
  })

  it('runIntake polls at once and then every pollSeconds', async () => {
    const { deps, stop, lines, waits } = fakeIntake({}, 2)

    await runIntake(deps, SETTINGS, stop.signal)

    expect(waits).toEqual([60_000, 60_000])
    expect(deps.jobs.createJob).toHaveBeenCalledTimes(2)
    expect(lines[0]).toBe('intake on (creating jobs): team TST, repo example/repo, every 60 s')
    expect(lines).toContain('intake: TST-1: created job job-1')
  })

  it('runIntake sends the Linear key only to Linear and the token only to GitHub, and logs neither', async () => {
    const { deps, stop, lines } = fakeIntake()

    await runIntake(deps, { ...SETTINGS, dryRun: true }, stop.signal)

    const sent = vi
      .mocked(deps.fetch)
      .mock.calls.map(([input, init]) => [new URL(String(input)).host, new Headers(init?.headers).get('authorization')])
    expect(sent).toEqual([
      ['api.linear.app', 'fake-linear-key'],
      ['api.github.com', 'Bearer fake-token'],
      ['api.github.com', 'Bearer fake-token'],
    ])
    expect(lines.join('\n')).not.toMatch(/fake-linear-key|fake-token/)
    expect(lines).toContain('intake: TST-1: would create')
    expect(deps.jobs.createJob).not.toHaveBeenCalled()
  })

  it('runIntake reads no token and calls no GitHub when every ticket has a job', async () => {
    const { deps, stop } = fakeIntake()
    deps.jobs.findKnownTrackerIds = () => Promise.resolve(new Set(['id-1']))

    await runIntake(deps, SETTINGS, stop.signal)

    expect(deps.readToken).not.toHaveBeenCalled()
    expect(deps.fetch).toHaveBeenCalledTimes(1)
  })

  it('runIntake logs a failed poll and polls again', async () => {
    let tokens = 0
    const { deps, stop, lines } = fakeIntake(
      {
        readToken: () =>
          Promise.resolve(
            ++tokens === 1
              ? { ok: false, error: 'gh auth token failed (timed out)' }
              : { ok: true, token: 'fake-token' },
          ),
      },
      2,
    )

    await runIntake(deps, SETTINGS, stop.signal)

    expect(lines).toContain('intake: poll failed, trying again next poll: gh auth token failed (timed out)')
    expect(deps.jobs.createJob).toHaveBeenCalledTimes(1)
  })

  it('runIntake creates no job once the worker lock is lost', async () => {
    const { deps, stop, lines } = fakeIntake({ holdsLock: () => false })

    await runIntake(deps, SETTINGS, stop.signal)

    expect(deps.jobs.createJob).not.toHaveBeenCalled()
    expect(lines).toContain('intake: TST-1: defer (create failed: the worker lock is lost, nothing is created)')
  })

  it('runIntake ends a hanging request at once when stopped, and creates nothing', async () => {
    const hanging = ((_input: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason as Error))
      })) as typeof fetch
    const { deps, stop, lines } = fakeIntake({ fetch: hanging })

    const running = runIntake(deps, SETTINGS, stop.signal)
    stop.abort()

    await running
    expect(deps.jobs.createJob).not.toHaveBeenCalled()
    expect(lines.filter((line) => line.includes('failed'))).toEqual([])
  })

  it('runIntake logs no GitHub timeout for a check that a stop cut off', async () => {
    const { deps, stop, lines } = fakeIntake()
    deps.fetch = ((input: unknown, init?: RequestInit) => {
      if (isLinear(input)) return json(PAGE)
      stop.abort()
      return Promise.reject(init!.signal!.reason as Error)
    }) as typeof fetch

    await runIntake(deps, SETTINGS, stop.signal)

    expect(lines).toEqual(['intake on (creating jobs): team TST, repo example/repo, every 60 s'])
  })

  it('runIntake ends a retry wait when stopped', async () => {
    const limited = (() => Promise.resolve(new Response('', { status: 429 }))) as typeof fetch
    const stop = new AbortController()
    const waits: number[] = []
    // Like the real delay: it ends when its signal aborts, and never before.
    const delay: Delay = (ms, signal) => {
      waits.push(ms)
      void Promise.resolve().then(() => stop.abort())
      return new Promise((resolve) => {
        if (signal?.aborted) return resolve()
        signal?.addEventListener('abort', () => resolve())
      })
    }
    const fetchThenAborts = ((input: unknown, init?: RequestInit) =>
      init?.signal?.aborted ? Promise.reject(init.signal.reason as Error) : limited(input as URL)) as typeof fetch
    const { deps } = fakeIntake({ fetch: fetchThenAborts, delay })

    await runIntake(deps, SETTINGS, stop.signal)

    expect(waits).toEqual([1_000])
  })
})

describe('runWorkerAndIntake', () => {
  it('runWorkerAndIntake keeps polling while a job runs, and ends both on a stop', async () => {
    let finished = false
    const longJob: AgentRunner = (_job, signal) =>
      new Promise((resolve) =>
        signal.addEventListener('abort', () => {
          finished = true
          resolve({ ok: true })
        }),
      )
    const runningDuringPoll: boolean[] = []
    const taken: string[] = []
    const { deps, stop } = fakeIntake()
    deps.delay = () => {
      runningDuringPoll.push(taken.length === 1 && !finished)
      if (runningDuringPoll.length === 3) stop.abort()
      return Promise.resolve()
    }
    const job = { id: 'job-1', state: 'running', attempt: 0, maxAttempts: 3, workItem: { ticketKey: 'TST-9' } } as Job
    const worker: WorkerDeps = {
      take: () => {
        taken.push(job.id)
        return Promise.resolve(job)
      },
      listRunning: () => Promise.resolve([]),
      listLeftRuns: () => Promise.resolve([]),
      release: () => Promise.resolve(),
      isCurrentRun: () => Promise.resolve(true),
      kill: () => Promise.resolve(),
      move: () => Promise.resolve(job),
      claim: null,
      runner: longJob,
      removeLeftovers: () => Promise.resolve(),
      holdJobs: () => {},
      now: () => new Date('2026-11-21T09:00:00Z'),
      delay: () => new Promise(() => {}),
      log: () => {},
    }

    await runWorkerAndIntake(worker, deps, SETTINGS, stop.signal)

    expect(runningDuringPoll).toEqual([true, true, true])
    expect(finished).toBe(true)
  })
})
