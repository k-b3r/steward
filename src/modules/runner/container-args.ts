// Pure podman arguments for the runner's containers (docs/plans/runner.md, Containment). No I/O, no
// environment reads, no clock: the caller passes what it read, and gets the arguments that follow
// `podman` (never the binary itself).
import { posix } from 'node:path'

/** A run is named by its own id (`jobs.run_id`), its job and its instance (ADR 0021). */
type RunIds = {
  /** The instance name: lower-case letters, digits or hyphens, starting with a letter. */
  instance: string
  /** The job's id (our uuid). */
  jobId: string
  /** The id of this run (`jobs.run_id`). */
  runId: string
}

/** The containers one run may start: the network guard, an install, the agent and a check. */
export type ContainerKind = 'guard' | 'install' | 'agent' | 'check'

/** Podman label keys every container of a run carries. A kill names a run by its label. */
export const RUN_LABELS = { instance: 'steward.instance', job: 'steward.job', run: 'steward.run' } as const

/** Where the agent container sees its folders; the host paths are mounted there. */
export const AGENT_PATHS = { work: '/workspace', gitDir: '/gitdir', home: '/home/pi' } as const

/**
 * The two model logins go in by name only (`--env=NAME`): podman reads the value from its own client
 * environment, so no token is ever written into the argument list (ADR 0019).
 */
export const AGENT_LOGIN_ENV = ['ANTHROPIC_OAUTH_TOKEN', 'OPENCODE_API_KEY'] as const

// pnpm's store goes inside `node_modules`, so no `.pnpm-store` lands in the repository and every container of
// a folder uses the same one. Confirmed live 2027-01-02 (pnpm 10.33.3): by default a separate HOME mount puts
// the store at the folder's root, and `pnpm add` with another store than the install's is refused.
const PNPM_STORE_ENV = `--env=npm_config_store_dir=${AGENT_PATHS.work}/node_modules/.pnpm-store`

/** The guard's DNS address: pasta forwards what is sent there. `deploy/guard.nft` accepts port 53 to it only. */
export const GUARD_DNS = '169.254.1.1'

// Decided for every container (docs/plans/runner.md, Limits): this box fits 3 jobs.
const CPUS = 2
const MEMORY_MB = 4096
const PIDS_LIMIT = 1024

const CONTAINER_KINDS: readonly ContainerKind[] = ['guard', 'install', 'agent', 'check']
// Same shape as the old runner's instance name: it goes into container names and labels.
export const INSTANCE_NAME = /^[a-z][a-z0-9-]{0,30}$/
// Ids go into `--name` and `--label`: a leading dash would read as a podman option, and a `=` or a
// space would split a label. Podman takes letters, digits, `.`, `_` and `-`.
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const ID_MAX = 64
const CONTAINER_NAME = /^[a-z0-9][a-z0-9-]*$/
// The image and the Pi model share a shape: a letter or digit first, so neither reads as an option.
const IMAGE_OR_MODEL = /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/
// An absolute path inside the container, safe after `-e`.
const EXTENSION = /^\/[A-Za-z0-9._/-]+$/

export type AgentRunInput = RunIds & {
  /** The image reference, e.g. `localhost/steward-pi:1.12.0`. */
  image: string
  /** Host path of the fresh copy: mounted writable at `/workspace`. */
  copyDir: string
  /** Host path of the git dir, outside the copy: mounted read-only at `/gitdir`. */
  gitDir: string
  /** Host path of this run's Pi home: mounted at `/home/pi`, which is HOME, outside the copy. */
  homeDir: string
  /** Host user id and group id the container runs as, so files it writes in the copy are the host user's. */
  uid: number
  gid: number
  /** Seconds left of the run: podman stops the container at its time limit, also if steward is gone. */
  timeoutSeconds: number
  /** Pi model pattern, e.g. `anthropic/claude-sonnet-5-6`. Comes from the instance file, never the repo. */
  model: string
  /** Path of the extension file inside the container, after `-e`. */
  extension: string
  /** The prompt, last and after `--`, so a leading dash is text. */
  prompt: string
  /** A fix round continues the run's last session with `--continue` (owned by the run's HOME). */
  continuing?: boolean
}

function assertPattern(field: string, value: string, pattern: RegExp, expected: string): void {
  if (!pattern.test(value)) {
    throw new RangeError(`${field} must be ${expected}, got ${JSON.stringify(value)}`)
  }
}

