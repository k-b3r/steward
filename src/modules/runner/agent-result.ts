// Turns Pi's headless run into what steward does next (docs/plans/runner.md, Failure and resume). Pure: no
// I/O, clock or environment. Error text is the evidence; unknown text is `infra` (a later try may work).
import type { FailureRecord } from '../jobs'

/** Why the worker pauses and takes no job for a while. Queue the job again without using an attempt. */
export type AgentPause = 'login' | 'usage-limit' | 'missing-image'

/** A sub-agent that failed while the main agent finished. Fixed words only, never agent output. */
export type SubagentFailure = 'usage-limit' | 'failed'

/**
 * `done`: main finished; note `subagentFailures`, and `pause` when one hit a usage limit (work kept).
 * `failed`: `infra` retries with backoff, `agent` fails the job. `pause`: requeue with no attempt used.
 */
export type AgentOutcome =
  | { status: 'done'; subagentFailures: SubagentFailure[]; pause: AgentPause | null }
  | { status: 'failed'; failure: FailureRecord }
  | { status: 'pause'; reason: AgentPause }

/**
 * One Pi run: JSON lines from `pi --mode json` (`events`), its exit code (`null` when signalled), and
 * optional `stderr`, read only for "No API key found" and podman's "image not known".
 */
export type AgentRunReport = { events: string; exitCode: number | null; stderr?: string }

// Checked with Pi 1.12.0 (docs/plans/runner.md, test c): 401 `authentication_error`, `OAuth refresh failed
// for anthropic`, and `No API key found` on stderr with exit 1.
const LOGIN_TEXT = /authentication_error|OAuth refresh failed|No API key found|\b401\b|invalid api key/i
// Real session or usage limits. Claude's wording is unverified (docs/plans/runner.md): unknown text falls
// through to `infra`, which retries with backoff rather than hammering the account.
const USAGE_LIMIT_TEXT =
  /GoUsageLimitError|FreeUsageLimitError|usage limit|session limit|hit your limit|extra usage|credit balance|insufficient_quota|quota exceeded|out of budget|available balance/i
// Rate limits and busy errors: `infra` with reason `rate limit`, which `decideRetry` already backs off.
const RATE_LIMIT_TEXT =
  /rate[-_ ]?limit|too many requests|\b429\b|\b529\b|overloaded|server[-_ ]?busy|currently busy|\bbusy\b|at capacity|high demand|service unavailable|throttl/i
// Checked locally 2027-01-02 (podman 5.7.0): missing image exits 125 `image not known`; `--timeout` exits 255.
const IMAGE_MISSING_TEXT = /image not known|no such image/i
const PODMAN_TIMEOUT_EXIT = 255

type ErrorClass = 'login' | 'usage-limit' | 'rate-limit' | 'other'

function classifyError(text: unknown): ErrorClass {
  if (typeof text !== 'string') return 'other'
  if (LOGIN_TEXT.test(text)) return 'login'
  // Usage before rate: GoUsageLimitError may arrive with status 429, and a real limit must pause, not retry.
  if (USAGE_LIMIT_TEXT.test(text)) return 'usage-limit'
  if (RATE_LIMIT_TEXT.test(text)) return 'rate-limit'
  return 'other'
}

type RunFacts = {
  sawRunEvent: boolean
  lastAssistant: { stopReason?: unknown; errorMessage?: unknown } | undefined
  settled: boolean
  aborted: boolean
  subagentResults: unknown[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Error text of every failed sub-agent result in one `subagent` tool result message. */
function failedSubagentText(message: Record<string, unknown>): unknown[] {
  if (message.role !== 'toolResult' || message.toolName !== 'subagent') return []
  const details = isRecord(message.details) ? message.details : undefined
  const results = Array.isArray(details?.results) ? details.results : undefined
  if (results && results.length > 0) {
    return results
      .filter(
        (result): result is Record<string, unknown> =>
          isRecord(result) && ['failed', 'aborted'].includes(String(result.status)),
      )
      .map((result) => result.errorMessage ?? result.stopReason)
  }
  if (message.isError !== true) return []
  const content = Array.isArray(message.content) ? message.content : []
  return [content.map((part) => (isRecord(part) && typeof part.text === 'string' ? part.text : '')).join('\n')]
}

function readEvents(events: string): RunFacts {
  const facts: RunFacts = {
    sawRunEvent: false,
    lastAssistant: undefined,
    settled: false,
    aborted: false,
    subagentResults: [],
  }
  for (const rawLine of events.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line.trim() === '') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(parsed) || typeof parsed.type !== 'string' || parsed.type === 'session') continue
    facts.sawRunEvent = true
    if (parsed.type === 'agent_settled') {
      facts.settled = true
      facts.aborted = parsed.aborted === true
    } else if (parsed.type === 'message_end' && isRecord(parsed.message)) {
      const message = parsed.message
      if (message.role === 'assistant') {
        facts.lastAssistant = { stopReason: message.stopReason, errorMessage: message.errorMessage }
      } else if (message.role === 'toolResult') {
        facts.subagentResults.push(...failedSubagentText(message))
      }
    }
  }
  return facts
}

