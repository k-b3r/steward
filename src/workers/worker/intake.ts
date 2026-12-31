import {
  checkTickets,
  fetchIssues,
  parseIntakeSettings,
  PollError,
  runPoll,
  type Env,
  type IntakeSettings,
  type PollDeps,
} from '../../modules/intake'
import type { Delay } from '../../platform/delay'
import type { GhToken } from '../../platform/gh-token'
import { runWorker, type WorkerDeps } from './run'

type ReadToken = (account: string, signal?: AbortSignal) => Promise<GhToken>

export type IntakeDeps = {
  jobs: Pick<PollDeps, 'findKnownTrackerIds' | 'countOpenJobs' | 'createJob'>
  readToken: ReadToken
  fetch: typeof fetch
  delay: Delay
  log: (line: string) => void
  /** False once the worker lock is lost: another worker may own the jobs by then. */
  holdsLock: () => boolean
}

/**
 * The intake settings from `env`, null when intake is off. When it is on, `gh` must have a token for
 * `GH_ACCOUNT` now, so a wrong account stops the start instead of failing every poll. `error` names
 * the setting at fault, never its value.
 */
export async function loadIntake(env: Env, readToken: ReadToken) {
  const parsed = parseIntakeSettings(env)
  if (!parsed.ok || !parsed.settings) return parsed
  const token = await readToken(parsed.settings.ghAccount)
  if (token.ok) return parsed
  const error = `GH_ACCOUNT: ${token.error}. Check that the account is logged in: gh auth status`
  return { ok: false as const, error }
}

function pollDeps(deps: IntakeDeps, settings: IntakeSettings, stop: AbortSignal): PollDeps {
  // A stop ends a request or a retry wait at once, so a poll never holds up the exit.
  const untilStopped = (input: string | URL | Request, init?: RequestInit) =>
    deps.fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, stop]) : stop })
  // A client would log a request that the stop cut off as a timeout.
  const log = (line: string) => {
    if (!stop.aborted) deps.log(line)
  }
  const client = { fetch: untilStopped, delay: (ms: number) => deps.delay(ms, stop), log }
  return {
    ...deps.jobs,
    fetchIssues: () => fetchIssues({ ...client, apiKey: settings.linearApiKey }),
    checkTickets: async (keys) => {
      if (keys.length === 0) return new Map()
      // Read at each poll, so a token that `gh` renewed is picked up.
      const read = await deps.readToken(settings.ghAccount, stop)
      if (!read.ok) throw new PollError(read.error)
      return checkTickets({ ...client, repo: settings.githubRepo, token: read.token }, keys)
    },
    createJob: (item, maxAttempts) =>
      deps.holdsLock()
        ? deps.jobs.createJob(item, maxAttempts)
        : Promise.reject(new PollError('the worker lock is lost, nothing is created')),
    log: deps.log,
  }
}

/**
 * Polls the tracker at once and then every `pollSeconds`, until `stop` aborts. Does nothing when
 * `settings` is null (intake off). A stop ends the request or wait in hand. Once the worker lock is
 * lost no job is created. A failed poll is logged by `runPoll` and tried again. Never rejects.
 */
export async function runIntake(deps: IntakeDeps, settings: IntakeSettings | null, stop: AbortSignal): Promise<void> {
  if (!settings) return
  const { dryRun, teamKey, githubRepo, pollSeconds } = settings
  const mode = dryRun ? 'dry run' : 'creating jobs'
  deps.log(`intake on (${mode}): team ${teamKey}, repo ${githubRepo}, every ${pollSeconds} s`)
  const poll = pollDeps(deps, settings, stop)
  while (!stop.aborted) {
    await runPoll(poll, settings, stop)
    if (!stop.aborted) await deps.delay(pollSeconds * 1_000, stop)
  }
}

/** Runs the job loop and the intake loop side by side, so a long job does not delay a poll. */
export async function runWorkerAndIntake(
  worker: WorkerDeps,
  intake: IntakeDeps,
  settings: IntakeSettings | null,
  stop: AbortSignal,
): Promise<void> {
  await Promise.all([runWorker(worker, stop), runIntake(intake, settings, stop)])
}
