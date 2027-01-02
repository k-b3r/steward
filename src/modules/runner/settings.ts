// The settings of the real runner (docs/plans/runner.md, "Storage and code"): the environment names, and the
// instance file that holds the project's commands and the model. Pure: the entry point reads both.
import type { ProjectCommands } from './checks'
import { INSTANCE_NAME, isCommand, isModel, isMountPath } from './container-args'

/** The main agent's model when the instance file names none. Sub-agents' models are in `deploy/pi-agent/`. */
export const DEFAULT_MODEL = 'anthropic/claude-sonnet-5-6'
const FILE_KEYS = new Set(['install', 'checks', 'model'])

/** Environment variables by name, as the entry point reads them. */
type Env = Readonly<Record<string, string | undefined>>

/** @public Where the real runner keeps its things. Every path is absolute. */
export type RunnerSettings = { instance: string; runsDir: string; piDir: string; instanceFile: string }

/** `settings` is null for the fake runner. `error` names the settings at fault and never their values. */
export type RunnerSettingsResult = { ok: true; settings: RunnerSettings | null } | { ok: false; error: string }

/**
 * Reads the runner settings from `env`. `RUNNER` is `fake` when unset or empty, or `agent`; anything else is
 * refused, so a typo never runs the fake in silence. With `fake` no other setting is read.
 *
 * Required with `agent`: `STEWARD_INSTANCE` (1 to 31 lower-case letters, digits or hyphens, starting with a
 * letter; two stewards on one machine need different names), `RUNS_DIR`, `STEWARD_PI_DIR` (steward's own Pi
 * login) and `STEWARD_INSTANCE_FILE`, each an absolute path with no colon. An empty value counts as not set.
 */
export function parseRunnerSettings(env: Env): RunnerSettingsResult {
  const runner = env.RUNNER ?? ''
  if (runner === '' || runner === 'fake') return { ok: true, settings: null }
  if (runner !== 'agent') return { ok: false, error: 'RUNNER must be fake or agent' }
  const problems: string[] = []
  const required = (name: string, valid: (value: string) => boolean, rule: string) => {
    const value = env[name] ?? ''
    if (value === '') problems.push(`${name} is not set`)
    else if (!valid(value)) problems.push(`${name} must be ${rule}`)
    return value
  }
  const path = (name: string) => required(name, isMountPath, 'an absolute path with no colon')
  const settings: RunnerSettings = {
    instance: required(
      'STEWARD_INSTANCE',
      (value) => INSTANCE_NAME.test(value),
      '1 to 31 lower-case letters, digits or hyphens, starting with a letter',
    ),
    runsDir: path('RUNS_DIR'),
    piDir: path('STEWARD_PI_DIR'),
    instanceFile: path('STEWARD_INSTANCE_FILE'),
  }
  return problems.length > 0 ? { ok: false, error: problems.join('; ') } : { ok: true, settings }
}

/** @public What the instance file says: the commands of a run, and the main agent's model. */
export type InstanceFile = { commands: ProjectCommands; model: string }

export type InstanceFileResult = { ok: true; file: InstanceFile } | { ok: false; error: string }

const isArguments = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((part) => typeof part === 'string') && isCommand(value as string[])

/**
 * Reads the instance file, JSON: `{ "install": [...], "checks": [[...], ...], "model": "..." }`. Each command
 * is a non-empty list of arguments, run as it is with no shell. `checks` needs at least one command: without
 * one every diff would pass. `model` is optional (`DEFAULT_MODEL`). Any other key is refused, so a typo is
 * not read as a missing setting.
 */
export function parseInstanceFile(text: string): InstanceFileResult {
  const fail = (error: string) => ({ ok: false as const, error: `instance file: ${error}` })
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return fail('not valid JSON')
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return fail('not a JSON object')
  const unknown = Object.keys(json).filter((key) => !FILE_KEYS.has(key))
  if (unknown.length > 0) return fail(`unknown key ${unknown.join(', ')}`)
  const { install, checks, model = DEFAULT_MODEL } = json as Record<string, unknown>
  if (!isArguments(install)) return fail('install must be a command: a non-empty list of strings')
  if (!Array.isArray(checks) || checks.length === 0) return fail('checks needs at least one command')
  if (!checks.every(isArguments)) return fail('each check must be a command: a non-empty list of strings')
  if (typeof model !== 'string' || !isModel(model)) return fail('model must be a model name')
  return { ok: true, file: { commands: { install, checks }, model } }
}
