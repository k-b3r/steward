import type { IntakeSettings } from './types'

/** A GitHub repository as `owner/name`. */
export const REPO_PATTERN = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/
/** Printable ASCII with no space, so the key can be sent in a header. */
const API_KEY = /^[\x21-\x7e]+$/
const GH_ACCOUNT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const TEAM_KEY = /^[A-Za-z][A-Za-z0-9]*$/
const WHOLE_NUMBER = /^[0-9]+$/

const DEFAULT_POLL_SECONDS = 300
/** A typo must not make intake hammer Linear. */
const MIN_POLL_SECONDS = 10
/** One day. A delay above about 24 days would overflow the timer and fire at once. */
const MAX_POLL_SECONDS = 86_400
const DEFAULT_MAX_NEW_PER_POLL = 3
const DEFAULT_MAX_OPEN_JOBS = 3
/** The real-runner work flips this to true: real job creation stays blocked while the runner is fake. */
const REAL_RUNNER_AVAILABLE = false

/** Environment variables by name, as the entry point reads them. */
export type Env = Readonly<Record<string, string | undefined>>

/** `settings` is null when intake is off. `error` names the settings at fault and never their values. */
export type IntakeSettingsResult = { ok: true; settings: IntakeSettings | null } | { ok: false; error: string }

/**
 * Reads the intake settings from `env`. Intake is off unless `INTAKE_ENABLED` is exactly `true`, and
 * then no other setting is read. Dry run is on unless `INTAKE_DRY_RUN` is exactly `false`, which is
 * refused while the runner is fake.
 *
 * Required: `LINEAR_API_KEY`, `GH_ACCOUNT`, `GITHUB_REPO` (`owner/name`) and `INTAKE_TEAM_KEY` (the
 * ticket key prefix, such as `TST`). Optional: `INTAKE_POLL_SECONDS` (300, from 10 to 86400),
 * `INTAKE_MAX_NEW_PER_POLL` (3) and `INTAKE_MAX_OPEN_JOBS` (3), both at least 1. An empty value
 * counts as not set.
 */
export function parseIntakeSettings(env: Env): IntakeSettingsResult {
  if (env.INTAKE_ENABLED !== 'true') return { ok: true, settings: null }
  const problems: string[] = []

  const required = (name: string, pattern: RegExp, rule: string) => {
    const value = env[name] ?? ''
    if (value === '') problems.push(`${name} is not set`)
    else if (!pattern.test(value)) problems.push(`${name} must be ${rule}`)
    return value
  }

  const wholeNumber = (name: string, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER) => {
    const value = env[name] ?? ''
    if (value === '') return fallback
    const number = Number(value)
    if (WHOLE_NUMBER.test(value) && number >= min && number <= max) return number
    const range = max === Number.MAX_SAFE_INTEGER ? `of at least ${min}` : `from ${min} to ${max}`
    problems.push(`${name} must be a whole number ${range}`)
    return fallback
  }

  const settings: IntakeSettings = {
    linearApiKey: required('LINEAR_API_KEY', API_KEY, 'printable characters with no spaces'),
    ghAccount: required('GH_ACCOUNT', GH_ACCOUNT, 'a GitHub account name'),
    githubRepo: required('GITHUB_REPO', REPO_PATTERN, 'owner/name'),
    teamKey: required('INTAKE_TEAM_KEY', TEAM_KEY, 'a letter followed by letters or digits'),
    pollSeconds: wholeNumber('INTAKE_POLL_SECONDS', DEFAULT_POLL_SECONDS, MIN_POLL_SECONDS, MAX_POLL_SECONDS),
    maxNewPerPoll: wholeNumber('INTAKE_MAX_NEW_PER_POLL', DEFAULT_MAX_NEW_PER_POLL, 1),
    maxOpenJobs: wholeNumber('INTAKE_MAX_OPEN_JOBS', DEFAULT_MAX_OPEN_JOBS, 1),
    dryRun: env.INTAKE_DRY_RUN !== 'false',
  }
  if (!REAL_RUNNER_AVAILABLE && env.INTAKE_DRY_RUN === 'false') {
    problems.push('INTAKE_DRY_RUN must stay on: real job creation is blocked until a real runner exists')
  }
  return problems.length > 0 ? { ok: false, error: problems.join('; ') } : { ok: true, settings }
}
