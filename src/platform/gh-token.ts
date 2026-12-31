import { execFile, type ExecFileException } from 'node:child_process'
import { promisify } from 'node:util'

/** A `gh` that does not answer, such as one waiting for a keyring, is killed after this long. */
const TIMEOUT_MS = 10_000

/** `error` carries an exit or error code only, never the account or anything `gh` printed. */
export type GhToken = { ok: true; token: string } | { ok: false; error: string }

const run = promisify(execFile)

function reasonOf({ code, killed }: ExecFileException): string {
  if (typeof code === 'number') return `exit ${code}`
  if (typeof code === 'string') return code
  return killed ? 'timed out' : 'killed'
}

/**
 * The token that `gh` holds for `account` on github.com, whichever account is active. `account` is
 * one argument of the call: no shell is involved. With the account named, `gh` ignores `GH_TOKEN`
 * (checked with gh 2.108.0, 2026-12-31). The token is only returned, never logged. An aborted
 * `signal` ends the call.
 */
export async function readGhToken(account: string, signal?: AbortSignal): Promise<GhToken> {
  let stdout: string
  try {
    const args = ['auth', 'token', '--hostname', 'github.com', '--user', account]
    ;({ stdout } = await run('gh', args, { signal, timeout: TIMEOUT_MS }))
  } catch (error) {
    return { ok: false, error: `gh auth token failed (${reasonOf(error as ExecFileException)})` }
  }
  const token = stdout.trim()
  return /^\S+$/.test(token) ? { ok: true, token } : { ok: false, error: 'gh auth token printed no token' }
}
