import { REPO_PATTERN } from './github-client'
import type { ClaimSettings } from './types'

const GH_ACCOUNT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
/** One line with something to read, and no `<` or `>`, which git keeps for the email. */
const AUTHOR_NAME = /^(?=.*\S)[^\p{Cc}<>]+$/u
const AUTHOR_EMAIL = /^[^\s\p{Cc}<>@]+@[^\s\p{Cc}<>@]+$/u
const BLOCKED = 'CLAIM_ENABLED: claiming is blocked until a real runner exists'

/** Environment variables by name, as the entry point reads them. */
export type Env = Readonly<Record<string, string | undefined>>

/** `settings` is null when the claim is off. `error` names the settings at fault and never their values. */
export type ClaimSettingsResult = { ok: true; settings: ClaimSettings | null } | { ok: false; error: string }

/**
 * Reads the claim settings from `env`. The claim is off unless `CLAIM_ENABLED` is exactly `true`, and
 * then no other setting is read. With `runnerIsFake`, turning it on is refused: a fake run succeeds
 * without doing any work, so it would leave an empty draft pull request on the ticket and a `done` job.
 *
 * Required when on: `GH_ACCOUNT`, `GITHUB_REPO` (`owner/name`, the one intake reads too, so the two
 * cannot target different repositories), `CLAIM_AUTHOR_NAME` and `CLAIM_AUTHOR_EMAIL`, the author of
 * the claim commit. An empty value counts as not set.
 */
export function parseClaimSettings(env: Env, runnerIsFake: boolean): ClaimSettingsResult {
  if (env.CLAIM_ENABLED !== 'true') return { ok: true, settings: null }
  const problems = runnerIsFake ? [BLOCKED] : []

  const required = (name: string, pattern: RegExp, rule: string) => {
    const value = env[name] ?? ''
    if (value === '') problems.push(`${name} is not set`)
    else if (!pattern.test(value)) problems.push(`${name} must be ${rule}`)
    return value
  }

  const settings: ClaimSettings = {
    ghAccount: required('GH_ACCOUNT', GH_ACCOUNT, 'a GitHub account name'),
    githubRepo: required('GITHUB_REPO', REPO_PATTERN, 'owner/name'),
    author: {
      name: required('CLAIM_AUTHOR_NAME', AUTHOR_NAME, 'one line with no < or >'),
      email: required('CLAIM_AUTHOR_EMAIL', AUTHOR_EMAIL, 'an email address'),
    },
  }
  return problems.length > 0 ? { ok: false, error: problems.join('; ') } : { ok: true, settings }
}
