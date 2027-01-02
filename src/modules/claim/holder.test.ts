import { describe, expect, it } from 'vitest'
import { claimCommitMessage } from './claim-text'
import { holderOf } from './holder'
import type { Claim, ClaimPull, Holder, RepoView } from './types'

const CLAIM: Claim = { key: 'TST-12', jobId: 'job-1', account: 'Owner-Login' }
const MARKED = claimCommitMessage('TST-12', 'job-1')

const NOBODY: Holder = { kind: 'nobody' }
const RESUME: Holder = { kind: 'job', hasPull: true }
const OPEN_THE_PR: Holder = { kind: 'job', hasPull: false }
const owner = (reason: string) => ({ kind: 'owner', reason })

/** A branch at the commit `tip`. */
const branch = (name: string) => ({ name, sha: 'tip' })

/** An open draft PR by the owner from the key branch, at its tip, unless `over` says otherwise. */
function pull(over: Partial<ClaimPull> = {}): ClaimPull {
  return {
    number: 7,
    title: 'TST-12',
    headBranch: 'TST-12',
    headSha: 'tip',
    state: 'open',
    draft: true,
    fork: false,
    author: 'owner-login',
    ...over,
  }
}

function view(over: Partial<RepoView> = {}): RepoView {
  return { branches: [branch('main')], pulls: [], tipMessage: null, ...over }
}

/** The repository after steward's own claim: the key branch with this job's marker, and `pulls`. */
function claimed(pulls: ClaimPull[] = [], over: Partial<RepoView> = {}): RepoView {
  return view({ branches: [branch('main'), branch('TST-12')], tipMessage: MARKED, pulls, ...over })
}

const holder = (seen: RepoView) => holderOf(CLAIM, seen)

describe('holderOf, one test per row of the claim plan table', () => {
  it.each([
    ['by title, its branch gone', pull({ title: 'TST-12: add x', headBranch: 'work', state: 'merged' })],
    ['by head branch', pull({ title: 'add x', headBranch: 'feat/tst-12-x', state: 'merged' })],
    ['from the key branch itself', pull({ state: 'merged', draft: false })],
  ])('holderOf gives the owner a ticket a merged PR names %s', (_name, merged) => {
    expect(holder(view({ pulls: [merged] }))).toEqual(owner('merged-pull'))
  })

  it.each(['tst-12', 'feat/TST-12-x', 'TST-12-2', 'fix/(tst-12)'])(
    'holderOf gives the owner a ticket another branch names: %s',
    (name) => {
      expect(holder(view({ branches: [branch('main'), branch(name)] }))).toEqual(owner('other-branch'))
    },
  )

  it.each([
    ['by title', pull({ title: 'wip TST-12', headBranch: 'work' })],
    ['by head branch', pull({ title: 'wip', headBranch: 'feat/tst-12' })],
    ['from a fork of the owner', pull({ fork: true })],
    ['that is not a draft', pull({ title: 'TST-12', headBranch: 'work', draft: false })],
  ])('holderOf gives the owner a ticket an open PR from another branch names %s', (_name, open) => {
    expect(holder(view({ pulls: [open] }))).toEqual(owner('other-pull'))
  })

  it.each([
    ['no marker', 'TST-12: my own work'],
    ['the marker of another job', claimCommitMessage('TST-12', 'job-2')],
    ['a commit of the owner on top of the claim', 'fix: my change'],
    ['no tip message', null],
  ])('holderOf gives the owner the key branch when its tip has %s', (_name, tipMessage) => {
    expect(holder(claimed([pull()], { tipMessage }))).toEqual(owner('unmarked-branch'))
  })

  it.each([
    ['closed', [pull({ state: 'closed' })]],
    ['ready for review', [pull({ draft: false })]],
    ['closed, beside a new draft one: the first rule wins', [pull({ state: 'closed' }), pull()]],
  ])('holderOf gives the owner our branch when its PR is %s', (_name, pulls) => {
    expect(holder(claimed(pulls))).toEqual(owner('pull-not-draft'))
  })

  it('holderOf resumes our branch with an open draft PR', () => {
    expect(holder(claimed([pull()]))).toEqual(RESUME)
  })

  it('holderOf asks for the PR to be opened when our branch has none', () => {
    expect(holder(claimed())).toEqual(OPEN_THE_PR)
  })

  it('holderOf says nobody holds a ticket nothing names', () => {
    const branches = [branch('main'), branch('TST-1'), branch('TST-120'), branch('XTST-12')]
    const pulls = [pull({ title: 'TST-1: add x', headBranch: 'TST-1', state: 'merged' })]
    expect(holder(view({ branches, pulls }))).toEqual(NOBODY)
  })
})

describe('holderOf, rules beside the table', () => {
  it.each(['open', 'closed'] as const)('holderOf ignores a %s PR from a fork by another account', (state) => {
    const stranger = pull({ title: 'TST-12', headBranch: 'TST-12', fork: true, author: 'stranger', state })
    expect(holder(view({ pulls: [stranger] }))).toEqual(NOBODY)
    expect(holder(claimed([stranger]))).toEqual(OPEN_THE_PR)
  })

  it('holderOf counts a merged PR from a fork by another account: only a person with write access merges', () => {
    const merged = pull({ headBranch: 'work', fork: true, author: 'stranger', state: 'merged' })
    expect(holder(view({ pulls: [merged] }))).toEqual(owner('merged-pull'))
  })

  it('holderOf takes an open PR of the owner from a fork for the owner, in any letter case of the login', () => {
    const own = pull({ headBranch: 'work', fork: true, author: 'OWNER-LOGIN' })
    expect(holder(view({ pulls: [own] }))).toEqual(owner('other-pull'))
  })

  it('holderOf ignores a closed PR of an earlier branch of the same name', () => {
    const earlier = pull({ state: 'closed', headSha: 'gone' })
    expect(holder(claimed([earlier]))).toEqual(OPEN_THE_PR)
    expect(holder(claimed([earlier, pull()]))).toEqual(RESUME)
  })

  it('holderOf ignores a closed, unmerged PR from another branch', () => {
    const dropped = pull({ headBranch: 'work', state: 'closed' })
    expect(holder(view({ pulls: [dropped] }))).toEqual(NOBODY)
    expect(holder(claimed([dropped]))).toEqual(OPEN_THE_PR)
  })

  it('holderOf counts an open PR of the key branch whose head lags behind the tip', () => {
    expect(holder(claimed([pull({ headSha: 'older' })]))).toEqual(RESUME)
    expect(holder(claimed([pull({ headSha: 'older', draft: false })]))).toEqual(owner('pull-not-draft'))
  })

  it('holderOf lets a ticket go once the branch of its closed PR is deleted', () => {
    expect(holder(view({ pulls: [pull({ state: 'closed' })] }))).toEqual(NOBODY)
  })

  it('holderOf gives the owner an open PR whose key branch was not listed: its tip cannot be checked', () => {
    expect(holder(view({ pulls: [pull()] }))).toEqual(owner('unmarked-branch'))
  })

  it('holderOf applies the first rule that fits: merged PR, then other branch, then other PR', () => {
    const merged = pull({ headBranch: 'work', state: 'merged' })
    const other = pull({ headBranch: 'work-2' })
    const branches = [branch('main'), branch('TST-12'), branch('tst-12')]
    expect(holder(claimed([merged, other], { branches }))).toEqual(owner('merged-pull'))
    expect(holder(claimed([other], { branches }))).toEqual(owner('other-branch'))
    expect(holder(claimed([other]))).toEqual(owner('other-pull'))
  })
})