function assertShort(field: string, value: string, max: number): void {
  if (value.length > max) {
    throw new RangeError(`${field} must be at most ${String(max)} characters, got ${String(value.length)}`)
  }
}

function assertId(field: string, value: string): void {
  assertPattern(field, value, ID, 'letters, digits, dots, underscores or hyphens, starting with a letter or digit')
  assertShort(field, value, ID_MAX)
}

function assertName(field: string, value: string): void {
  assertPattern(field, value, CONTAINER_NAME, 'lower-case letters, digits or hyphens, starting with a letter or digit')
}

function assertInstance(field: string, value: string): void {
  assertPattern(field, value, INSTANCE_NAME, 'lower-case letters, digits or hyphens, starting with a letter')
}

/** An absolute path with no colon (podman's volume separator) and no newline or NUL to split the argument. */
export function isMountPath(value: string): boolean {
  return value.startsWith('/') && !/[:\n\r\0]/.test(value)
}

function assertPath(field: string, value: string): void {
  if (!value.startsWith('/')) {
    throw new RangeError(`${field} must be an absolute path, got ${JSON.stringify(value)}`)
  }
  if (!isMountPath(value)) {
    throw new RangeError(`${field} must not contain a colon, newline or NUL, got ${JSON.stringify(value)}`)
  }
}

/** `child` is `parent` itself or inside it, after resolving `.` and `..` steps and trailing slashes. */
function isIn(parent: string, child: string): boolean {
  const clean = (path: string) => posix.normalize(path).replace(/\/+$/, '')
  const root = clean(parent)
  const path = clean(child)
  return path === root || path.startsWith(`${root}/`)
}

/** No mounted folder may be another one or inside it. */
function assertSeparate(mounts: readonly (readonly [string, string])[]): void {
  for (let i = 0; i < mounts.length; i++) {
    for (let j = i + 1; j < mounts.length; j++) {
      const [field, path] = mounts[i]
      const [otherField, other] = mounts[j]
      if (isIn(path, other) || isIn(other, path)) {
        throw new RangeError(
          `${field} and ${otherField} must not overlap, got ${JSON.stringify(path)} and ${JSON.stringify(other)}`,
        )
      }
    }
  }
}

/** A Pi model pattern or image reference: a letter or digit first, so it never reads as an option. */
export const isModel = (value: string): boolean => IMAGE_OR_MODEL.test(value)

/** A command run with no shell: it names a program, and no part holds a NUL. */
export function isCommand(command: readonly string[]): boolean {
  return Boolean(command[0]) && !command.some((part) => part.includes('\0'))
}

function assertImage(image: string): void {
  const expected = 'an image reference that starts with a letter or digit, so it cannot read as a podman option'
  assertPattern('image', image, IMAGE_OR_MODEL, expected)
}

function assertPositiveInteger(field: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${field} must be a positive whole number, got ${String(value)}`)
  }
}

function assertCount(field: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${field} must be a whole number, zero or more, got ${String(value)}`)
  }
}

/**
 * The container name of one run: instance, kind and the run id, so two runs of a job never share a
 * name. Lower-case letters, digits and hyphens only, the shape podman reads as a name and
 * `agentRunArgs` accepts as its guard.
 *
 * Throws `RangeError` when `kind` is not guard, install, agent or check; when `instance` is not 1 to
 * 31 lower-case letters, digits or hyphens starting with a letter; or when `runId` is not 1 to 64
 * lower-case letters, digits or hyphens starting with a letter or digit. The name is at most 112
 * characters.
 */
export function containerName(kind: ContainerKind, ids: { instance: string; runId: string }): string {
  if (!CONTAINER_KINDS.includes(kind)) {
    throw new RangeError(`kind must be one of ${CONTAINER_KINDS.join(', ')}, got ${JSON.stringify(kind)}`)
  }
  assertInstance('instance', ids.instance)
  // The run id is part of the name, so it follows the name's rule: the guard check accepts the result.
  assertName('runId', ids.runId)
  assertShort('runId', ids.runId, ID_MAX)
  // The parts are already bounded, so the longest name is 8 + 31 + 1 + 7 + 1 + 64 = 112 characters.
  return `steward-${ids.instance}-${kind}-${ids.runId}`
}

// Removed when it exits, never pulled during a run, named and labelled so a kill finds it.
function identityFlags(name: string, input: RunIds): string[] {
  return [
    '--rm',
    '--pull=never',
    `--name=${name}`,
    `--label=${RUN_LABELS.instance}=${input.instance}`,
    `--label=${RUN_LABELS.job}=${input.jobId}`,
    `--label=${RUN_LABELS.run}=${input.runId}`,
  ]
}

