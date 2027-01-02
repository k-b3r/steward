import {
  ClaimError,
  claimHolds,
  claimTicket,
  noteFailure,
  noteSubagentFailure,
  parseClaimSettings,
  type ClaimDeps,
  type ClaimResult,
  type ClaimSettings,
  type Env,
} from '../../modules/claim'
import type { Job } from '../../modules/jobs'
import type { Delay } from '../../platform/delay'
import type { GhToken } from '../../platform/gh-token'

type ReadToken = (account: string, signal?: AbortSignal) => Promise<GhToken>

export type ClaimWiring = {
  readToken: ReadToken
  fetch: typeof fetch
  delay: Delay
  log: (line: string) => void
}

/** What the job loop does on GitHub for a job's ticket. An abort of `signal` ends a call, and nothing more is sent. */
export type TicketClaim = {
  /** Marks the ticket as taken, or says the owner holds it (`claimTicket`). */
  ticket: (job: Job, signal: AbortSignal) => Promise<ClaimResult>
  /** Says once on the ticket's pull request that the job's run failed (`noteFailure`). */
  noteFailure: (job: Job, signal: AbortSignal) => Promise<void>
  /** Says once on the ticket's pull request that a sub-agent failed (`noteSubagentFailure`). */
  noteSubagent: (job: Job, signal: AbortSignal) => Promise<void>
  /** True while the ticket is still the job's, with its open draft pull request (`claimHolds`). */
  holds: (job: Job, signal: AbortSignal) => Promise<boolean>
}

/**
 * The claim settings from `env`, null when the claim is off. When it is on, `gh` must have a token for
 * `GH_ACCOUNT` now, so a wrong account stops the start instead of failing every job. `error` names
 * the setting at fault, never its value.
 */
export async function loadClaim(env: Env, runnerIsFake: boolean, readToken: ReadToken) {
  const parsed = parseClaimSettings(env, runnerIsFake)
  if (!parsed.ok || !parsed.settings) return parsed
  const token = await readToken(parsed.settings.ghAccount)
  if (token.ok) return parsed
  const error = `GH_ACCOUNT: ${token.error}. Check that the account is logged in: gh auth status`
  return { ok: false as const, error }
}

/** The claim module's dependencies for one call, which `signal` cuts off. */
async function claimDeps(wiring: ClaimWiring, settings: ClaimSettings, signal: AbortSignal): Promise<ClaimDeps> {
  // Read at each call, so a token that `gh` renewed is picked up.
  const read = await wiring.readToken(settings.ghAccount, signal)
  if (!read.ok) throw new ClaimError('infra', read.error)
  return {
    repo: settings.githubRepo,
    account: settings.ghAccount,
    author: settings.author,
    token: read.token,
    fetch: (input, init) =>
      wiring.fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal }),
    delay: (ms) => wiring.delay(ms, signal),
    // The client would log a request that the abort cut off as a timeout.
    log: (line) => {
      if (!signal.aborted) wiring.log(line)
    },
  }
}

export function ticketClaim(wiring: ClaimWiring, settings: ClaimSettings): TicketClaim {
  return {
    ticket: async (job, signal) => claimTicket(await claimDeps(wiring, settings, signal), job),
    noteFailure: async (job, signal) => noteFailure(await claimDeps(wiring, settings, signal), job),
    noteSubagent: async (job, signal) => noteSubagentFailure(await claimDeps(wiring, settings, signal), job),
    holds: async (job, signal) => claimHolds(await claimDeps(wiring, settings, signal), job),
  }
}
