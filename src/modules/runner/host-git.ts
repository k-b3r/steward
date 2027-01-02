import { execFile, type ExecFileException } from 'node:child_process'
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { agentCommitMessage, hasJobMarker, saysChecksFailed } from './commit-message'
import { findDotGit } from './find-dot-git'
import { refuseDiff, type DiffRefusal } from './push-rules'

// ADR 0015: every call names `--git-dir` and `--work-tree`, builds its own env (no inherited GIT_*, no global or
// system config), runs outside the agent's folder, and has a time limit.

const run = promisify(execFile)

/** Time limits for one git call in ms: local ones, and ones to the remote (clone, ls-remote, push). */
const LOCAL_TIMEOUT_MS = 60_000
const REMOTE_TIMEOUT_MS = 300_000
/** The most text the diff rules read. A bigger diff is refused rather than skipped. */
const MAX_DIFF_BYTES = 64 * 1024 * 1024
const SHA_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/
/** A branch name safe as one refspec. A ticket key is external data, so it is checked. */
const BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/
/** GitHub's git over https takes the token as a basic auth header, scoped to github.com. */
const GITHUB_AUTH_KEY = 'http.https://github.com/.extraheader'

/** The `PATH` that finds `git`: nothing else is inherited. Time limits in ms default to the constants above. */
export type HostGitDeps = { PATH: string; localTimeoutMs?: number; remoteTimeoutMs?: number }

/** One run's copy: the agent's folder (no `.git`), the git dir outside it, the claim branch, the claim's tip. */
export type RunCopy = { folder: string; gitDir: string; branch: string; base: string }

/** @public Who the commits steward makes are from. */
export type CommitAuthor = { name: string; email: string }

/** @public Why host git stopped. `dot-git`, the diff refusals, `no-marker`, `branch-gone` and `bad-branch` are refusals; `git-failed` is a failed command (`detail` is fixed words, never git's output). */
export type HostGitError =
  | { code: 'dot-git'; paths: string[] }
  | DiffRefusal
  | { code: 'no-marker' }
  | { code: 'branch-gone' }
  | { code: 'bad-branch' }
  | { code: 'git-failed'; operation: string; detail: string }

/** `source`: URL or path; `folder`, `gitDir` (outside `folder`): made for the run; `token`: for github.com, on the command only. */
export type CloneOptions = {
  source: string
  branch: string
  folder: string
  gitDir: string
  token?: string
  signal?: AbortSignal
}
export type CloneResult = { ok: true; copy: RunCopy } | { ok: false; error: HostGitError }

/** `subject`: trimmed, first letter lowercased; `checksFailed`: adds `steward-checks: failed` above the marker. */
export type CommitOptions = {
  subject: string
  jobId: string
  checksFailed: boolean
  author: CommitAuthor
  signal?: AbortSignal
}

/** `commit` is the new commit, or null when the agent changed nothing (ignored files do not count). */
export type CommitResult = { ok: true; commit: string | null } | { ok: false; error: HostGitError }

/** `logins`: values never pushed, empty ones ignored; `token`: for github.com, on the command only. */
export type PushOptions = { jobId: string; logins: readonly string[]; token?: string; signal?: AbortSignal }

/** `logins`: values that must not appear in the diff. */
export type DiffOptions = { logins: readonly string[]; signal?: AbortSignal }

/** `commit` is the one written out. */
export type ExportResult = { ok: true; commit: string } | { ok: false; error: HostGitError }

/** `pushed` is false when the remote branch is already at HEAD (compared with the remote, not a local ref). */
export type PushResult = { ok: true; pushed: boolean; commit: string } | { ok: false; error: HostGitError }

type GitRun = { ok: true; stdout: string } | { ok: false; detail: string }

type ExecOptions = {
  timeout: number
  signal?: AbortSignal
  token?: string
  author?: CommitAuthor
  maxBuffer?: number
  /** A git index file of its own, so the copy's index is left as it is. */
  index?: string
}

