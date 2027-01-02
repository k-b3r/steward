// The project commands of a run (docs/plans/runner.md, "Dependencies" and "Checks"). They come from the instance
// file, never from the repository, and no container here gets a login (ADR 0019).
import { mkdirSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { projectRunArgs } from './container-args'
import type { Containers, RunRef } from './containers'
import { dotGitError, exportHead, isWithin, type HostGitDeps, type HostGitError, type RunCopy } from './host-git'

/** The most characters of each output stream kept: they go into the fix round's prompt, one argument of at most 128 KiB. */
const OUTPUT_CHARS = 12_000

/** The instance file's commands, each an argument list run as it is, with no shell. */
export type ProjectCommands = { install: readonly string[]; checks: readonly (readonly string[])[] }

export type ProjectDeps = {
  git: HostGitDeps
  containers: Pick<Containers, 'run'>
  instance: string
  image: string
  /** The host user the containers run as. */
  uid: number
  gid: number
  /** The time in ms. */
  now: () => number
}

export type ProjectStep = {
  run: RunRef
  copy: RunCopy
  /** A new folder for this step alone, outside the copy's folder and git dir, for its HOME and export. The caller deletes it. */
  dir: string
  /** When the run's time is up, in ms as `now` counts. */
  deadline: number
  signal?: AbortSignal
}

/** @public `output`: the end of stdout, then of stderr. `exitCode` is null when the command was not started or was killed. */
export type CommandFailure = {
  code: 'command-failed'
  step: 'install' | 'check'
  command: readonly string[]
  exitCode: number | null
  timedOut: boolean
  aborted: boolean
  output: string
}

export type ProjectResult = { ok: true } | { ok: false; error: CommandFailure | HostGitError }

type Command = { kind: 'install' | 'check'; folder: string; command: readonly string[] }

/** One command in its own container, given the time left. */
async function runCommand(
  deps: ProjectDeps,
  step: ProjectStep,
  { kind, folder, command }: Command,
): Promise<ProjectResult> {
  const failure = { code: 'command-failed' as const, step: kind, command }
  const timeoutSeconds = Math.floor((step.deadline - deps.now()) / 1000)
  if (timeoutSeconds < 1) {
    return { ok: false, error: { ...failure, exitCode: null, timedOut: true, aborted: false, output: '' } }
  }
  const args = projectRunArgs(kind, {
    instance: deps.instance,
    jobId: step.run.jobId,
    runId: step.run.runId,
    image: deps.image,
    folder,
    homeDir: join(step.dir, 'home'),
    uid: deps.uid,
    gid: deps.gid,
    timeoutSeconds,
    command,
  })
  const { exitCode, stdout, stderr, timedOut, aborted } = await deps.containers.run(step.run, args, {
    signal: step.signal,
  })
  if (exitCode === 0 && !timedOut && !aborted) return { ok: true }
  const output = [stdout, stderr].map((text) => text.slice(-OUTPUT_CHARS)).join('\n')
  return { ok: false, error: { ...failure, exitCode, timedOut, aborted, output } }
}

/** Makes the step's folder and HOME. Throws, making nothing, when it is relative or in the copy, or exists. */
function makeStepDir({ dir, copy }: ProjectStep): void {
  if (!isAbsolute(dir)) throw new Error('the step folder must be an absolute path')
  if ([copy.folder, copy.gitDir].some((own) => isWithin(resolve(own), resolve(dir)))) {
    throw new Error('the step folder must be outside the agent folder and the git dir')
  }
  mkdirSync(dir)
  mkdirSync(join(dir, 'home'))
}

/**
 * The first install, on the agent's copy, before the agent: network through the run's guard, no login. The guard
 * must be started. Then the `.git` check (ADR 0015 rule 3). Rejects as `containers.run` and `projectRunArgs` do
 * (such as for an empty command), and when the step's folder is relative, in the copy or its git dir, or exists.
 */
export async function installCopy(
  deps: ProjectDeps,
  step: ProjectStep,
  command: ProjectCommands['install'],
): Promise<ProjectResult> {
  makeStepDir(step)
  const installed = await runCommand(deps, step, { kind: 'install', folder: step.copy.folder, command })
  const dotGit = dotGitError(step.copy.folder)
  return dotGit ? { ok: false, error: dotGit } : installed
}

/**
 * Checks the commit at HEAD: exports it into the step's folder, installs it (network through the run's guard,
 * which must be started), then runs each check in a new container with no network. The agent's `node_modules` and
 * uncommitted files do not count, and no container gets a login. Stops at the first failure. With no checks, a
 * passing install passes. Rejects as `installCopy` does.
 */
export async function checkHead(
  deps: ProjectDeps,
  step: ProjectStep,
  commands: ProjectCommands,
): Promise<ProjectResult> {
  makeStepDir(step)
  const folder = join(step.dir, 'src')
  const exported = await exportHead(deps.git, step.copy, folder, step.signal)
  if (!exported.ok) return exported
  let result = await runCommand(deps, step, { kind: 'install', folder, command: commands.install })
  for (const command of commands.checks) {
    if (!result.ok) break
    result = await runCommand(deps, step, { kind: 'check', folder, command })
  }
  return result
}
