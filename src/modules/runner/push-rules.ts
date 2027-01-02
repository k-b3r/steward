/** A root folder a run never changes: its workflows run in CI with the repository's secrets (ADR 0015). */
const PROTECTED_ROOT = '.github'
/** A folder refused at any depth: installed packages are not the agent's work. */
const PROTECTED_ANYWHERE = 'node_modules'
/** The most refused paths reported: a committed `node_modules` holds thousands. */
const MAX_REPORTED_PATHS = 20

/** Why a diff is refused (docs/plans/runner.md, "Refused diffs"). */
export type DiffRefusal =
  { code: 'no-change' } | { code: 'protected-path'; paths: string[] } | { code: 'login-in-diff' }

/**
 * Does the text hold any login value? Steward refuses to push such a diff. Exact value, letter case included;
 * an empty login value is ignored, so an unset login never refuses every diff. Stops accidents only.
 */
export function diffHoldsLogin(diffText: string, logins: readonly string[]): boolean {
  return logins.some((login) => login !== '' && diffText.includes(login))
}

function isProtected(path: string): boolean {
  const parts = path.toLowerCase().split('/')
  return parts[0] === PROTECTED_ROOT || parts.includes(PROTECTED_ANYWHERE)
}

/**
 * The diff rules. `paths` are the files the diff changes (both sides of a rename, `/`-separated from the
 * repository root) and `patch` is its text. In this order it refuses: a login value in the patch or a path (so
 * no reported path holds one), no changed path, and a path under a root `.github/` or under any `node_modules/`
 * (any letter case, also a file or link of that name). Null when the diff is allowed.
 */
export function refuseDiff(paths: readonly string[], patch: string, logins: readonly string[]): DiffRefusal | null {
  if (diffHoldsLogin([...paths, patch].join('\n'), logins)) return { code: 'login-in-diff' }
  if (paths.length === 0) return { code: 'no-change' }
  const refused = paths.filter(isProtected)
  return refused.length > 0 ? { code: 'protected-path', paths: refused.slice(0, MAX_REPORTED_PATHS) } : null
}