function authEnv(token: string | undefined): Record<string, string> {
  if (!token) return {}
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64')
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: GITHUB_AUTH_KEY,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
  }
}

/** The env is built from scratch: no inherited GIT_* variable reaches git, and no global or system config. */
async function execGit(deps: HostGitDeps, args: string[], cwd: string, options: ExecOptions): Promise<GitRun> {
  const env: Record<string, string> = {
    PATH: deps.PATH,
    HOME: cwd,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    ...authEnv(options.token),
  }
  if (options.index) env.GIT_INDEX_FILE = options.index
  if (options.author) {
    const { name, email } = options.author
    env.GIT_AUTHOR_NAME = name
    env.GIT_AUTHOR_EMAIL = email
    env.GIT_COMMITTER_NAME = name
    env.GIT_COMMITTER_EMAIL = email
  }
  try {
    const { stdout } = await run('git', args, {
      cwd,
      env,
      encoding: 'utf8',
      timeout: options.timeout,
      killSignal: 'SIGKILL',
      maxBuffer: options.maxBuffer,
      signal: options.signal,
    })
    return { ok: true, stdout }
  } catch (error) {
    return { ok: false, detail: detailOf(error) }
  }
}

function detailOf(error: unknown): string {
  const { name, code, killed } = error as Partial<ExecFileException> & { name?: string }
  if (name === 'AbortError') return 'cancelled'
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'output too large'
  if (typeof code === 'number') return `exit ${code}`
  if (typeof code === 'string') return code
  return killed === true ? 'timed out' : 'killed'
}

/** One host git command with the explicit git dir and work tree, run outside the agent's folder. */
const hostGit = (deps: HostGitDeps, copy: Pick<RunCopy, 'folder' | 'gitDir'>, args: string[], options: ExecOptions) =>
  execGit(deps, [`--git-dir=${copy.gitDir}`, `--work-tree=${copy.folder}`, ...args], dirname(copy.gitDir), options)

function failed(operation: string, detail: string) {
  return { ok: false as const, error: { code: 'git-failed' as const, operation, detail } }
}

/** Is the resolved `child` the folder `parent`, or inside it? */
export function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return !(rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
}

/** The resolved folder and git dir. A git dir inside the agent's folder is a caller bug: throw. */
function openCopy(copy: Pick<RunCopy, 'folder' | 'gitDir'>): { folder: string; gitDir: string } {
  const folder = resolve(copy.folder)
  const gitDir = resolve(copy.gitDir)
  if (isWithin(folder, gitDir)) throw new Error('the git dir must be outside the agent folder')
  return { folder, gitDir }
}

/** ADR 0015 rule 3: any `.git` in the folder fails the run before the next host git command. An unlistable folder fails too. */
export function dotGitError(folder: string): HostGitError | null {
  try {
    const paths = findDotGit(folder)
    return paths.length > 0 ? { code: 'dot-git', paths } : null
  } catch {
    // A folder the check cannot list is a folder it cannot clear: fail closed.
    return { code: 'dot-git', paths: [] }
  }
}

/** The sha at `ref` on the remote, null when the ref is absent, `bad` when the output is anything else. */
function parseTip(output: string, ref: string): string | null | 'bad' {
  const lines = output.split('\n').filter((line) => line !== '')
  if (lines.length === 0) return null
  const [sha, name] = (lines[0] ?? '').split('\t')
  return lines.length === 1 && name === ref && sha !== undefined && SHA_PATTERN.test(sha) ? sha : 'bad'
}

/** Fresh copy of `branch` per run: `git clone --no-hardlinks --dissociate`, git dir moved out of the agent's
 * folder ([ADR 0015](../../../docs/adr/0015-untrusted-agent-folder.md) rules 1 and 2). No token is stored. */
