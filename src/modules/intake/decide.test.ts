import { describe, expect, it } from 'vitest'
import { decide } from './decide'
import type { Candidate, Evidence, IntakeLimits, PullRequest } from './types'

function candidate(n: number, evidence: Evidence): Candidate {
  return {
    item: {
      source: 'linear',
      trackerId: `id-${n}`,
      ticketKey: `TST-${n}`,
      title: 'Title',
      body: '',
      url: `https://example.com/TST-${n}`,
    },
    evidence,
  }
}

function seen(branches: string[] = [], pullRequests: PullRequest[] = []): Evidence {
  return { kind: 'known', branches, pullRequests }
}

function limits(overrides: Partial<IntakeLimits> = {}): IntakeLimits {
  return { maxNewPerPoll: 3, openJobs: 0, maxOpenJobs: 100, ...overrides }
}

const NONE = new Set<string>()

describe('decide', () => {
  it('decide creates a ticket GitHub answered for with nothing found', () => {
    const [d] = decide([candidate(1, seen())], NONE, limits())
    expect(d).toMatchObject({ action: 'create', item: { ticketKey: 'TST-1' } })
  })

  it('decide defers a ticket when GitHub could not answer, even with room under the cap', () => {
    const [d] = decide([candidate(1, { kind: 'unknown' })], NONE, limits())
    expect(d).toMatchObject({ action: 'defer', reason: 'github-unknown' })
  })

  it('decide skips a ticket with a matching branch', () => {
    const [d] = decide([candidate(1, seen(['main', 'TST-1']))], NONE, limits())
    expect(d).toMatchObject({ action: 'skip', reason: 'taken' })
  })

  it.each(['open', 'merged'] as const)('decide skips a ticket with a %s matching PR', (state) => {
    const [d] = decide([candidate(1, seen([], [{ title: 'TST-1: add x', headBranch: 'work', state }]))], NONE, limits())
    expect(d).toMatchObject({ action: 'skip', reason: 'taken' })
  })

  it('decide creates when the only matching PR is closed and unmerged', () => {
    const [d] = decide(
      [candidate(1, seen([], [{ title: 'TST-1: add x', headBranch: 'work', state: 'closed' }]))],
      NONE,
      limits(),
    )
    expect(d?.action).toBe('create')
  })

  it('decide skips a merged PR whose title lacks the key when its head branch is the key', () => {
    const e = seen([], [{ title: 'add pagination', headBranch: 'TST-1', state: 'merged' }])
    expect(decide([candidate(1, e)], NONE, limits())[0]).toMatchObject({ action: 'skip', reason: 'taken' })
  })

  it('decide skips an open PR whose head branch names the key', () => {
    const e = seen([], [{ title: 'wip', headBranch: 'feat/tst-1-x', state: 'open' }])
    expect(decide([candidate(1, e)], NONE, limits())[0]?.action).toBe('skip')
  })

  it('decide creates when a closed unmerged PR has the key as head branch and no branch is left', () => {
    const e = seen([], [{ title: 'wip', headBranch: 'TST-1', state: 'closed' }])
    expect(decide([candidate(1, e)], NONE, limits())[0]?.action).toBe('create')
  })

  it('decide ignores a PR head branch that names a longer key', () => {
    const e = seen([], [{ title: 'wip', headBranch: 'TST-12', state: 'merged' }])
    expect(decide([candidate(1, e)], NONE, limits())[0]?.action).toBe('create')
  })

  it('decide skips when a closed PR left its branch behind', () => {
    const e = seen(['feat/TST-1'], [{ title: 'TST-1', headBranch: 'work', state: 'closed' }])
    expect(decide([candidate(1, e)], NONE, limits())[0]?.action).toBe('skip')
  })

  it('decide ignores branches and PRs that name a longer key', () => {
    const e = seen(['TST-12', 'XTST-1'], [{ title: 'TST-100 work', headBranch: 'work', state: 'open' }])
    expect(decide([candidate(1, e)], NONE, limits())[0]?.action).toBe('create')
  })

  it('decide reports known for a tracker id that has a job, without looking at evidence', () => {
    const out = decide(
      [candidate(1, { kind: 'unknown' }), candidate(2, seen(['TST-2']))],
      new Set(['id-1', 'id-2']),
      limits(),
    )
    expect(out.map((d) => d.action)).toEqual(['known', 'known'])
  })

  it('decide matches known by tracker id, not by ticket key', () => {
    const out = decide([candidate(1, seen())], new Set(['TST-1']), limits())
    expect(out[0]?.action).toBe('create')
  })

  it('decide defers creates beyond the cap and keeps input order', () => {
    const out = decide(
      [1, 2, 3, 4, 5].map((n) => candidate(n, seen())),
      NONE,
      limits(),
    )
    expect(out.map((d) => d.action)).toEqual(['create', 'create', 'create', 'defer', 'defer'])
    expect(out[3]).toMatchObject({ reason: 'cap' })
    expect(out.map((d) => d.item.ticketKey)).toEqual(['TST-1', 'TST-2', 'TST-3', 'TST-4', 'TST-5'])
  })

  it('decide does not count skipped, known or deferred tickets against the cap', () => {
    const out = decide(
      [candidate(1, seen(['TST-1'])), candidate(2, { kind: 'unknown' }), candidate(3, seen()), candidate(4, seen())],
      new Set(['id-3']),
      limits({ maxNewPerPoll: 1 }),
    )
    expect(out.map((d) => d.action)).toEqual(['skip', 'defer', 'known', 'create'])
  })

  it('decide creates nothing when the cap is 0', () => {
    expect(decide([candidate(1, seen())], NONE, limits({ maxNewPerPoll: 0 }))[0]).toMatchObject({
      action: 'defer',
      reason: 'cap',
    })
  })

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('decide treats cap %s as no creates', (cap) => {
    expect(decide([candidate(1, seen())], NONE, limits({ maxNewPerPoll: cap }))[0]).toMatchObject({
      action: 'defer',
      reason: 'cap',
    })
  })

  it('decide defers creates when open jobs plus creates in this poll reach the open limit', () => {
    const out = decide(
      [1, 2, 3].map((n) => candidate(n, seen())),
      NONE,
      limits({ openJobs: 2, maxOpenJobs: 3, maxNewPerPoll: 3 }),
    )
    expect(out.map((d) => d.action)).toEqual(['create', 'defer', 'defer'])
    expect(out[1]).toMatchObject({ reason: 'open-limit' })
    expect(out[2]).toMatchObject({ reason: 'open-limit' })
  })

  it('decide creates while open jobs plus creates in this poll stay below the open limit', () => {
    const out = decide(
      [1, 2, 3].map((n) => candidate(n, seen())),
      NONE,
      limits({ openJobs: 1, maxOpenJobs: 3, maxNewPerPoll: 5 }),
    )
    expect(out.map((d) => d.action)).toEqual(['create', 'create', 'defer'])
    expect(out[2]).toMatchObject({ reason: 'open-limit' })
  })

  it('decide allows one create when open jobs are 0 and the open limit is 1', () => {
    const out = decide(
      [1, 2].map((n) => candidate(n, seen())),
      NONE,
      limits({ openJobs: 0, maxOpenJobs: 1, maxNewPerPoll: 5 }),
    )
    expect(out.map((d) => d.action)).toEqual(['create', 'defer'])
    expect(out[1]).toMatchObject({ reason: 'open-limit' })
  })

  it('decide defers every create when open jobs already equal the open limit', () => {
    const out = decide([candidate(1, seen()), candidate(2, seen())], NONE, limits({ openJobs: 3, maxOpenJobs: 3 }))
    expect(out).toEqual([
      expect.objectContaining({ action: 'defer', reason: 'open-limit' }),
      expect.objectContaining({ action: 'defer', reason: 'open-limit' }),
    ])
  })

  it('decide defers every create when open jobs are above the open limit', () => {
    const out = decide([candidate(1, seen())], NONE, limits({ openJobs: 4, maxOpenJobs: 3 }))
    expect(out[0]).toMatchObject({ action: 'defer', reason: 'open-limit' })
  })

  it('decide counts only creates from this poll toward the open limit', () => {
    const out = decide(
      [
        candidate(1, seen(['TST-1'])),
        candidate(2, { kind: 'unknown' }),
        candidate(3, seen()),
        candidate(4, seen()),
        candidate(5, seen()),
        candidate(6, seen()),
      ],
      new Set(['id-3']),
      limits({ openJobs: 0, maxOpenJobs: 2, maxNewPerPoll: 5 }),
    )
    expect(out.map((d) => d.action)).toEqual(['skip', 'defer', 'known', 'create', 'create', 'defer'])
    expect(out[5]).toMatchObject({ reason: 'open-limit' })
  })

  it('decide checks the open limit before the cap', () => {
    const out = decide([candidate(1, seen())], NONE, limits({ openJobs: 3, maxOpenJobs: 3, maxNewPerPoll: 0 }))
    expect(out[0]).toMatchObject({ action: 'defer', reason: 'open-limit' })
  })

  it('decide checks known, github-unknown and taken before the open limit', () => {
    const out = decide(
      [candidate(1, { kind: 'unknown' }), candidate(2, seen(['TST-2'])), candidate(3, seen()), candidate(4, seen())],
      new Set(['id-4']),
      limits({ openJobs: 3, maxOpenJobs: 3, maxNewPerPoll: 5 }),
    )
    expect(out).toEqual([
      expect.objectContaining({ action: 'defer', reason: 'github-unknown' }),
      expect.objectContaining({ action: 'skip', reason: 'taken' }),
      expect.objectContaining({ action: 'defer', reason: 'open-limit' }),
      expect.objectContaining({ action: 'known' }),
    ])
  })

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'decide treats maxOpenJobs %s as no creates',
    (maxOpenJobs) => {
      expect(decide([candidate(1, seen())], NONE, limits({ maxOpenJobs }))[0]).toMatchObject({
        action: 'defer',
        reason: 'open-limit',
      })
    },
  )

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('decide treats openJobs %s as no creates', (openJobs) => {
    expect(decide([candidate(1, seen())], NONE, limits({ openJobs, maxOpenJobs: 10 }))[0]).toMatchObject({
      action: 'defer',
      reason: 'open-limit',
    })
  })

  it('decide returns nothing for no candidates', () => {
    expect(decide([], NONE, limits())).toEqual([])
  })
})