function failed(kind: FailureRecord['kind'], reason: string): AgentOutcome {
  return { status: 'failed', failure: { kind, reason } }
}

function errorOutcome(errorMessage: unknown): AgentOutcome {
  const kind = classifyError(errorMessage)
  if (kind === 'login') return { status: 'pause', reason: 'login' }
  if (kind === 'usage-limit') return { status: 'pause', reason: 'usage-limit' }
  return failed('infra', kind === 'rate-limit' ? 'rate limit' : 'agent error')
}

function unsettledOutcome(exitCode: number | null): AgentOutcome {
  if (exitCode === 0) return failed('agent', 'no result')
  if (exitCode === PODMAN_TIMEOUT_EXIT) return failed('agent', 'time limit')
  return failed('infra', 'container failed')
}

function finishedOutcome(subagentResults: unknown[]): AgentOutcome {
  const kinds = subagentResults.map(classifyError)
  if (kinds.includes('rate-limit')) return failed('infra', 'rate limit')
  const subagentFailures: SubagentFailure[] = []
  if (kinds.includes('usage-limit')) subagentFailures.push('usage-limit')
  if (kinds.some((kind) => kind === 'login' || kind === 'other')) subagentFailures.push('failed')
  return {
    status: 'done',
    subagentFailures,
    pause: subagentFailures.includes('usage-limit') ? 'usage-limit' : null,
  }
}

/**
 * Turns one Pi headless run into `AgentOutcome` (docs/plans/runner.md, Failure and resume). Parses `events`
 * as JSON lines (`session` ignored; blank, malformed and non-object lines skipped), reads `exitCode` and the
 * two fixed `stderr` texts. Never returns raw error or agent text.
 *
 * In order: no run event with stderr login -> pause `login`; stderr image missing -> pause `missing-image`.
 * Last assistant `stopReason: error`: login -> pause `login`, usage/session limit -> pause `usage-limit`,
 * rate/busy -> `infra` `rate limit`, other -> `infra` `agent error`. No `agent_settled`: exit 0 -> `agent`
 * `no result`, exit 255 -> `agent` `time limit`, else `infra` `container failed`. Settled non-zero exit ->
 * `infra` `container failed`; aborted -> `agent` `aborted`; stop other than `stop` -> `agent` (`stopped
 * early` for `length`, else `no result`). Else `done`: sub-agent rate limit -> `infra` `rate limit`; else
 * note `usage-limit` and/or `failed`, and a usage-limit sub-agent also sets `pause: 'usage-limit'`.
 */
export function readAgentOutcome(report: AgentRunReport): AgentOutcome {
  const facts = readEvents(report.events)
  const stderr = report.stderr ?? ''
  if (!facts.sawRunEvent) {
    if (LOGIN_TEXT.test(stderr)) return { status: 'pause', reason: 'login' }
    if (IMAGE_MISSING_TEXT.test(stderr)) return { status: 'pause', reason: 'missing-image' }
  }
  if (facts.lastAssistant?.stopReason === 'error') return errorOutcome(facts.lastAssistant.errorMessage)
  if (!facts.settled) return unsettledOutcome(report.exitCode)
  if (report.exitCode !== 0) return failed('infra', 'container failed')
  if (facts.aborted) return failed('agent', 'aborted')
  const stop = facts.lastAssistant?.stopReason
  if (stop !== 'stop') {
    return stop === 'length' ? failed('agent', 'stopped early') : failed('agent', 'no result')
  }
  return finishedOutcome(facts.subagentResults)
}
