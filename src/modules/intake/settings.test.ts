import { describe, expect, it } from 'vitest'
import { parseIntakeSettings } from './settings'

const REQUIRED = {
  INTAKE_ENABLED: 'true',
  LINEAR_API_KEY: 'lin_api_fake',
  GH_ACCOUNT: 'fake-account',
  GITHUB_REPO: 'example/repo',
  INTAKE_TEAM_KEY: 'TST',
}

const on = (over: Record<string, string | undefined> = {}) => parseIntakeSettings({ ...REQUIRED, ...over })

const SECRET = 'do-not-print me'

describe('parseIntakeSettings', () => {
  it('parseIntakeSettings is off, and asks for nothing, unless INTAKE_ENABLED is exactly true', () => {
    for (const value of [undefined, '', 'false', 'TRUE', 'True', '1', 'yes', ' true', 'true ']) {
      expect(parseIntakeSettings({ INTAKE_ENABLED: value, LINEAR_API_KEY: SECRET }), String(value)).toEqual({
        ok: true,
        settings: null,
      })
    }
    expect(parseIntakeSettings({ INTAKE_DRY_RUN: 'false', LINEAR_API_KEY: SECRET })).toEqual({
      ok: true,
      settings: null,
    })
  })

  it('parseIntakeSettings fills the defaults, with dry run on', () => {
    expect(on()).toEqual({
      ok: true,
      settings: {
        linearApiKey: 'lin_api_fake',
        ghAccount: 'fake-account',
        githubRepo: 'example/repo',
        teamKey: 'TST',
        pollSeconds: 300,
        maxNewPerPoll: 3,
        maxOpenJobs: 3,
        dryRun: true,
      },
    })
  })

  it('parseIntakeSettings refuses INTAKE_DRY_RUN false while the runner is fake', () => {
    for (const value of [undefined, '', 'true', 'False', 'FALSE', '0', 'no', 'false ']) {
      expect(on({ INTAKE_DRY_RUN: value }), String(value)).toMatchObject({ settings: { dryRun: true } })
    }
    expect(on({ INTAKE_DRY_RUN: 'false' })).toEqual({
      ok: false,
      error: 'INTAKE_DRY_RUN must stay on: real job creation is blocked until a real runner exists',
    })
  })

  it('parseIntakeSettings reads the numbers, and takes an empty one as not set', () => {
    expect(on({ INTAKE_POLL_SECONDS: '60', INTAKE_MAX_NEW_PER_POLL: '1', INTAKE_MAX_OPEN_JOBS: '10' })).toMatchObject({
      settings: { pollSeconds: 60, maxNewPerPoll: 1, maxOpenJobs: 10 },
    })
    expect(on({ INTAKE_POLL_SECONDS: '', INTAKE_MAX_NEW_PER_POLL: '', INTAKE_MAX_OPEN_JOBS: '' })).toMatchObject({
      settings: { pollSeconds: 300, maxNewPerPoll: 3, maxOpenJobs: 3 },
    })
  })

  it('parseIntakeSettings takes a poll interval from 10 seconds to a day', () => {
    expect(on({ INTAKE_POLL_SECONDS: '10' })).toMatchObject({ settings: { pollSeconds: 10 } })
    expect(on({ INTAKE_POLL_SECONDS: '86400' })).toMatchObject({ settings: { pollSeconds: 86_400 } })
    for (const value of ['9', '0', '86401', '-30', '30.5', '1e3', 'soon', ' 60', '99999999999999999999']) {
      expect(on({ INTAKE_POLL_SECONDS: value }), value).toEqual({
        ok: false,
        error: 'INTAKE_POLL_SECONDS must be a whole number from 10 to 86400',
      })
    }
  })

  it('parseIntakeSettings rejects a limit that is not a whole number above 0', () => {
    for (const name of ['INTAKE_MAX_NEW_PER_POLL', 'INTAKE_MAX_OPEN_JOBS']) {
      for (const value of ['0', '-1', '1.5', 'three', '99999999999999999999']) {
        expect(on({ [name]: value }), `${name}=${value}`).toEqual({
          ok: false,
          error: `${name} must be a whole number of at least 1`,
        })
      }
    }
  })

  it('parseIntakeSettings names a required setting that is missing', () => {
    for (const name of ['LINEAR_API_KEY', 'GH_ACCOUNT', 'GITHUB_REPO', 'INTAKE_TEAM_KEY']) {
      for (const value of [undefined, '']) {
        expect(on({ [name]: value }), name).toEqual({ ok: false, error: `${name} is not set` })
      }
    }
    expect(on({ GH_ACCOUNT: '', GITHUB_REPO: '' })).toEqual({
      ok: false,
      error: 'GH_ACCOUNT is not set; GITHUB_REPO is not set',
    })
  })

  it('parseIntakeSettings names a setting with a bad value and its rule, never the value', () => {
    const bad = {
      LINEAR_API_KEY: ['printable characters with no spaces', [SECRET, 'lin_api_fake\n', 'lin_api_\u00e9']],
      GH_ACCOUNT: ['a GitHub account name', [SECRET, '-x', 'a/b', 'x'.repeat(65)]],
      GITHUB_REPO: ['owner/name', [SECRET, 'repo', 'a/b/c', 'https://github.com/a/b', '../b', 'ab/c..d']],
      INTAKE_TEAM_KEY: ['a letter followed by letters or digits', [SECRET, 'TST-', 'TST-1', '1TST', 'TST,OPS']],
    } as const
    for (const [name, [rule, values]] of Object.entries(bad)) {
      for (const value of values) {
        const result = on({ [name]: value })
        expect(result, `${name}=${value}`).toEqual({ ok: false, error: `${name} must be ${rule}` })
        expect(JSON.stringify(result)).not.toContain(value)
      }
    }
  })
})
