import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { checkTickets, fetchIssues, runPoll, type PollDeps } from '../../src/modules/intake'
import type { IntakeConfig } from '../../src/modules/intake'
import { countOpenJobs, createJob, findKnownTrackerIds } from '../../src/modules/jobs'
import { jobEvents, jobs, workItems } from '../../src/modules/jobs/schema'
import type { Db } from '../../src/platform/db'
import { openCleanTestDb } from './test-db'

const NOW = new Date('2026-11-21T09:00:00Z')
const CONFIG: IntakeConfig = { teamKey: 'TST', maxNewPerPoll: 3, maxOpenJobs: 2, dryRun: false }
let db: Db
let close: () => Promise<void>

beforeAll(async () => {
  ;({ db, close } = await openCleanTestDb())
})
afterAll(async () => {
  await close()
})
beforeEach(async () => {
  await db.delete(jobEvents)
  await db.delete(jobs)
  await db.delete(workItems)
})

/** A fake Linear with these tickets, and a fake GitHub with a branch for TST-2. */
function services(identifiers: string[]) {
  const nodes = identifiers.map((identifier) => ({
    id: `id-${identifier}`,
    identifier,
    title: `title of ${identifier}`,
    description: null,
    url: 'https://example.com/x',
  }))
  const asked: string[] = []
  const fetchFake = ((input: string) => {
    asked.push(input)
    const body = input.startsWith('https://api.linear.app/')
      ? { data: { issues: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } }
      : input.includes('/branches?')
        ? [{ name: 'TST-2' }]
        : []
    return Promise.resolve(new Response(JSON.stringify(body)))
  }) as typeof fetch
  const client = { fetch: fetchFake, delay: () => Promise.resolve(), log: () => {} }
  const lines: string[] = []
  const deps: PollDeps = {
    fetchIssues: () => fetchIssues({ ...client, apiKey: 'fake-key' }),
    checkTickets: (keys) => checkTickets({ ...client, repo: 'example/repo', token: 'fake-token' }, keys),
    findKnownTrackerIds: (ids) => findKnownTrackerIds(db, 'linear', ids),
    countOpenJobs: () => countOpenJobs(db),
    createJob: (item, maxAttempts) => createJob(db, item, maxAttempts, NOW),
    log: (line) => lines.push(line),
  }
  return { deps, lines, asked }
}

const rows = async () => [
  (await db.select().from(workItems)).length,
  (await db.select().from(jobs)).length,
  (await db.select().from(jobEvents)).length,
]
const live = () => new AbortController().signal
const TICKETS = ['TST-1', 'TST-2', 'OPS-3', 'TST-4', 'TST-5']

describe('one poll against a real database', () => {
  it('a dry run writes no row in any table', async () => {
    const { deps, lines } = services(TICKETS)

    const summary = await runPoll(deps, { ...CONFIG, dryRun: true }, live())

    expect(summary).toEqual({ created: 2, skipped: 1, deferred: 1, known: 0, malformed: 0, otherTeam: 1 })
    expect(lines).toContain('intake: TST-4: would create')
    expect(await rows()).toEqual([0, 0, 0])
  })

  it('a poll creates jobs for the free tickets of the team up to the open limit, and never twice', async () => {
    await runPoll(services(TICKETS).deps, CONFIG, live())
    const again = services(TICKETS)

    const summary = await runPoll(again.deps, CONFIG, live())

    expect(summary).toEqual({ created: 0, skipped: 1, deferred: 1, known: 2, malformed: 0, otherTeam: 1 })
    expect(await rows()).toEqual([2, 2, 2])
    const created = await db.select({ key: workItems.ticketKey }).from(workItems).orderBy(workItems.ticketKey)
    expect(created.map((row) => row.key)).toEqual(['TST-1', 'TST-4'])
    expect((await db.select().from(jobs)).map((job) => [job.state, job.maxAttempts])).toEqual([
      ['queued', 3],
      ['queued', 3],
    ])
  })

  it('a poll asks GitHub nothing when every ticket of the team already has a job', async () => {
    await runPoll(services(['TST-1']).deps, CONFIG, live())
    const again = services(['TST-1', 'OPS-3'])

    await runPoll(again.deps, CONFIG, live())

    expect(again.asked.filter((url) => url.includes('github.com'))).toEqual([])
    expect(again.lines).toContain('intake: TST-1: known')
  })
})