export async function cloneFresh(deps: HostGitDeps, options: CloneOptions): Promise<CloneResult> {
  const { folder, gitDir } = openCopy(options)
  if (!BRANCH_PATTERN.test(options.branch)) return { ok: false, error: { code: 'bad-branch' } }
  mkdirSync(dirname(folder), { recursive: true })
  mkdirSync(dirname(gitDir), { recursive: true })
  const args = [
    'clone',
    '--quiet',
    '--no-hardlinks',
    '--dissociate',
    '--branch',
    options.branch,
    '--single-branch',
    '--',
    options.source,
    folder,
  ]
  const timeout = deps.remoteTimeoutMs ?? REMOTE_TIMEOUT_MS
  const cloned = await execGit(deps, args, dirname(gitDir), { timeout, token: options.token, signal: options.signal })
  if (!cloned.ok) return failed('clone', cloned.detail)
  try {
    renameSync(join(folder, '.git'), gitDir)
  } catch (error) {
    return failed('move-git-dir', (error as NodeJS.ErrnoException).code ?? 'failed')
  }
  const dirs = { folder, gitDir }
  const head = await hostGit(deps, dirs, ['rev-parse', 'HEAD'], {
    timeout: deps.localTimeoutMs ?? LOCAL_TIMEOUT_MS,
    signal: options.signal,
  })
  if (!head.ok) return failed('rev-parse', head.detail)
  const base = head.stdout.trim()
  if (!SHA_PATTERN.test(base)) return failed('rev-parse', 'unexpected output')
  return { ok: true, copy: { folder, gitDir, branch: options.branch, base } }
}

/** Commits what the agent changed (ignored files stay out), the message ending with the claim's job marker
 * ([ADR 0020](../../../docs/adr/0020-claim-with-a-draft-pr.md)). Any `.git` in the folder fails it before git runs. */
export async function commitChanges(deps: HostGitDeps, copy: RunCopy, options: CommitOptions): Promise<CommitResult> {
  const dirs = openCopy(copy)
  const blocked = dotGitError(dirs.folder)
  if (blocked) return { ok: false, error: blocked }
  const common = { timeout: deps.localTimeoutMs ?? LOCAL_TIMEOUT_MS, signal: options.signal }
  const added = await hostGit(deps, dirs, ['add', '-A'], common)
  if (!added.ok) return failed('add', added.detail)
  const staged = await hostGit(deps, dirs, ['status', '--porcelain', '--untracked-files=no'], common)
  if (!staged.ok) return failed('status', staged.detail)
  if (staged.stdout.trim() === '') return { ok: true, commit: null }
  const message = agentCommitMessage(options.subject, options.jobId, options.checksFailed)
  const committed = await hostGit(deps, dirs, ['commit', '--quiet', '-m', message], {
    ...common,
    author: options.author,
  })
  if (!committed.ok) return failed('commit', committed.detail)
  const head = await hostGit(deps, dirs, ['rev-parse', 'HEAD'], common)
  if (!head.ok) return failed('rev-parse', head.detail)
  const commit = head.stdout.trim()
  if (!SHA_PATTERN.test(commit)) return failed('rev-parse', 'unexpected output')
  return { ok: true, commit }
}

/** The diff rules (`refuseDiff`) on `base..head`: the files and patch of every commit in it, and whether the net
 * diff changes anything. */