function limitFlags(timeoutSeconds: number): string[] {
  return [
    `--cpus=${String(CPUS)}`,
    `--memory=${String(MEMORY_MB)}m`,
    `--pids-limit=${String(PIDS_LIMIT)}`,
    `--timeout=${String(timeoutSeconds)}`,
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    // Only the listed variables enter the container. Confirmed live 2027-01-02 (podman 5.7.0): without
    // --http-proxy=false a host http_proxy enters it.
    '--http-proxy=false',
    '--env-host=false',
  ]
}

export type GuardRunInput = RunIds & {
  /** The image reference; it must have `sleep`. */
  image: string
  /** Seconds left of the run: the guard stops by itself then, also if steward is gone. */
  timeoutSeconds: number
}

/**
 * The `podman run` arguments for one run's network guard: detached, it only sleeps and holds the IPv4-only
 * pasta network that the run's other containers join. The runner loads `deploy/guard.nft` into it before
 * anything joins.
 *
 * Throws `RangeError` when `instance`, `runId`, `jobId`, `timeoutSeconds` or `image` break the rules of
 * `agentRunArgs`.
 */
export function guardRunArgs(input: GuardRunInput): string[] {
  const name = containerName('guard', input)
  assertId('jobId', input.jobId)
  assertPositiveInteger('timeoutSeconds', input.timeoutSeconds)
  assertImage(input.image)
  return [
    'run',
    '--detach',
    ...identityFlags(name, input),
    '--userns=keep-id',
    `--network=pasta:-4,--dns-forward,${GUARD_DNS}`,
    `--dns=${GUARD_DNS}`,
    ...limitFlags(input.timeoutSeconds),
    '--entrypoint=sleep',
    input.image,
    'inf',
  ]
}

/**
 * The `podman run` arguments for one run's agent container (docs/plans/runner.md, Containment): joins
 * the guard of this run (`containerName('guard', input)`) for its network and user namespace, runs as
 * the host `uid:gid`, mounts the copy writable at `/workspace`, the git dir read-only at `/gitdir`
 * and HOME at `/home/pi` outside both, sets `GIT_DIR` and `GIT_WORK_TREE`, passes the two logins by
 * name only and no other variable, and starts Pi with the prompt last. Checked live 2027-01-02
 * (podman 5.7.0): the container ran as the host user, wrote the copy, read the read-only git dir and
 * saw no host variable but the ones listed. pnpm's store is the one of `projectRunArgs`, so the agent can add
 * packages to what the install put there.
 *
 * Throws `RangeError` when: `instance` or `runId` break the `containerName` rules; `jobId` is not 1
 * to 64 letters, digits, dots, underscores or hyphens starting with a letter or digit; `uid` or
 * `gid` is not a whole number of 0 or more; `timeoutSeconds` is not a positive whole number;
 * `copyDir`, `gitDir` or `homeDir` is not an absolute path, or holds a colon, newline or NUL; any two
 * of those three folders are equal or one is inside the other, after `.` and `..` steps and trailing
 * slashes; `image` or `model` does not start with a letter or digit or holds a character outside
 * letters, digits and `._/:@-` (so a leading `-` cannot read as an option); `extension` is not an
 * absolute path of letters, digits and `._/-`; or `prompt` is empty or holds a NUL.
 */
