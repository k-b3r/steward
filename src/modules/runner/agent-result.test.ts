import { describe, expect, it } from 'vitest'
import { readAgentOutcome, type AgentOutcome, type AgentRunReport } from './agent-result'

const line = (value: unknown) => `${JSON.stringify(value)}\n`
const session = line({ type: 'session', id: 'session-1' })
const assistant = (stopReason: string, errorMessage?: string) =>
  line({
    type: 'message_end',
    message: { role: 'assistant', content: [], stopReason, ...(errorMessage ? { errorMessage } : {}) },
  })
const settled = (aborted = false) => line({ type: 'agent_settled', aborted })
const normal = (extra = '') => session + extra + assistant('stop') + settled()
const subagent = (results: { status: string; errorMessage?: string; stopReason?: string }[]) =>
  line({
    type: 'message_end',
    message: {
      role: 'toolResult',
      toolName: 'subagent',
      isError: results.some((result) => result.status !== 'completed'),
      content: [{ type: 'text', text: 'Agent finished' }],
      details: { mode: 'parallel', results },
    },
  })
const report = (overrides: Partial<AgentRunReport> = {}): AgentRunReport => ({
  events: normal(),
  exitCode: 0,
  ...overrides,
})
const errorReport = (text: string) => report({ events: session + assistant('error', text) + settled() })
const done = (
  subagentFailures: ('usage-limit' | 'failed')[] = [],
  pause: 'usage-limit' | null = null,
): AgentOutcome => ({
  status: 'done',
  subagentFailures,
  pause,
})
const failed = (kind: 'infra' | 'agent', reason: string): AgentOutcome => ({
  status: 'failed',
  failure: { kind, reason },
})
const pause = (reason: 'login' | 'usage-limit' | 'missing-image'): AgentOutcome => ({ status: 'pause', reason })