async function diffRefusal(
  deps: HostGitDeps,
  copy: Pick<RunCopy, 'folder' | 'gitDir' | 'base'>,
  head: string,
  options: DiffOptions,
): Promise<HostGitError | null> {
  const common = { timeout: deps.localTimeoutMs ?? LOCAL_TIMEOUT_MS, signal: options.signal, maxBuffer: MAX_DIFF_BYTES }
  // A rename is listed as both its paths, and a `.gitmodules` file cannot hide a submodule change.
  const listing = ['--name-only', '--no-renames', '--ignore-submodules=none', '-z']
  const net = await hostGit(deps, copy, ['diff', ...listing, copy.base, head, '--'], common)
  if (!net.ok) return { code: 'git-failed', operation: 'diff', detail: net.detail }
  // Every commit in the range, not just the net tree diff: a login or a workflow added in one commit and removed
  // in a later one is still pushed inside the earlier commit.
  const names = await hostGit(deps, copy, ['log', '--format=', ...listing, `${copy.base}..${head}`], common)
  if (!names.ok) return { code: 'git-failed', operation: 'log', detail: names.detail }
  const patch = await hostGit(
    deps,
    copy,
    ['log', '-p', '--no-ext-diff', '--no-textconv', '--no-color', '--text', `${copy.base}..${head}`],
    common,
  )
  if (!patch.ok) return { code: 'git-failed', operation: 'log', detail: patch.detail }
  const paths = [...new Set(names.stdout.split('\0').filter(Boolean))]
  return refuseDiff({ paths, changed: net.stdout !== '', patch: patch.stdout }, options.logins)
}

/** Steps 3 and 4 of `pushBranch`: the tip carries this job's marker, and the range passes the diff rules. */
async function refusalFor(
  deps: HostGitDeps,
  copy: Pick<RunCopy, 'folder' | 'gitDir' | 'base'>,
  head: string,
  options: PushOptions,
): Promise<HostGitError | null> {
  const timeout = deps.localTimeoutMs ?? LOCAL_TIMEOUT_MS
  const tip = await hostGit(deps, copy, ['log', '-1', '--format=%B', head], { timeout, signal: options.signal })
  if (!tip.ok) return { code: 'git-failed', operation: 'log', detail: tip.detail }
  if (!hasJobMarker(tip.stdout, options.jobId)) return { code: 'no-marker' }
  return diffRefusal(deps, copy, head, options)
}

/** The sha of HEAD of a copy. */
async function headOf(deps: HostGitDeps, dirs: Pick<RunCopy, 'folder' | 'gitDir'>, signal?: AbortSignal) {
  const timeout = deps.localTimeoutMs ?? LOCAL_TIMEOUT_MS
  const result = await hostGit(deps, dirs, ['rev-parse', 'HEAD'], { timeout, signal })
  if (!result.ok) return failed('rev-parse', result.detail)
  const commit = result.stdout.trim()
  return SHA_PATTERN.test(commit) ? { ok: true as const, commit } : failed('rev-parse', 'unexpected output')
}

/**
 * The diff rules of the plan for what a push would send (`copy.base..HEAD`): refuses no change, a path under
 * `.github/` or `node_modules/`, or a login. Run it after each commit, before the checks. A `.git` in the folder
 * refuses before git runs.
 */
export async function checkDiff(
  deps: HostGitDeps,
  copy: RunCopy,
  options: DiffOptions,
): Promise<{ ok: true } | { ok: false; error: HostGitError }> {
  const dirs = openCopy(copy)
  if (!SHA_PATTERN.test(copy.base)) return failed('diff', 'invalid base')
  const blocked = dotGitError(dirs.folder)
  if (blocked) return { ok: false, error: blocked }
  const head = await headOf(deps, dirs, options.signal)
  if (!head.ok) return head
  const refused = await diffRefusal(deps, { ...dirs, base: copy.base }, head.commit, options)
  return refused ? { ok: false, error: refused } : { ok: true }
}

/**
 * Writes what HEAD holds into `folder`, a new folder outside the agent's folder and git dir: a clean checkout with
 * no uncommitted, untracked or ignored file and no `.git`. Not `git archive`: its `export-ignore` attribute
 * would leave files out of what the checks see. A `.git` in the agent's folder refuses before git runs. Throws when
 * `folder` is in the agent's folder or the git dir. A failed export leaves no new folder.
 */