export function agentRunArgs(input: AgentRunInput): string[] {
  const name = containerName('agent', input)
  const guard = containerName('guard', input)
  assertId('jobId', input.jobId)
  assertCount('uid', input.uid)
  assertCount('gid', input.gid)
  assertPositiveInteger('timeoutSeconds', input.timeoutSeconds)
  assertPath('copyDir', input.copyDir)
  assertPath('gitDir', input.gitDir)
  assertPath('homeDir', input.homeDir)
  // ADR 0015 rule 2: the three mounts of a run do not overlap, in either direction. A git dir or HOME
  // inside the copy, or a git dir inside HOME, would be writable through the other mount, whatever
  // its own read-only or outside-the-copy mount says.
  assertSeparate([
    ['copyDir', input.copyDir],
    ['gitDir', input.gitDir],
    ['homeDir', input.homeDir],
  ])
  assertImage(input.image)
  assertPattern(
    'model',
    input.model,
    IMAGE_OR_MODEL,
    'a model that starts with a letter or digit, like anthropic/claude-sonnet-5-6, so it cannot read as a Pi option',
  )
  assertPattern('extension', input.extension, EXTENSION, 'an absolute container path like /home/pi/subagent/index.ts')
  if (input.prompt === '' || input.prompt.includes('\0')) {
    throw new RangeError('prompt must be a non-empty string with no NUL')
  }

  return [
    'run',
    ...identityFlags(name, input),
    // Joins the guard's user namespace and network: no rights of its own, open internet without the
    // host's networks (docs/plans/runner.md, test d).
    `--userns=container:${guard}`,
    `--network=container:${guard}`,
    `--user=${String(input.uid)}:${String(input.gid)}`,
    ...limitFlags(input.timeoutSeconds),
    `--volume=${input.copyDir}:${AGENT_PATHS.work}`,
    `--volume=${input.gitDir}:${AGENT_PATHS.gitDir}:ro`,
    `--volume=${input.homeDir}:${AGENT_PATHS.home}`,
    `--workdir=${AGENT_PATHS.work}`,
    `--env=HOME=${AGENT_PATHS.home}`,
    `--env=GIT_DIR=${AGENT_PATHS.gitDir}`,
    `--env=GIT_WORK_TREE=${AGENT_PATHS.work}`,
    PNPM_STORE_ENV,
    ...AGENT_LOGIN_ENV.map((login) => `--env=${login}`),
    input.image,
    'pi',
    '--mode',
    'json',
    '-p',
    '--no-approve',
    ...(input.continuing === true ? ['--continue'] : []),
    '--model',
    input.model,
    '-e',
    input.extension,
    '--',
    input.prompt,
  ]
}

export type ProjectRunInput = RunIds & {
  /** The image reference. */
  image: string
  /** Host path of the folder the command runs in, the copy or a clean export: mounted writable at `/workspace`. */
  folder: string
  /**
   * Host path of HOME, outside `folder`, mounted at `/home/pi`. Never the agent's HOME: a package's script could
   * plant a file there that Pi loads next to the logins. The install and checks of one folder share it: pnpm
   * keeps a pinned version of itself there (confirmed live 2027-01-02: a check with no network and a fresh HOME
   * waited for a download).
   */
  homeDir: string
  uid: number
  gid: number
  /** Seconds left of the run. */
  timeoutSeconds: number
  /** The command from the instance file, never from the repository: run as it is, with no shell. */
  command: readonly string[]
}

/**
 * The `podman run` arguments for one project command (docs/plans/runner.md, Containment). An `install` joins the
 * guard of its run, like the agent: open internet, without this machine and its networks. A `check` has no
 * network. Neither gets a login, a git dir or any variable but HOME, `CI=true` and pnpm's store.
 *
 * Throws `RangeError` when `instance`, `runId`, `jobId`, `uid`, `gid`, `timeoutSeconds` or `image` break the
 * rules of `agentRunArgs`; when `folder` or `homeDir` is not an absolute path, holds a colon, newline or NUL, or
 * one is inside the other; or when `command` is empty, starts with an empty part or holds a NUL.
 */
export function projectRunArgs(kind: 'install' | 'check', input: ProjectRunInput): string[] {
  const name = containerName(kind, input)
  const guard = containerName('guard', input)
  assertId('jobId', input.jobId)
  assertCount('uid', input.uid)
  assertCount('gid', input.gid)
  assertPositiveInteger('timeoutSeconds', input.timeoutSeconds)
  assertPath('folder', input.folder)
  assertPath('homeDir', input.homeDir)
  assertSeparate([
    ['folder', input.folder],
    ['homeDir', input.homeDir],
  ])
  assertImage(input.image)
  if (!isCommand(input.command)) {
    throw new RangeError('command must name a program, with no NUL in any part')
  }
  const network =
    kind === 'install'
      ? [`--userns=container:${guard}`, `--network=container:${guard}`]
      : ['--userns=keep-id', '--network=none']

  return [
    'run',
    ...identityFlags(name, input),
    ...network,
    `--user=${String(input.uid)}:${String(input.gid)}`,
    ...limitFlags(input.timeoutSeconds),
    `--volume=${input.folder}:${AGENT_PATHS.work}`,
    `--volume=${input.homeDir}:${AGENT_PATHS.home}`,
    `--workdir=${AGENT_PATHS.work}`,
    `--env=HOME=${AGENT_PATHS.home}`,
    '--env=CI=true',
    PNPM_STORE_ENV,
    // The command runs as the instance file lists it, whatever entrypoint an image declares.
    '--entrypoint=',
    input.image,
    ...input.command,
  ]
}