describe('readAgentOutcome', () => {
  it('reads a normal end as done with no sub-agent failures and no pause', () => {
    expect(readAgentOutcome(report())).toEqual(done())
  })

  it('ignores malformed, blank and non-object lines and carriage returns', () => {
    const events = `${session}\r\nnot json\n42\n\n${assistant('stop')}\r\n${settled()}\n`
    expect(readAgentOutcome(report({ events }))).toEqual(done())
  })

  const mainErrors: [string, string, AgentOutcome][] = [
    ['401 authentication_error', '401 {"error":{"type":"authentication_error"}}', pause('login')],
    ['refused OAuth refresh', 'OAuth refresh failed for anthropic', pause('login')],
    ['429 rate limit', '429 rate_limit_error', failed('infra', 'rate limit')],
    ['busy or overloaded error', '529 overloaded_error', failed('infra', 'rate limit')],
    ['OpenCode Go plan limit', 'GoUsageLimitError: usage limit reached', pause('usage-limit')],
    ['429 with GoUsageLimitError', '429 {"error":{"type":"GoUsageLimitError"}}', pause('usage-limit')],
    ['Claude usage limit wording', 'You have reached your usage limit', pause('usage-limit')],
    ['Claude session wording', "You've hit your limit for this session", pause('usage-limit')],
    ['monthly limit wording', 'Monthly usage limit reached', pause('usage-limit')],
    ['extra usage wording', 'out of extra usage', pause('usage-limit')],
    ['unknown error text', 'something nobody wrote down yet', failed('infra', 'agent error')],
    ['5xx error', '500 {"error":{"type":"api_error"}}', failed('infra', 'agent error')],
    ['network error', 'fetch failed: ECONNRESET', failed('infra', 'agent error')],
  ]
  it.each(mainErrors)('classifies a main error with %s', (_name, text, expected) => {
    expect(readAgentOutcome(errorReport(text)), text).toEqual(expected)
  })

  const runCases: [string, AgentRunReport, AgentOutcome][] = [
    [
      'pauses with login when Pi exits 1 with no run events and says no API key was found',
      { events: session, exitCode: 1, stderr: 'No API key found for anthropic.\n' },
      pause('login'),
    ],
    [
      'pauses with missing-image when podman could not find the image and Pi never started',
      { events: '', exitCode: 125, stderr: 'Error: localhost/steward-pi:1.12.0: image not known\n' },
      pause('missing-image'),
    ],
    [
      'fails as an agent time limit when podman --timeout kills the container before agent_settled',
      { events: session + assistant('pending'), exitCode: 255 },
      failed('agent', 'time limit'),
    ],
    [
      'fails as infra when the container died before agent_settled',
      { events: session, exitCode: 137 },
      failed('infra', 'container failed'),
    ],
    [
      'fails as infra when a signal killed the container before agent_settled',
      { events: session, exitCode: null },
      failed('infra', 'container failed'),
    ],
    [
      'fails as agent no result when Pi exits 0 without agent_settled',
      { events: session, exitCode: 0 },
      failed('agent', 'no result'),
    ],
    [
      'fails as infra when Pi settled normally but the exit code is not zero',
      report({ exitCode: 137 }),
      failed('infra', 'container failed'),
    ],
    [
      'fails as agent aborted when agent_settled says the run was aborted',
      report({ events: session + assistant('stop') + settled(true) }),
      failed('agent', 'aborted'),
    ],
    [
      'fails as agent stopped early on a length stop reason',
      report({ events: session + assistant('length') + settled() }),
      failed('agent', 'stopped early'),
    ],
    [
      'fails as agent no result when Pi settled with no assistant message',
      report({ events: session + settled() }),
      failed('agent', 'no result'),
    ],
  ]
  it.each(runCases)('%s', (_name, input, expected) => {
    expect(readAgentOutcome(input)).toEqual(expected)
  })

  it('keeps the work and notes a failed sub-agent when the main agent finished', () => {
    const events = normal(subagent([{ status: 'failed', errorMessage: 'Subagent exited with code 1' }]))
    expect(readAgentOutcome(report({ events }))).toEqual(done(['failed']))
  })

  it('keeps the work, notes a sub-agent usage limit and still pauses the worker', () => {
    const events = normal(subagent([{ status: 'failed', errorMessage: 'GoUsageLimitError: plan limit reached' }]))
    expect(readAgentOutcome(report({ events }))).toEqual(done(['usage-limit'], 'usage-limit'))
  })

  it('retries with backoff when a sub-agent hit a rate limit or busy error', () => {
    for (const text of ['429 rate_limit_error', 'model is at capacity, try again']) {
      const events = normal(subagent([{ status: 'failed', errorMessage: text }]))
      expect(readAgentOutcome(report({ events })), text).toEqual(failed('infra', 'rate limit'))
    }
  })

  it('reads every sub-agent result, noting only the failed ones', () => {
    const events = normal(
      subagent([
        { status: 'completed' },
        { status: 'aborted', stopReason: 'Subagent was aborted' },
        { status: 'failed', errorMessage: 'GoUsageLimitError' },
      ]),
    )
    expect(readAgentOutcome(report({ events }))).toEqual(done(['usage-limit', 'failed'], 'usage-limit'))
  })

  it('notes a failed sub-agent from content text when details has no results, login text included', () => {
    const toolResult = line({
      type: 'message_end',
      message: {
        role: 'toolResult',
        toolName: 'subagent',
        isError: true,
        content: [{ type: 'text', text: 'Agent error: 401 authentication_error' }],
        details: { mode: 'single', results: [] },
      },
    })
    expect(readAgentOutcome(report({ events: normal(toolResult) }))).toEqual(done(['failed']))
  })

  it('falls back to the tool result text when the sub-agent details are missing', () => {
    const toolResult = line({
      type: 'message_end',
      message: {
        role: 'toolResult',
        toolName: 'subagent',
        isError: true,
        content: [{ type: 'text', text: 'Agent error: Error: 429 rate limit exceeded' }],
      },
    })
    expect(readAgentOutcome(report({ events: normal(toolResult) }))).toEqual(failed('infra', 'rate limit'))
  })
})
