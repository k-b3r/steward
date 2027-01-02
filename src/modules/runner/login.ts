// The logins of one run's agent container (docs/plans/runner.md, Logins; ADR 0019): a short-lived Claude token
// from steward's own Pi login and the OpenCode Go key stored beside it. The host's `pi` reads and refreshes that
// login; this file never opens it. Nothing pi wrote is logged or put in an error: its stderr is discarded, and
// its stdout is only ever taken as a login.
import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { AgentOutcome } from './agent-result'
import type { AGENT_LOGIN_ENV } from './container-args'

/** Minutes the Claude token must still be valid: a run takes 60 at most (docs/plans/runner.md, Limits). */
const MIN_TOKEN_MINUTES = 70
/** Time limit of one `pi` call. Pi 1.12.0 gives up by itself long before. */
const PI_TIMEOUT_MS = 60_000
/** The longest output taken as a login. */
const MAX_LOGIN_CHARS = 16 * 1024
/** A login is one word of printable ASCII. */
const ONE_WORD = /^[!-~]+$/

/** The `pi auth` command that prints each login. */
const LOGINS = [
  {
    env: 'ANTHROPIC_OAUTH_TOKEN',
    provider: 'anthropic',
    command: ['print-bearer-token', '--provider', 'anthropic', '--min-expiry', `${String(MIN_TOKEN_MINUTES)}m`],
  },
  { env: 'OPENCODE_API_KEY', provider: 'opencode-go', command: ['print-api-key', '--provider', 'opencode-go'] },
] as const

/** @public The logins under the names `agentRunArgs` passes on. Secret: never log or store them. */
export type AgentLogins = Record<(typeof AGENT_LOGIN_ENV)[number], string>

/**
 * `PATH` finds `pi` and `node`. `piDir`: the absolute path of steward's own Pi dir, never the owner's
 * `~/.pi/agent`. `timeoutMs` is the limit of each `pi` call, 60 s by default.
 */
export type LoginDeps = { PATH: string; piDir: string; timeoutMs?: number }

/** `outcome` is what the run answers instead. `detail` is fixed words for the log. */
export type LoginResult = { ok: true; logins: AgentLogins } | { ok: false; outcome: AgentOutcome; detail: string }

type PiAnswer = { ok: true; login: string } | { ok: false; problem: string }

/** One `pi auth` command on steward's Pi dir: the login it printed, or fixed words for why there is none. */
function askPi(deps: LoginDeps, command: readonly string[]): Promise<PiAnswer> {
  return new Promise<PiAnswer>((resolve) => {
    // Made before pi starts: a bad limit must not leave a pi running with none.
    const expired = AbortSignal.timeout(deps.timeoutMs ?? PI_TIMEOUT_MS)
    // Nothing else of this process. HOME and the variable too, so no path leads pi to the owner's login.
    const env = { PATH: deps.PATH, HOME: deps.piDir, PI_CODING_AGENT_DIR: deps.piDir }
    const args = ['--agent-dir', deps.piDir, 'auth', ...command]
    // Its own process group, so a Ctrl-C on steward does not cut off a token refresh.
    const child = spawn('pi', args, { env, cwd: '/', detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
    let stdout = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length <= MAX_LOGIN_CHARS) stdout += chunk
    })
    const kill = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
      } catch {
        // The group has already ended.
      }
      child.stdout.destroy()
    }
    expired.addEventListener('abort', kill, { once: true })
    const end = (answer: PiAnswer) => {
      expired.removeEventListener('abort', kill)
      resolve(answer)
    }
    child.on('error', (error: NodeJS.ErrnoException) => end({ ok: false, problem: error.code ?? 'failed to start' }))
    child.on('close', (code) => {
      const login = stdout.trim()
      if (expired.aborted) return end({ ok: false, problem: 'timed out' })
      if (code !== 0) return end({ ok: false, problem: `exit ${String(code ?? 'signal')}` })
      if (login.length > MAX_LOGIN_CHARS || !ONE_WORD.test(login)) {
        return end({ ok: false, problem: 'no login in its output' })
      }
      end({ ok: true, login })
    })
    // The thrown error is not kept: it may quote what was passed.
  }).catch(() => ({ ok: false, problem: 'failed to start' }))
}

/**
 * The logins of one run, both from steward's Pi dir: a Claude token good for 70 more minutes (Pi refreshes it
 * when needed) and the OpenCode Go key. A login that cannot be had is not the job's fault: the outcome is a
 * `pause` for `login`. Throws when `piDir` is not an absolute path, before starting anything.
 *
 * `signal` never kills `pi`: it may be saving a new refresh token, and the old one may be dead by then. The
 * call ends once `pi` has, and hands out no login.
 */
export async function fetchLogins(deps: LoginDeps, signal?: AbortSignal): Promise<LoginResult> {
  // A relative or empty dir could send pi to another login.
  if (!isAbsolute(deps.piDir)) throw new Error("steward's Pi dir must be an absolute path")
  const logins: AgentLogins = { ANTHROPIC_OAUTH_TOKEN: '', OPENCODE_API_KEY: '' }
  for (const { env, provider, command } of LOGINS) {
    if (signal?.aborted) break
    const answer = await askPi(deps, command)
    if (signal?.aborted) break
    if (!answer.ok) {
      return { ok: false, outcome: { status: 'pause', reason: 'login' }, detail: `${provider}: ${answer.problem}` }
    }
    logins[env] = answer.login
  }
  if (signal?.aborted) {
    const outcome: AgentOutcome = { status: 'failed', failure: { kind: 'infra', reason: 'aborted' } }
    return { ok: false, outcome, detail: 'aborted' }
  }
  return { ok: true, logins }
}

/** The same file or folder, symlinks followed. False when either is not there. Reads no content. */
function isSameFile(a: string, b: string): boolean {
  const [x, y] = [a, b].map((path) => statSync(path, { throwIfNoEntry: false }))
  return x !== undefined && y !== undefined && x.dev === y.dev && x.ino === y.ino
}

/**
 * Why `piDir` may not be steward's login dir, or null. Steward's login must be one of its own, so it can be
 * revoked alone (ADR 0019): the dir must be there, and neither it nor its `auth.json` may be one of the
 * owner's own Pi dirs (`ownerDirs`, such as `~/.pi/agent`; empty ones ignored), symlinks followed (issue #157).
 * The entry point passes the dirs, as this module reads no environment. Opens no file.
 */
export function ownerLoginProblem(piDir: string, ownerDirs: readonly string[]): string | null {
  if (!statSync(piDir, { throwIfNoEntry: false })?.isDirectory()) return 'STEWARD_PI_DIR is not a folder'
  const owned = ownerDirs.some(
    (dir) => dir !== '' && (isSameFile(piDir, dir) || isSameFile(join(piDir, 'auth.json'), join(dir, 'auth.json'))),
  )
  return owned ? 'STEWARD_PI_DIR is your own Pi login: give steward its own (docs/book/working-on-steward.md)' : null
}
