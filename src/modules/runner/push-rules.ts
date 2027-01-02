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

/** `paths`: every file a commit of the diff changes, `/`-separated from the repository root, both sides of a
 * rename. `changed`: does the diff as a whole change any file? `patch`: the text of every commit. */
export type Diff = { paths: readonly string[]; changed: boolean; patch: string }

/**
 * The diff rules. In this order it refuses: a login value in the patch or a path (so no reported path holds
 * one); a path under a root `.github/` or under any `node_modules/` (any letter case, also a file or link of that
 * name), even one a later commit removes; and a diff that changes nothing. Null when the diff is allowed.
 */
export function refuseDiff({ paths, changed, patch }: Diff, logins: readonly string[]): DiffRefusal | null {
  if (diffHoldsLogin([...paths, patch].join('\n'), logins)) return { code: 'login-in-diff' }
  const refused = paths.filter(isProtected)
  if (refused.length > 0) return { code: 'protected-path', paths: refused.slice(0, MAX_REPORTED_PATHS) }
  return changed ? null : { code: 'no-change' }
}
