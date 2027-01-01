import { DrizzleQueryError } from 'drizzle-orm/errors'
import { describe, expect, it, vi } from 'vitest'
import type { Job, WorkItem } from '../jobs'
import { MAX_ATTEMPTS, PollError, runPoll, type PollDeps } from './run-intake'
import type { Evidence, IntakeConfig } from './types'

const CONFIG: IntakeConfig = { teamKey: 'TST', maxNewPerPoll: 3, maxOpenJobs: 3, dryRun: false }
const FREE: Evidence = { kind: 'known', branches: [], pullRequests: [] }

const item = (ticketKey: string): WorkItem => ({
  source: 'linear',
  trackerId: `id-${ticketKey}`,
  ticketKey,
  title: `secret title of ${ticketKey}`,
  body: `secret body of ${ticketKey}`,
  url: 'https://example.com/x',
})

/** Poll deps over fake reads: every ticket is free and new, unless `over` says otherwise. */
function fakeDeps(ticketKeys: string[], over: Partial<PollDeps> = {}) {
  const lines: string[] = []
  const created: { ticketKey: string; maxAttempts: number }[] = []
  const checked: string[][] = []
  const deps: PollDeps = {
    fetchIssues: () => Promise.resolve({ ok: true, items: ticketKeys.map(item), malformed: 0 }),
    checkTickets: (keys) => {
      checked.push([...keys])
      return Promise.resolve(new Map(keys.map((key) => [key, FREE])))
    },
    findKnownTrackerIds: () => Promise.resolve(new Set<string>()),
    countOpenJobs: () => Promise.resolve(0),
    createJob: (workItem, maxAttempts) => {
      created.push({ ticketKey: workItem.ticketKey, maxAttempts })
      return Promise.resolve({ id: `job-${workItem.ticketKey}` } as Job)
    },
    log: (line) => lines.push(line),
    ...over,
  }
  return { deps, lines, created, checked }
}

const live = () => new AbortController().signal

