import { describe, expect, it } from 'vitest'
import { agentCommitMessage, hasJobMarker, saysChecksFailed } from './commit-message'

const JOB = '00000000-0000-4000-8000-000000000001'

describe('agentCommitMessage', () => {
  it('agentCommitMessage has a lowercase subject and ends with the job marker', () => {
    expect(agentCommitMessage('Apply agent work', JOB, false)).toBe(`apply agent work\n\nsteward-job: ${JOB}`)
    expect(agentCommitMessage('  XYZ changed  ', JOB, false)).toBe(`xYZ changed\n\nsteward-job: ${JOB}`)
    expect(agentCommitMessage(' \n ', JOB, false)).toBe(`run agent\n\nsteward-job: ${JOB}`)
  })

  it('agentCommitMessage puts the failing-checks line above the marker when checks failed', () => {
    expect(agentCommitMessage('Apply agent work', JOB, true)).toBe(
      `apply agent work\n\nsteward-checks: failed\nsteward-job: ${JOB}`,
    )
  })
})

describe('agentCommitMessage with a failed sub-agent', () => {
  it('agentCommitMessage says a sub-agent failed, above the marker', () => {
    expect(agentCommitMessage('work', JOB, true, true)).toBe(
      `work\n\nsteward-checks: failed\nsteward-subagent: failed\nsteward-job: ${JOB}`,
    )
    expect(agentCommitMessage('work', JOB, false, true)).toBe(`work\n\nsteward-subagent: failed\nsteward-job: ${JOB}`)
  })
})

describe('saysChecksFailed', () => {
  it('saysChecksFailed is true only for a message with the failing-checks line', () => {
    expect(saysChecksFailed(agentCommitMessage('work', JOB, true))).toBe(true)
    expect(saysChecksFailed(agentCommitMessage('work', JOB, false, true))).toBe(false)
    expect(saysChecksFailed('mentions steward-checks: failed in a line')).toBe(false)
  })
})

describe('hasJobMarker', () => {
  const message = `apply agent work\n\nsteward-job: ${JOB}`

  it.each([message, `${message}\n`, `${message}\r\n`])(
    'hasJobMarker is true when the last line is this job trailer: %j',
    (text) => {
      expect(hasJobMarker(text, JOB)).toBe(true)
    },
  )

  it.each([
    '',
    'apply agent work',
    `apply agent work\n\nsteward-job: 00000000-0000-4000-8000-000000000002`,
    `apply agent work\n\nsteward-job: ${JOB}0`,
  ])('hasJobMarker is false for %j', (text) => {
    expect(hasJobMarker(text, JOB)).toBe(false)
  })

  it('hasJobMarker matches nothing for an empty job id', () => {
    expect(hasJobMarker('apply agent work\n\nsteward-job: ', '')).toBe(false)
  })
})
