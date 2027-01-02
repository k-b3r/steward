// The containers of the runs (docs/plans/runner.md, Containment and "Crash, stop, cancel, restart"): the
// network guard, running a container behind it, and removal by label. One per worker process.
import { containerName, guardRunArgs, RUN_LABELS, type AGENT_LOGIN_ENV } from './container-args'
import type { Podman } from './podman-cli'
import type { AgentKiller } from './types'

/** Time limit of one short podman call (start the guard, load the rules, list, remove). */
const COMMAND_TIMEOUT_MS = 30_000
/** How long the client of a container may go on after the container's own time limit. */
const CLIENT_GRACE_MS = 30_000
/**
 * How much before its limit podman may end a container: its timer counts in whole seconds. Seen in CI
 * 2027-01-02 (podman 4.9.3): a `--timeout=3` container ended under 3 s after its client started.
 */
const EARLY_TIMEOUT_MS = 1_000
/**
 * Podman's own `--timeout` ends the container with this ordinary exit code, not a signal (confirmed live
 * 2027-01-02, podman 5.7.0).
 */
const TIMEOUT_EXIT_CODE = 255
/** Rounds of removal before it counts as failed. A guard is only removed after the containers that joined it. */
const REMOVE_ROUNDS = 3
/** Podman options a container may carry before its image, which take no value. */
const BOOLEAN_RUN_OPTIONS = new Set(['--rm'])
/** Podman options a container may carry before its image, in `--name=value` form. */
const VALUE_RUN_OPTIONS = new Set([
  '--pull',
  '--name',
  '--label',
  '--userns',
  '--network',
  '--user',
  '--cpus',
  '--memory',
  '--pids-limit',
  '--timeout',
  '--cap-drop',
  '--security-opt',
  '--http-proxy',
  '--env-host',
  '--volume',
  '--workdir',
  '--env',
  '--entrypoint',
])

export type ContainerDeps = {
  podman: Podman
  /** Names this steward's containers. Another instance's containers are never removed. */
  instance: string
  /** The image of the guard. */
  image: string
  /** The content of `deploy/guard.nft`. */
  guardRules: string
  /** The time in ms. */
  now: () => number
}

/** @public */
export type RunRef = { jobId: string; runId: string }

/** @public `logins`: read by the podman client for `--env=NAME`, and given to no other call. */
export type RunOptions = { logins?: Partial<Record<(typeof AGENT_LOGIN_ENV)[number], string>>; signal?: AbortSignal }

/** @public `timedOut`: the time limit ended it. `aborted`: the signal or a kill did. */
export type ContainerResult = {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  aborted: boolean
}

export type Containers = {
  /**
   * Starts the run's network guard and loads the rules into it. Call it once per run. Rejects when that
   * fails or is stopped, and removes the guard: no container can then join it.
   */
  startGuard: (run: RunRef, timeoutSeconds: number, signal?: AbortSignal) => Promise<void>
  /**
   * `podman <args>` for one container of the run, until it ends. Rejects, starting nothing, unless the args
   * carry this instance's and run's labels, a `--timeout`, and either `--network=none` or the run's guard
   * with its rules loaded. On abort, or when the client was killed or outlived the limit, removes all of
   * the run's containers, and rejects if that is not confirmed.
   */
  run: (run: RunRef, args: string[], options?: RunOptions) => Promise<ContainerResult>
  /**
   * Removes the containers of the run the job names, and no others. Nothing of that run starts here
   * afterwards. Resolves only once none is left, and rejects when it cannot tell.
   */
  kill: AgentKiller
  /**
   * Removes every run container of this instance, as `kill` does. Only for the worker's start, before it
   * takes a job: what is there then was left by a worker that is gone.
   */
  removeLeftovers: () => Promise<void>
}