export async function exportHead(
  deps: HostGitDeps,
  copy: RunCopy,
  folder: string,
  signal?: AbortSignal,
): Promise<ExportResult> {
  const dirs = openCopy(copy)
  const target = resolve(folder)
  if (isWithin(dirs.folder, target) || isWithin(dirs.gitDir, target)) {
    throw new Error('the export folder must be outside the agent folder and the git dir')
  }
  const blocked = dotGitError(dirs.folder)
  if (blocked) return { ok: false, error: blocked }
  const head = await headOf(deps, dirs, signal)
  if (!head.ok) return head
  let scratch = ''
  try {
    // The index goes in a new folder of the git dir, so no file beside the target is written over. The target is
    // made last: a failure before it leaves nothing of it.
    scratch = mkdtempSync(join(dirs.gitDir, 'export-'))
    mkdirSync(dirname(target), { recursive: true })
    mkdirSync(target)
  } catch (error) {
    if (scratch) rmSync(scratch, { recursive: true, force: true })
    return failed('export', (error as NodeJS.ErrnoException).code ?? 'failed')
  }
  const index = join(scratch, 'index')
  const out = { folder: target, gitDir: dirs.gitDir }
  const common = { timeout: deps.localTimeoutMs ?? LOCAL_TIMEOUT_MS, signal, index }
  try {
    for (const args of [
      ['read-tree', head.commit],
      ['checkout-index', '--all'],
    ]) {
      const step = await hostGit(deps, out, args, common)
      if (!step.ok) {
        // A failed export leaves nothing behind, so the same folder can be tried again.
        rmSync(target, { recursive: true, force: true })
        return failed(args[0], step.detail)
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  return { ok: true, commit: head.commit }
}

/**
 * Pushes HEAD to the claim branch on `origin`, never forced. A `.git` in the folder refuses before git runs.
 * `ls-remote` reads the remote tip: a missing branch is `branch-gone`, an equal tip is `pushed: false` (compared
 * with the remote, not a stale local ref). The tip must end with this job's marker (`no-marker`), and
 * `copy.base..HEAD` must pass the diff rules: no login in any commit (`login-in-diff`), no path under
 * `.github/` or `node_modules/` (`protected-path`) and a net change (`no-change`, unless the branch is already at
 * HEAD), failing closed if the diff is too large.
 */
export async function pushBranch(deps: HostGitDeps, copy: RunCopy, options: PushOptions): Promise<PushResult> {
  const dirs = openCopy(copy)
  if (!BRANCH_PATTERN.test(copy.branch)) return { ok: false, error: { code: 'bad-branch' } }
  if (!SHA_PATTERN.test(copy.base)) return failed('log', 'invalid base')
  const blocked = dotGitError(dirs.folder)
  if (blocked) return { ok: false, error: blocked }
  const local = deps.localTimeoutMs ?? LOCAL_TIMEOUT_MS
  const remote = deps.remoteTimeoutMs ?? REMOTE_TIMEOUT_MS
  const signal = options.signal
  const headRun = await hostGit(deps, dirs, ['rev-parse', 'HEAD'], { timeout: local, signal })
  if (!headRun.ok) return failed('rev-parse', headRun.detail)
  const head = headRun.stdout.trim()
  if (!SHA_PATTERN.test(head)) return failed('rev-parse', 'unexpected output')
  const ref = `refs/heads/${copy.branch}`
  const listed = await hostGit(deps, dirs, ['ls-remote', '--refs', 'origin', ref], {
    timeout: remote,
    signal,
    token: options.token,
  })
  if (!listed.ok) return failed('ls-remote', listed.detail)
  const remoteTip = parseTip(listed.stdout, ref)
  if (remoteTip === 'bad') return failed('ls-remote', 'unexpected output')
  if (remoteTip === null) return { ok: false, error: { code: 'branch-gone' } }
  const refused = await refusalFor(deps, { ...dirs, base: copy.base }, head, options)
  // A branch already at HEAD has nothing to push, so an unchanged diff is no refusal there.
  if (refused && !(refused.code === 'no-change' && remoteTip === head)) return { ok: false, error: refused }
  if (remoteTip === head) return { ok: true, pushed: false, commit: head }
  const pushed = await hostGit(deps, dirs, ['push', '--quiet', 'origin', `${head}:${ref}`], {
    timeout: remote,
    signal,
    token: options.token,
  })
  if (!pushed.ok) return failed('push', pushed.detail)
  return { ok: true, pushed: true, commit: head }
}

/** What the tip of a fresh copy holds: only the claim, or this job's pushed work and how its checks ended. */
export type TipResult = { ok: true; work: 'none' | 'passed' | 'checks-failed' } | { ok: false; error: HostGitError }

/**
 * Reads the tip of the claim branch in a fresh copy. It must end with this job's marker (`no-marker`). A tip
 * with its parent's tree is the claim's empty commit: `none`. Any other tip is work this job already pushed, so
 * no agent runs again (docs/plans/runner.md, "Crash, stop, cancel, restart"); its message says whether the
 * checks failed. A `.git` in the folder refuses before git runs.
 */
export async function readTip(
  deps: HostGitDeps,
  copy: RunCopy,
  jobId: string,
  signal?: AbortSignal,
): Promise<TipResult> {
  const dirs = openCopy(copy)
  const blocked = dotGitError(dirs.folder)
  if (blocked) return { ok: false, error: blocked }
  const common = { timeout: deps.localTimeoutMs ?? LOCAL_TIMEOUT_MS, signal }
  const message = await hostGit(deps, dirs, ['log', '-1', '--format=%B', 'HEAD'], common)
  if (!message.ok) return failed('log', message.detail)
  if (!hasJobMarker(message.stdout, jobId)) return { ok: false, error: { code: 'no-marker' } }
  const trees = await hostGit(deps, dirs, ['rev-parse', 'HEAD^{tree}', 'HEAD~1^{tree}'], common)
  if (!trees.ok) return failed('rev-parse', trees.detail)
  const [tree = '', parentTree = ''] = trees.stdout.split('\n')
  if (!SHA_PATTERN.test(tree) || !SHA_PATTERN.test(parentTree)) return failed('rev-parse', 'unexpected output')
  if (tree === parentTree) return { ok: true, work: 'none' }
  return { ok: true, work: saysChecksFailed(message.stdout) ? 'checks-failed' : 'passed' }
}

/**
 * Rewrites the message of the run's unpushed commit at HEAD to carry the notes (`checksFailed`,
 * `subagentFailed`); its files stay as committed. Refuses when HEAD is still `copy.base`: there is no commit of
 * this run to note on. A `.git` in the folder refuses before git runs.
 */
export async function noteTip(
  deps: HostGitDeps,
  copy: RunCopy,
  options: CommitOptions & { subagentFailed: boolean },
): Promise<CommitResult> {
  const dirs = openCopy(copy)
  const blocked = dotGitError(dirs.folder)
  if (blocked) return { ok: false, error: blocked }
  const head = await headOf(deps, dirs, options.signal)
  if (!head.ok) return head
  if (head.commit === copy.base) return failed('commit', 'no commit of this run')
  const { subject, jobId, checksFailed, subagentFailed, author, signal } = options
  const message = agentCommitMessage(subject, jobId, checksFailed, subagentFailed)
  // `--only` with no path amends the message alone, whatever the index holds.
  const amended = await hostGit(deps, dirs, ['commit', '--amend', '--only', '--quiet', '-m', message], {
    timeout: deps.localTimeoutMs ?? LOCAL_TIMEOUT_MS,
    signal,
    author,
  })
  if (!amended.ok) return failed('commit', amended.detail)
  const noted = await headOf(deps, dirs, signal)
  return noted.ok ? { ok: true, commit: noted.commit } : noted
}
