import { describe, expect, it } from 'vitest'
import type { WorkItem } from '../jobs'
import {
  claimBody,
  claimCommitMessage,
  claimTitle,
  failureComment,
  hasClaimMarker,
  hasHiddenMarker,
} from './claim-text'

const JOB = '00000000-0000-4000-8000-000000000001'
const MARKER = `<!-- steward:job=${JOB} -->`
const FIXED_LINE = 'Claimed by steward. To take this ticket over, push a commit to this branch.'
const LINK = 'https://example.com/example-team/issue/TST-12'

const TICKET: WorkItem = {
  source: 'linear',
  trackerId: 'tracker-id',
  ticketKey: 'TST-12',
  title: 'Fix the secret login bar',
  body: 'secret body text',
  url: `${LINK}/fix-the-secret-login-bar`,
}

describe('claimTitle', () => {
  it('claimTitle is the ticket key only', () => {
    expect(claimTitle('TST-12')).toBe('TST-12')
  })
})

describe('claimCommitMessage', () => {
  it('claimCommitMessage has a lowercase subject with the key and ends with the job trailer', () => {
    expect(claimCommitMessage('TST-12', JOB)).toBe(`claim TST-12\n\nsteward-job: ${JOB}`)
  })
})

describe('hasClaimMarker', () => {
  const message = `claim TST-12\n\nsteward-job: ${JOB}`

  it.each([message, `${message}\n`, `${message}\r\n`, `some other subject\n\nwords\n\nsteward-job: ${JOB}`])(
    'hasClaimMarker is true when the last line is this job trailer: %j',
    (message) => {
      expect(hasClaimMarker(message, JOB)).toBe(true)
    },
  )

  it.each([
    '',
    'claim TST-12',
    `claim TST-12\n\nsteward-job: 00000000-0000-4000-8000-000000000002`,
    `claim TST-12\n\nsteward-job: ${JOB}0`,
    `claim TST-12\n\nsteward-job: ${JOB}\n\nfix: my own change`,
    `claim TST-12\n\nsee steward-job: ${JOB}`,
    `claim TST-12\n\nSteward-Job: ${JOB}`,
  ])('hasClaimMarker is false for %j', (message) => {
    expect(hasClaimMarker(message, JOB)).toBe(false)
  })

  it('hasClaimMarker matches nothing for an empty job id', () => {
    expect(hasClaimMarker('claim TST-12\n\nsteward-job: ', '')).toBe(false)
  })
})

describe('claimBody', () => {
  it('claimBody of a private repository has the link up to the key, the fixed line and the hidden marker', () => {
    expect(claimBody(TICKET, JOB, true)).toBe(`${LINK}\n\n${FIXED_LINE}\n\n${MARKER}`)
  })

  it.each([false, null])('claimBody has no link when the repository private flag is %s', (repoIsPrivate) => {
    expect(claimBody(TICKET, JOB, repoIsPrivate)).toBe(`${FIXED_LINE}\n\n${MARKER}`)
  })

  it('claimBody never carries ticket title or body text, even from the link slug', () => {
    for (const repoIsPrivate of [true, false, null]) {
      expect(claimBody(TICKET, JOB, repoIsPrivate)).not.toMatch(/secret|fix-the|login bar/i)
    }
  })

  it('claimBody drops user info, query and fragment from the link', () => {
    const url = 'https://someone:word@example.com/example-team/issue/TST-12?q=secret#secret'
    expect(claimBody({ ticketKey: 'TST-12', url }, JOB, true)).toBe(`${LINK}\n\n${FIXED_LINE}\n\n${MARKER}`)
  })

  it.each([
    'not a url',
    'http://example.com/example-team/issue/TST-12',
    'https://example.com/example-team/issue/TST-123',
    'https://example.com/example-team/issue/tst-12',
    'https://example.com/example-team/project/TST-12',
    'https://example.com/TST-12',
    'https://example.com/a%20secret/issue/TST-12',
  ])('claimBody leaves out a link that is not the ticket link: %j', (url) => {
    expect(claimBody({ ticketKey: 'TST-12', url }, JOB, true)).toBe(`${FIXED_LINE}\n\n${MARKER}`)
  })
})

describe('failureComment', () => {
  it('failureComment is a fixed sentence and the hidden marker, and nothing else', () => {
    expect(failureComment(JOB)).toBe(`The agent run for this ticket failed. See steward's log.\n\n${MARKER}`)
  })
})

describe('hasHiddenMarker', () => {
  it('hasHiddenMarker finds the marker of this job only', () => {
    expect(hasHiddenMarker(failureComment(JOB), JOB)).toBe(true)
    expect(hasHiddenMarker(`quoted\n> ${MARKER}`, JOB)).toBe(true)
    for (const text of ['', JOB, failureComment('other'), `<!-- steward:job=${JOB}0 -->`]) {
      expect(hasHiddenMarker(text, JOB), text).toBe(false)
    }
  })
})
