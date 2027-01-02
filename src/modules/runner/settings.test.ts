import { describe, expect, it } from 'vitest'
import { DEFAULT_MODEL, parseInstanceFile, parseRunnerSettings } from './settings'

const AGENT = {
  RUNNER: 'agent',
  STEWARD_INSTANCE: 'personal',
  RUNS_DIR: '/var/tmp/steward-runs',
  STEWARD_PI_DIR: '/home/me/.config/steward/pi',
  STEWARD_INSTANCE_FILE: '/home/me/.config/steward/instance.json',
}

describe('parseRunnerSettings', () => {
  it.each([undefined, '', 'fake'])('is the fake runner, and reads nothing else, when RUNNER is %j', (runner) => {
    expect(parseRunnerSettings({ RUNNER: runner, STEWARD_PI_DIR: 'relative' })).toEqual({ ok: true, settings: null })
  })

  it.each(['Agent', 'agnet', 'true', ' agent'])('refuses RUNNER %j instead of running the fake', (runner) => {
    expect(parseRunnerSettings({ ...AGENT, RUNNER: runner })).toEqual({
      ok: false,
      error: 'RUNNER must be fake or agent',
    })
  })

  it('gives the agent settings', () => {
    expect(parseRunnerSettings(AGENT)).toEqual({
      ok: true,
      settings: {
        instance: 'personal',
        runsDir: AGENT.RUNS_DIR,
        piDir: AGENT.STEWARD_PI_DIR,
        instanceFile: AGENT.STEWARD_INSTANCE_FILE,
      },
    })
  })

  it('names every missing setting, among them the login dir', () => {
    expect(parseRunnerSettings({ RUNNER: 'agent' })).toEqual({
      ok: false,
      error:
        'STEWARD_INSTANCE is not set; RUNS_DIR is not set; STEWARD_PI_DIR is not set; STEWARD_INSTANCE_FILE is not set',
    })
    expect(parseRunnerSettings({ ...AGENT, STEWARD_PI_DIR: '' })).toEqual({
      ok: false,
      error: 'STEWARD_PI_DIR is not set',
    })
  })

  it('names a bad setting and its rule, never its value', () => {
    const result = parseRunnerSettings({
      ...AGENT,
      STEWARD_INSTANCE: 'Secret_One',
      RUNS_DIR: 'relative/secret',
      STEWARD_PI_DIR: '/a:b-secret',
    })
    expect(result).toEqual({
      ok: false,
      error:
        'STEWARD_INSTANCE must be 1 to 31 lower-case letters, digits or hyphens, starting with a letter; ' +
        'RUNS_DIR must be an absolute path with no colon; STEWARD_PI_DIR must be an absolute path with no colon',
    })
  })
})

const FILE = { install: ['pnpm', 'install', '--frozen-lockfile'], checks: [['pnpm', 'check']] }
const parse = (value: unknown) => parseInstanceFile(JSON.stringify(value))

describe('parseInstanceFile', () => {
  it('gives the commands, with the default model', () => {
    expect(parse(FILE)).toEqual({ ok: true, file: { commands: FILE, model: DEFAULT_MODEL } })
  })

  it('takes a model', () => {
    expect(parse({ ...FILE, model: 'anthropic/claude-sonnet-5' })).toMatchObject({
      file: { model: 'anthropic/claude-sonnet-5' },
    })
  })

  it.each<[string, unknown, string]>([
    ['no checks', { install: FILE.install }, 'checks needs at least one command'],
    ['an empty list of checks', { ...FILE, checks: [] }, 'checks needs at least one command'],
    ['checks that are no list', { ...FILE, checks: 'pnpm check' }, 'checks needs at least one command'],
    ['an empty check', { ...FILE, checks: [[]] }, 'each check must be a command: a non-empty list of strings'],
    ['a check that is a line', { ...FILE, checks: ['pnpm check'] }, 'each check must be a command'],
    ['no install', { checks: FILE.checks }, 'install must be a command: a non-empty list of strings'],
    ['an empty program', { ...FILE, install: [''] }, 'install must be a command'],
    ['a number in a command', { ...FILE, install: ['pnpm', 1] }, 'install must be a command'],
    ['a NUL in a command', { ...FILE, install: ['a\u0000'] }, 'install must be a command'],
    ['a model that reads as an option', { ...FILE, model: '--help' }, 'model must be a model name'],
    ['a misspelled key', { ...FILE, check: [] }, 'unknown key check'],
    ['a list', [FILE], 'not a JSON object'],
  ])('refuses %s', (_name, value, error) => {
    const result = parse(value)
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.error).toContain(`instance file: ${error}`)
  })

  it('refuses text that is not JSON', () => {
    expect(parseInstanceFile('{')).toEqual({ ok: false, error: 'instance file: not valid JSON' })
  })
})
