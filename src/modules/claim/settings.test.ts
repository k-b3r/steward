import { describe, expect, it } from 'vitest'
import { parseClaimSettings } from './settings'

const REQUIRED = {
  CLAIM_ENABLED: 'true',
  GH_ACCOUNT: 'fake-account',
  GITHUB_REPO: 'example/repo',
  CLAIM_AUTHOR_NAME: 'Steward Bot',
  CLAIM_AUTHOR_EMAIL: 'steward@example.com',
}
const SECRET = 'do-not-print me'

/** The claim turned on, with a runner that does real work, unless `over` says otherwise. */
const on = (over: Record<string, string | undefined> = {}) => parseClaimSettings({ ...REQUIRED, ...over }, false)

describe('parseClaimSettings', () => {
  it('parseClaimSettings is off, and asks for nothing, unless CLAIM_ENABLED is exactly true', () => {
    for (const value of [undefined, '', 'false', 'TRUE', 'True', '1', 'yes', ' true', 'true ']) {
      for (const runnerIsFake of [true, false]) {
        expect(parseClaimSettings({ CLAIM_ENABLED: value, GH_ACCOUNT: SECRET }, runnerIsFake), String(value)).toEqual({
          ok: true,
          settings: null,
        })
      }
    }
  })

  it('parseClaimSettings reads the repository, the account and the commit author when on', () => {
    expect(on()).toEqual({
      ok: true,
      settings: {
        ghAccount: 'fake-account',
        githubRepo: 'example/repo',
        author: { name: 'Steward Bot', email: 'steward@example.com' },
      },
    })
    expect(on({ CLAIM_AUTHOR_EMAIL: '123+bot@users.noreply.example.com' })).toMatchObject({ ok: true })
  })

  it('parseClaimSettings refuses to turn the claim on while the runner is fake', () => {
    expect(parseClaimSettings(REQUIRED, true)).toEqual({
      ok: false,
      error: 'CLAIM_ENABLED: claiming is blocked until a real runner exists',
    })
  })

  it('parseClaimSettings names every setting at fault, also while the runner is fake', () => {
    expect(parseClaimSettings({ CLAIM_ENABLED: 'true', CLAIM_AUTHOR_NAME: '' }, true)).toEqual({
      ok: false,
      error: [
        'CLAIM_ENABLED: claiming is blocked until a real runner exists',
        'GH_ACCOUNT is not set',
        'GITHUB_REPO is not set',
        'CLAIM_AUTHOR_NAME is not set',
        'CLAIM_AUTHOR_EMAIL is not set',
      ].join('; '),
    })
  })

  it.each([
    ['GH_ACCOUNT', 'do-not-print me', 'a GitHub account name'],
    ['GH_ACCOUNT', '--help', 'a GitHub account name'],
    ['GITHUB_REPO', 'do-not-print/../me', 'owner/name'],
    ['CLAIM_AUTHOR_NAME', '   ', 'one line with no < or >'],
    ['CLAIM_AUTHOR_NAME', 'do-not-print\nme', 'one line with no < or >'],
    ['CLAIM_AUTHOR_NAME', 'do-not-print <me>', 'one line with no < or >'],
    ['CLAIM_AUTHOR_EMAIL', 'do-not-print-me', 'an email address'],
    ['CLAIM_AUTHOR_EMAIL', 'do not print@example.com', 'an email address'],
    ['CLAIM_AUTHOR_EMAIL', 'do-not@print@example.com', 'an email address'],
  ])('parseClaimSettings refuses a bad %s without printing it: %j', (name, value, rule) => {
    expect(on({ [name]: value })).toEqual({ ok: false, error: `${name} must be ${rule}` })
  })
})