/** The ids in `podman ps --format=json` output that carry this instance's label and the run's, checked here. */
function ownedIds(stdout: string, instance: string, runId: string | undefined): string[] {
  const listed: unknown = JSON.parse(stdout)
  if (!Array.isArray(listed)) throw new Error('podman ps gave no list')
  return listed.flatMap((entry) => {
    const { Id, Labels } = entry as { Id?: unknown; Labels?: Record<string, unknown> | null }
    if (typeof Id !== 'string') throw new Error('podman ps gave a container with no id')
    const run = Labels?.[RUN_LABELS.run]
    const mine = Labels?.[RUN_LABELS.instance] === instance && typeof run === 'string'
    return mine && (runId === undefined || run === runId) ? [Id] : []
  })
}

type Work = { stop: AbortController; done: Promise<unknown> }

/**
 * Containers of one worker process: make one object and keep it for that process's life, so `kill` stops
 * what this object is starting. `deps.instance` must follow `containerName`'s rules (1 to 31 lower-case
 * letters, digits or hyphens, starting with a letter).
 */
export function makeContainers(deps: ContainerDeps): Containers {
  /** What is starting or running here, by run id. */
  const active = new Map<string, Set<Work>>()
  /** The runs whose guard has its rules. */
  const guarded = new Set<string>()
  const killed = new Set<string>()

  const guardOf = (runId: string) => containerName('guard', { instance: deps.instance, runId })

  async function command(args: string[], input?: string): Promise<string> {
    const result = await deps.podman(args, { input, timeoutMs: COMMAND_TIMEOUT_MS })
    if (result.code === 0) return result.stdout
    const why = result.stderr.trim().slice(0, 300)
    throw new Error(`podman ${args[0] ?? ''} failed (${String(result.code ?? 'killed')}): ${why}`)
  }

  /** Resolves only once no container of the run (or of any run of the instance) is left. */
  async function remove(runId?: string): Promise<void> {
    const run = runId === undefined ? RUN_LABELS.run : `${RUN_LABELS.run}=${runId}`
    const filters = [`--filter=label=${RUN_LABELS.instance}=${deps.instance}`, `--filter=label=${run}`]
    for (let round = 0; ; round++) {
      const ids = ownedIds(await command(['ps', '--all', '--format=json', ...filters]), deps.instance, runId)
      if (ids.length === 0) return
      if (round === REMOVE_ROUNDS) throw new Error(`${String(ids.length)} container(s) could not be removed`)
      // The next list decides, not this exit code: a guard is refused while another container still joins it.
      await deps.podman(['rm', '--force', '--time=0', '--ignore', ...ids], { timeoutMs: COMMAND_TIMEOUT_MS })
    }
  }

  /** Runs `work` for a run that was not killed, and lets `kill` abort it and wait for it. */
  function track<T>(runId: string, signal: AbortSignal | undefined, work: (stop: AbortSignal) => Promise<T>) {
    if (killed.has(runId)) return Promise.reject(new Error(`run ${runId} was killed, nothing starts for it`))
    const stop = new AbortController()
    const done = work(signal ? AbortSignal.any([signal, stop.signal]) : stop.signal)
    const entry = { stop, done }
    const entries = active.get(runId) ?? new Set<Work>()
    active.set(runId, entries.add(entry))
    return done.finally(() => {
      entries.delete(entry)
      if (entries.size === 0) active.delete(runId)
    })
  }

  /** Refuses a container a kill cannot find or that can reach the host's networks. Returns its time limit in seconds. */
  function checkRunArgs(runId: string, args: string[]): number {
    if (args[0] !== 'run') throw new Error('a container must be a `run` with the labels of this instance and run')
    // Podman's own options end at the image, the first token that is not a flag: a container's command
    // arguments must not stand in for an option, and every option must have a form this code knows.
    const end = args.findIndex((arg, at) => at > 0 && !arg.startsWith('-'))
    const flags = end === -1 ? args : args.slice(0, end)
    for (const flag of flags.slice(1)) {
      const option = /^(--[a-z][a-z0-9-]*)=/.exec(flag)?.[1]
      if (!BOOLEAN_RUN_OPTIONS.has(flag) && (option === undefined || !VALUE_RUN_OPTIONS.has(option))) {
        throw new Error('a container may only carry known podman options')
      }
    }
    const onlyLabel = (key: string, value: string) => {
      const name = `--label=${key}`
      const given = flags.filter((flag) => flag === name || flag.startsWith(`${name}=`))
      return given.length === 1 && given[0] === `${name}=${value}`
    }
    if (!onlyLabel(RUN_LABELS.instance, deps.instance) || !onlyLabel(RUN_LABELS.run, runId)) {
      throw new Error('a container must be a `run` with the labels of this instance and run')
    }
    const networks = flags.filter((flag) => /^--net(work)?(=|$)/.test(flag))
    const joined = guarded.has(runId) && networks[0] === `--network=container:${guardOf(runId)}`
    if (networks.length !== 1 || !(joined || networks[0] === '--network=none')) {
      throw new Error('a container needs no network, or the guard of its run with its rules loaded')
    }
    const limits = flags.filter((flag) => flag.startsWith('--timeout='))
    const timeout = limits.length === 1 ? /^--timeout=([1-9]\d*)$/.exec(limits[0])?.[1] : undefined
    if (timeout === undefined) throw new Error('a container needs a time limit')
    return Number(timeout)
  }

  return {
    startGuard: (run, timeoutSeconds, signal) =>
      track(run.runId, signal, async (stop) => {
        const args = guardRunArgs({ ...run, instance: deps.instance, image: deps.image, timeoutSeconds })
        // The short calls are not cut off half way: a stop is seen between them.
        const unlessStopped = () => {
          if (stop.aborted) throw new Error('stopped while the network guard started')
        }
        const step = (call: string[], input?: string) => {
          unlessStopped()
          return command(call, input)
        }
        try {
          await step(args)
          const pid = (await step(['inspect', '--format={{.State.Pid}}', guardOf(run.runId)])).trim()
          if (!/^[1-9]\d*$/.test(pid)) throw new Error('the network guard is not running')
          // Into the guard's network namespace only: rootless podman cannot change the host's rules.
          await step(['unshare', 'nsenter', '-t', pid, '-n', 'nft', '-f', '-'], deps.guardRules)
          unlessStopped()
          guarded.add(run.runId)
        } catch (error) {
          guarded.delete(run.runId)
          await remove(run.runId).catch((left: unknown) => {
            throw new AggregateError([error, left], 'the network guard failed and may still be there')
          })
          throw error
        }
      }),

    run: (run, args, options = {}) =>
      track(run.runId, options.signal, async (stop) => {
        const seconds = checkRunArgs(run.runId, args)
        const started = deps.now()
        const timeoutMs = seconds * 1000 + CLIENT_GRACE_MS
        const result = await deps.podman(args, { env: options.logins, timeoutMs, signal: stop })
        const ended = deps.now()
        const aborted = stop.aborted
        // A client that did not end by itself leaves its container running (confirmed live 2027-01-02).
        if (aborted || result.timedOut || result.code === null) {
          guarded.delete(run.runId)
          await remove(run.runId)
        }
        const overTime = result.code === TIMEOUT_EXIT_CODE && ended - started >= seconds * 1000 - EARLY_TIMEOUT_MS
        const { code: exitCode, stdout, stderr } = result
        return { exitCode, stdout, stderr, timedOut: result.timedOut || (!aborted && overTime), aborted }
      }),

    kill: async (job) => {
      const { runId } = job
      // A job from before run ids has started no container.
      if (!runId) return
      guardOf(runId) // throws for an id that cannot be one run's
      killed.add(runId)
      guarded.delete(runId)
      // Wait for this process's own clients first, so none creates a container after the list below.
      const work = [...(active.get(runId) ?? [])]
      for (const { stop } of work) stop.abort()
      await Promise.allSettled(work.map(({ done }) => done))
      await remove(runId)
    },

    removeLeftovers: () => remove(),
  }
}