describe('runPoll', () => {
  it('runPoll creates a job for each new ticket nobody is on, and logs each and a summary', async () => {
    const { deps, lines, created } = fakeDeps(['TST-1', 'TST-2'])

    const summary = await runPoll(deps, CONFIG, live())

    expect(created).toEqual([
      { ticketKey: 'TST-1', maxAttempts: MAX_ATTEMPTS },
      { ticketKey: 'TST-2', maxAttempts: MAX_ATTEMPTS },
    ])
    expect(summary).toEqual({ created: 2, skipped: 0, deferred: 0, known: 0, malformed: 0, otherTeam: 0 })
    expect(lines).toEqual([
      'intake: TST-1: created job job-TST-1',
      'intake: TST-2: created job job-TST-2',
      'intake: poll done: created=2 skipped=0 deferred=0 known=0 other-team=0 malformed=0',
    ])
  })

  it('runPoll calls no createJob in dry run, and logs what it would create', async () => {
    const { deps, lines, created } = fakeDeps(['TST-1'])

    const summary = await runPoll(deps, { ...CONFIG, dryRun: true }, live())

    expect(created).toEqual([])
    expect(summary).toMatchObject({ created: 1 })
    expect(lines).toEqual([
      'intake: TST-1: would create',
      'intake: poll done (dry run): would-create=1 skipped=0 deferred=0 known=0 other-team=0 malformed=0',
    ])
  })

  it('runPoll ignores the tickets of other teams before any check, and counts them', async () => {
    const asked: string[][] = []
    const { deps, lines, checked } = fakeDeps(['TST-1', 'OPS-2', 'TSTX-3'], {
      findKnownTrackerIds: (ids) => {
        asked.push([...ids])
        return Promise.resolve(new Set<string>())
      },
    })

    const summary = await runPoll(deps, CONFIG, live())

    expect(asked).toEqual([['id-TST-1']])
    expect(checked).toEqual([['TST-1']])
    expect(summary).toMatchObject({ created: 1, otherTeam: 2 })
    expect(lines.join('\n')).not.toMatch(/OPS-2|TSTX-3/)
  })

  it('runPoll does not check a ticket that already has a job on GitHub', async () => {
    const { deps, lines, checked, created } = fakeDeps(['TST-1', 'TST-2'], {
      findKnownTrackerIds: () => Promise.resolve(new Set(['id-TST-1'])),
    })

    const summary = await runPoll(deps, CONFIG, live())

    expect(checked).toEqual([['TST-2']])
    expect(created.map((job) => job.ticketKey)).toEqual(['TST-2'])
    expect(summary).toMatchObject({ created: 1, known: 1 })
    expect(lines).toContain('intake: TST-1: known')
  })

  it('runPoll skips a taken ticket and defers one GitHub said nothing about', async () => {
    const { deps, lines, created } = fakeDeps(['TST-1', 'TST-2'], {
      checkTickets: () =>
        Promise.resolve(new Map([['TST-1', { kind: 'known', branches: ['TST-1'], pullRequests: [] }]])),
    })

    const summary = await runPoll(deps, CONFIG, live())

    expect(created).toEqual([])
    expect(summary).toMatchObject({ skipped: 1, deferred: 1 })
    expect(lines).toContain('intake: TST-1: skip (taken)')
    expect(lines).toContain('intake: TST-2: defer (github-unknown)')
  })

  it('runPoll counts the open jobs against the open limit and the creates against the cap', async () => {
    const open = fakeDeps(['TST-1', 'TST-2'], { countOpenJobs: () => Promise.resolve(2) })
    await runPoll(open.deps, CONFIG, live())
    const capped = fakeDeps(['TST-1', 'TST-2'])
    await runPoll(capped.deps, { ...CONFIG, maxNewPerPoll: 1 }, live())

    expect(open.lines).toContain('intake: TST-2: defer (open-limit)')
    expect(open.created).toHaveLength(1)
    expect(capped.lines).toContain('intake: TST-2: defer (cap)')
    expect(capped.created).toHaveLength(1)
  })

  it('runPoll counts a ticket that got its job during the poll as known', async () => {
    const { deps, lines } = fakeDeps(['TST-1'], { createJob: () => Promise.resolve(null) })

    const summary = await runPoll(deps, CONFIG, live())

    expect(summary).toMatchObject({ created: 0, known: 1 })
    expect(lines).toContain('intake: TST-1: known')
  })

  it('runPoll goes on to the next ticket when one cannot be stored, without logging ticket text', async () => {
    const { deps, lines, created } = fakeDeps(['TST-1', 'TST-2'])
    const store = deps.createJob
    deps.createJob = (workItem, maxAttempts) => {
      if (workItem.ticketKey !== 'TST-1') return store(workItem, maxAttempts)
      // Drizzle puts every query parameter, ticket title and body among them, in the message.
      const cause = Object.assign(new Error('invalid byte sequence'), { code: '22021' })
      return Promise.reject(new DrizzleQueryError('insert into "work_items"', [workItem.title, workItem.body], cause))
    }

    const summary = await runPoll(deps, { ...CONFIG, maxNewPerPoll: 1, maxOpenJobs: 1 }, live())

    expect(created.map((job) => job.ticketKey)).toEqual(['TST-2'])
    expect(summary).toMatchObject({ created: 1, deferred: 1 })
    expect(lines).toContain('intake: TST-1: defer (create failed: error 22021)')
    expect(lines.join('\n')).not.toContain('secret')
  })

  it('runPoll logs a failed Linear read, checks nothing and returns null', async () => {
    const { deps, lines, checked } = fakeDeps([], {
      fetchIssues: () => Promise.resolve({ ok: false, error: 'Linear request failed with status 401' }),
    })

    await expect(runPoll(deps, CONFIG, live())).resolves.toBeNull()

    expect(checked).toEqual([])
    expect(lines).toEqual(['intake: poll failed, trying again next poll: Linear request failed with status 401'])
  })

  it('runPoll never rejects, and logs only the code of an error that is not its own', async () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
    const errors = [
      [new DrizzleQueryError('select', ['secret'], cause), 'error ECONNREFUSED'],
      [Object.assign(new Error('secret'), { code: '57P01' }), 'error 57P01'],
      [new Error('secret'), 'unexpected error'],
      ['secret', 'unexpected error'],
      [new PollError('gh auth token failed (exit 1)'), 'gh auth token failed (exit 1)'],
    ] as const
    for (const [error, shown] of errors) {
      const { deps, lines } = fakeDeps(['TST-1'], { countOpenJobs: () => Promise.reject(error) })

      await expect(runPoll(deps, CONFIG, live())).resolves.toBeNull()

      expect(lines).toEqual([`intake: poll failed, trying again next poll: ${shown}`])
    }
  })

  it('runPoll calls no further createJob once stopped', async () => {
    const stop = new AbortController()
    const { deps, created, lines } = fakeDeps(['TST-1', 'TST-2'])
    const store = deps.createJob
    deps.createJob = (workItem, maxAttempts) => {
      stop.abort()
      return store(workItem, maxAttempts)
    }

    await expect(runPoll(deps, CONFIG, stop.signal)).resolves.toBeNull()

    expect(created.map((job) => job.ticketKey)).toEqual(['TST-1'])
    expect(lines).toEqual(['intake: TST-1: created job job-TST-1'])
  })

  it('runPoll resolves null once stopped, reading no more and logging no summary', async () => {
    const fetchIssues = vi.fn()
    await expect(runPoll(fakeDeps([], { fetchIssues }).deps, CONFIG, AbortSignal.abort())).resolves.toBeNull()
    expect(fetchIssues).not.toHaveBeenCalled()

    const reading = new AbortController()
    const items = [item('TST-1')]
    const late = () => (reading.abort(), Promise.resolve({ ok: true as const, items, malformed: 0 }))
    const read = fakeDeps([], { fetchIssues: late })
    await expect(runPoll(read.deps, CONFIG, reading.signal)).resolves.toBeNull()
    expect(read.checked).toEqual([])

    const atLast = new AbortController()
    const createJob = () => (atLast.abort(), Promise.resolve(null))
    const { deps, lines } = fakeDeps(['TST-1'], { createJob })
    await expect(runPoll(deps, CONFIG, atLast.signal)).resolves.toBeNull()
    expect(lines).toEqual(['intake: TST-1: known'])
  })

  it('runPoll reports nothing when a stop cut off the Linear read', async () => {
    const stop = new AbortController()
    const { deps, lines } = fakeDeps([], {
      fetchIssues: () => {
        stop.abort()
        return Promise.resolve({ ok: false, error: 'Linear request timed out' })
      },
    })

    await expect(runPoll(deps, CONFIG, stop.signal)).resolves.toBeNull()

    expect(lines).toEqual([])
  })
})
