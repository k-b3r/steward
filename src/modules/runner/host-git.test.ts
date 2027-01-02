import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  checkDiff,
  cloneFresh,
  commitChanges,
  exportHead,
  noteTip,
  pushBranch,
  readTip,
  type HostGitDeps,
  type RunCopy,
} from './host-git'

// Real git against local bare repositories only: no test ever talks to a real remote.
const ROOT = mkdtempSync(join(tmpdir(), 'host-git-'))
afterAll(() => rmSync(ROOT, { recursive: true, force: true }))

const PATH = process.env.PATH ?? ''
const deps: HostGitDeps = { PATH }
const JOB = '00000000-0000-4000-8000-000000000001'
const OTHER_JOB = '00000000-0000-4000-8000-000000000002'
const TICKET = 'TST-1'
const AUTHOR = { name: 'steward', email: 'steward@example.com' }
const WORK = { subject: 'Apply agent work', jobId: JOB, checksFailed: false, author: AUTHOR }

// Built from nothing, so no GIT_* variable and no global or system config reaches git.
const hostEnv = () => ({
  PATH,
  HOME: ROOT,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
})
const git = (args: string[]) =>
  execFileSync('git', args, { cwd: ROOT, env: hostEnv(), encoding: 'utf8', stdio: 'pipe', timeout: 30_000 })

let counter = 0
/** A bare repository with one commit and a claim branch whose tip carries this job's marker. */
function makeRemote(): string {
  const dir = join(ROOT, `make-${(counter += 1)}`)
  const remote = join(dir, 'remote.git')
  const seed = join(dir, 'seed')
  mkdirSync(dir, { recursive: true })
  git(['init', '--quiet', '--bare', remote])
  git(['init', '--quiet', seed])
  writeFileSync(join(seed, 'app.txt'), 'one\n')
  git(['-C', seed, 'add', '-A'])
  git(['-C', seed, 'commit', '--quiet', '-m', 'first'])
  writeFileSync(join(seed, 'app.txt'), 'one\ntwo\n')
  git(['-C', seed, 'commit', '--quiet', '-am', 'second'])
  git(['-C', seed, 'commit', '--quiet', '--allow-empty', '-m', `claim ${TICKET}\n\nsteward-job: ${JOB}`])
  git(['-C', seed, 'branch', '-m', TICKET])
  git(['-C', seed, 'remote', 'add', 'origin', remote])
  git(['-C', seed, 'push', '--quiet', 'origin', TICKET])
  return remote
}

const tipOf = (remote: string) => git(['--git-dir', remote, 'rev-parse', `refs/heads/${TICKET}`]).trim()
const hostGit = (copy: RunCopy, args: string[]) =>
  git([`--git-dir=${copy.gitDir}`, `--work-tree=${copy.folder}`, ...args])

async function freshCopy(
  name: string,
  remote = makeRemote(),
  hostDeps: HostGitDeps = deps,
  token?: string,
): Promise<RunCopy> {
  const dir = join(ROOT, name)
  const cloned = await cloneFresh(hostDeps, {
    source: remote,
    branch: TICKET,
    folder: join(dir, 'work'),
    gitDir: join(dir, 'git'),
    token,
  })
  if (!cloned.ok) throw new Error(`cloneFresh failed: ${JSON.stringify(cloned.error)}`)
  return cloned.copy
}

const commitWork = (copy: RunCopy, overrides: Partial<typeof WORK> = {}) =>
  commitChanges(deps, copy, { ...WORK, ...overrides })

type SpyCall = { cwd: string; env: Record<string, string>; args: string[] }

/** A `git` first on PATH that records each call and its environment, then runs the real git. */
function spyGit(logFile: string): HostGitDeps {
  const dir = join(ROOT, `spy-${(counter += 1)}`)
  mkdirSync(dir)
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  const keys = 'HOME GIT_CONFIG_GLOBAL GIT_CONFIG_NOSYSTEM GIT_TERMINAL_PROMPT GIT_CONFIG_COUNT'
  const script = `#!/usr/bin/env node
const { appendFileSync } = require('node:fs')
const { spawnSync } = require('node:child_process')
const env = Object.fromEntries([...'${keys} GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0'.split(' ')].map((k) => [k, process.env[k] ?? '']))
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cwd: process.cwd(), env, args: process.argv.slice(2) }) + '\\n')
process.exit(spawnSync(${JSON.stringify(real)}, process.argv.slice(2), { stdio: 'inherit' }).status ?? 1)
`
  writeFileSync(join(dir, 'git'), script, { mode: 0o755 })
  return { PATH: `${dir}:${PATH}` }
}

const readSpy = (logFile: string): SpyCall[] =>
  readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as SpyCall)

describe('cloneFresh', () => {
  it('cloneFresh makes a fresh copy with the git dir outside the folder and no shared object file', async () => {
    const remote = makeRemote()
    const result = await cloneFresh(deps, {
      source: remote,
      branch: TICKET,
      folder: join(ROOT, 'copy-fresh', 'work'),
      gitDir: join(ROOT, 'copy-fresh', 'git'),
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    const { copy } = result
    expect([copy.branch, copy.base]).toEqual([TICKET, tipOf(remote)])
    expect(existsSync(join(copy.folder, '.git'))).toBe(false)
    expect(readFileSync(join(copy.folder, 'app.txt'), 'utf8')).toBe('one\ntwo\n')
    const objects = readdirSync(join(copy.gitDir, 'objects'), { recursive: true, withFileTypes: true })
    const linked = objects.filter((entry) => entry.isFile() && statSync(join(entry.parentPath, entry.name)).nlink > 1)
    expect(linked).toEqual([])
    expect(existsSync(join(copy.gitDir, 'objects', 'info', 'alternates'))).toBe(false)
  })
})

describe('commitChanges', () => {
  it('commitChanges commits the agent work with a lowercase subject, the author and the marker; failing checks add their line above it', async () => {
    const copy = await freshCopy('commit-work')
    await expect(commitWork(copy)).resolves.toEqual({ ok: true, commit: null })

    writeFileSync(join(copy.folder, 'app.txt'), 'one\ntwo\nthree\n')
    writeFileSync(join(copy.folder, 'new.txt'), 'new\n')
    const result = await commitWork(copy)

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.commit).toMatch(/^[0-9a-f]{40}$/)
    expect(hostGit(copy, ['rev-parse', 'HEAD']).trim()).toBe(result.commit)
    const files = hostGit(copy, ['show', '--name-only', '--format=', result.commit ?? ''])
      .trim()
      .split('\n')
    expect(files.sort()).toEqual(['app.txt', 'new.txt'])
    expect(hostGit(copy, ['log', '-1', '--format=%B']).trimEnd()).toBe(`apply agent work\n\nsteward-job: ${JOB}`)
    expect(hostGit(copy, ['log', '-1', '--format=%an <%ae>']).trimEnd()).toBe('steward <steward@example.com>')

    writeFileSync(join(copy.folder, 'app.txt'), 'failure round\n')
    const failedRound = await commitWork(copy, { subject: 'Fix checks', checksFailed: true })
    expect(failedRound.ok).toBe(true)
    expect(hostGit(copy, ['log', '-1', '--format=%B']).trimEnd()).toBe(
      `fix checks\n\nsteward-checks: failed\nsteward-job: ${JOB}`,
    )
  })

  it('commitChanges and pushBranch refuse a .git in the folder before they run any git command', async () => {
    const remote = makeRemote()
    const logFile = join(ROOT, 'spy-dot-git.log')
    const hostDeps = spyGit(logFile)
    const copy = await freshCopy('dot-git', remote, hostDeps)
    mkdirSync(join(copy.folder, 'nested', '.git'), { recursive: true })
    writeFileSync(join(copy.folder, 'app.txt'), 'changed\n')
    rmSync(logFile, { force: true })

    await expect(commitChanges(hostDeps, copy, WORK)).resolves.toEqual({
      ok: false,
      error: { code: 'dot-git', paths: ['nested/.git'] },
    })
    await expect(pushBranch(hostDeps, copy, { jobId: JOB, logins: [] })).resolves.toEqual({
      ok: false,
      error: { code: 'dot-git', paths: ['nested/.git'] },
    })
    expect(existsSync(logFile)).toBe(false)
    expect(hostGit(copy, ['rev-parse', 'HEAD']).trim()).toBe(copy.base)
    expect(tipOf(remote)).toBe(copy.base)
  })

  it('commitChanges fails closed for a folder it cannot list', async () => {
    const copy = await freshCopy('commit-unlistable')
    mkdirSync(join(copy.folder, 'locked'))
    chmodSync(join(copy.folder, 'locked'), 0o111)
    try {
      await expect(commitWork(copy)).resolves.toEqual({ ok: false, error: { code: 'dot-git', paths: [] } })
    } finally {
      chmodSync(join(copy.folder, 'locked'), 0o755)
    }
  })

  it('commitChanges gives up on a host git call that hangs, such as on a named pipe .gitignore', async () => {
    const copy = await freshCopy('commit-fifo')
    execFileSync('mkfifo', [join(copy.folder, '.gitignore')])
    const started = Date.now()

    const result = await commitChanges({ PATH, localTimeoutMs: 300 }, copy, WORK)

    expect(result).toEqual({ ok: false, error: { code: 'git-failed', operation: 'add', detail: 'timed out' } })
    expect(Date.now() - started).toBeLessThan(5_000)
  })
})

describe('pushBranch', () => {
  it('pushBranch pushes the new commit to the claim branch, keeping the marker at the tip', async () => {
    const remote = makeRemote()
    const copy = await freshCopy('push-ok', remote)
    writeFileSync(join(copy.folder, 'app.txt'), 'one\ntwo\nthree\n')
    const committed = await commitWork(copy)
    const commit = committed.ok ? committed.commit : null

    await expect(pushBranch(deps, copy, { jobId: JOB, logins: [] })).resolves.toEqual({
      ok: true,
      pushed: true,
      commit,
    })
    expect(tipOf(remote)).toBe(commit)
    expect(git(['--git-dir', remote, 'log', '-1', '--format=%B', commit ?? ''])).toContain(`steward-job: ${JOB}`)
  })

  it('pushBranch resolves relative copy paths like absolute ones', async () => {
    const ups = relative(process.cwd(), ROOT)
      .split(sep)
      .filter((part) => part === '..').length
    const depth = ROOT.split(sep).filter(Boolean).length
    const nest = Array.from({ length: Math.max(1, ups - depth + 1) }, (_, index) => `d${index}`)
    const remote = makeRemote()
    const copy = await freshCopy(nest.join('/'), remote)
    writeFileSync(join(copy.folder, 'app.txt'), 'changed\n')
    const committed = await commitWork(copy)
    const commit = committed.ok ? committed.commit : null
    const relativeCopy = {
      ...copy,
      folder: relative(process.cwd(), copy.folder),
      gitDir: relative(process.cwd(), copy.gitDir),
    }

    await expect(pushBranch(deps, relativeCopy, { jobId: JOB, logins: [] })).resolves.toEqual({
      ok: true,
      pushed: true,
      commit,
    })
    expect(tipOf(remote)).toBe(commit)
  })

  it('pushBranch compares with the remote: an equal tip is nothing to push, a tip another actor moved fails without force', async () => {
    const remote = makeRemote()
    const mine = await freshCopy('push-nothing', remote)
    await expect(pushBranch(deps, mine, { jobId: JOB, logins: [] })).resolves.toEqual({
      ok: true,
      pushed: false,
      commit: mine.base,
    })

    const other = await freshCopy('push-moved', remote)
    writeFileSync(join(other.folder, 'app.txt'), 'theirs\n')
    await commitWork(other)
    await pushBranch(deps, other, { jobId: JOB, logins: [] })
    const moved = tipOf(remote)
    expect(moved).not.toBe(mine.base)
    writeFileSync(join(mine.folder, 'app.txt'), 'mine\n')
    await commitWork(mine)

    const refused = await pushBranch(deps, mine, { jobId: JOB, logins: [] })
    expect(refused).toEqual({ ok: false, error: { code: 'git-failed', operation: 'push', detail: 'exit 1' } })
    expect(tipOf(remote)).toBe(moved)
  })

  it("pushBranch refuses an equal remote tip that lacks this job's marker", async () => {
    const remote = makeRemote()
    const copy = await freshCopy('push-equal-unmarked', remote)
    writeFileSync(join(copy.folder, 'app.txt'), 'changed\n')
    await commitWork(copy, { jobId: OTHER_JOB })
    const head = git([`--git-dir=${copy.gitDir}`, 'rev-parse', 'HEAD']).trim()
    await expect(pushBranch(deps, copy, { jobId: OTHER_JOB, logins: [] })).resolves.toEqual({
      ok: true,
      pushed: true,
      commit: head,
    })

    await expect(pushBranch(deps, copy, { jobId: JOB, logins: [] })).resolves.toEqual({
      ok: false,
      error: { code: 'no-marker' },
    })
    expect(tipOf(remote)).toBe(head)
  })

  it('pushBranch refuses a login value in any commit, even one a later commit removed, without pushing or printing it', async () => {
    const remote = makeRemote()
    const copy = await freshCopy('push-login', remote)
    const login = 'sk-ant-OAT01-Example-Token-Value'
    writeFileSync(join(copy.folder, 'settings.txt'), `token=${login}\n`)
    await commitWork(copy, { subject: 'Add settings' })
    writeFileSync(join(copy.folder, 'settings.txt'), 'token=\n')
    await commitWork(copy, { subject: 'Remove token' })

    const result = await pushBranch(deps, copy, { jobId: JOB, logins: ['', login] })

    expect(result).toEqual({ ok: false, error: { code: 'login-in-diff' } })
    expect(JSON.stringify(result)).not.toContain(login)
    expect(tipOf(remote)).toBe(copy.base)
  })

  it("pushBranch refuses a tip without this job's marker and a claim branch gone from the remote", async () => {
    const remote = makeRemote()
    const copy = await freshCopy('push-no-marker', remote)
    writeFileSync(join(copy.folder, 'app.txt'), 'changed\n')
    await commitWork(copy, { jobId: OTHER_JOB })

    const unmarked = await pushBranch(deps, copy, { jobId: JOB, logins: [] })
    expect(unmarked).toEqual({ ok: false, error: { code: 'no-marker' } })
    expect(tipOf(remote)).toBe(copy.base)

    git(['--git-dir', remote, 'update-ref', '-d', `refs/heads/${TICKET}`])
    await expect(pushBranch(deps, copy, { jobId: JOB, logins: [] })).resolves.toEqual({
      ok: false,
      error: { code: 'branch-gone' },
    })
    expect(git(['--git-dir', remote, 'for-each-ref', `refs/heads/${TICKET}`]).trim()).toBe('')
  })
})

describe('checkDiff', () => {
  const write = (copy: RunCopy, path: string, text = 'x\n') => {
    mkdirSync(join(copy.folder, path, '..'), { recursive: true })
    writeFileSync(join(copy.folder, path), text)
  }

  it('checkDiff refuses no change, and allows ordinary work', async () => {
    const copy = await freshCopy('diff-ok')
    await expect(checkDiff(deps, copy, { logins: [] })).resolves.toEqual({ ok: false, error: { code: 'no-change' } })

    write(copy, 'src/new.ts')
    await commitWork(copy)

    await expect(checkDiff(deps, copy, { logins: [] })).resolves.toEqual({ ok: true })
  })

  it('checkDiff and pushBranch refuse a workflow change and a committed node_modules, and push nothing', async () => {
    const remote = makeRemote()
    const copy = await freshCopy('diff-github', remote)
    write(copy, '.github/workflows/x.yml')
    write(copy, 'node_modules/dep/index.js')
    await commitWork(copy)
    const refused = {
      ok: false,
      error: { code: 'protected-path', paths: ['.github/workflows/x.yml', 'node_modules/dep/index.js'] },
    }

    await expect(checkDiff(deps, copy, { logins: [] })).resolves.toEqual(refused)
    await expect(pushBranch(deps, copy, { jobId: JOB, logins: [] })).resolves.toEqual(refused)
    expect(tipOf(remote)).toBe(copy.base)
  })

  it('checkDiff and pushBranch refuse a workflow one commit added and a later one removed', async () => {
    const remote = makeRemote()
    const copy = await freshCopy('diff-added-removed', remote)
    write(copy, '.github/workflows/x.yml')
    await commitWork(copy)
    rmSync(join(copy.folder, '.github'), { recursive: true })
    await commitWork(copy)
    const refused = { ok: false, error: { code: 'protected-path', paths: ['.github/workflows/x.yml'] } }

    await expect(checkDiff(deps, copy, { logins: [] })).resolves.toEqual(refused)
    await expect(pushBranch(deps, copy, { jobId: JOB, logins: [] })).resolves.toEqual(refused)
    expect(tipOf(remote)).toBe(copy.base)
  })

  it('checkDiff and pushBranch refuse commits that cancel each other out, and push nothing', async () => {
    const remote = makeRemote()
    const copy = await freshCopy('diff-cancelled', remote)
    write(copy, 'src/new.ts')
    await commitWork(copy)
    rmSync(join(copy.folder, 'src'), { recursive: true })
    await commitWork(copy)
    const refused = { ok: false, error: { code: 'no-change' } }

    await expect(checkDiff(deps, copy, { logins: [] })).resolves.toEqual(refused)
    await expect(pushBranch(deps, copy, { jobId: JOB, logins: [] })).resolves.toEqual(refused)
    expect(tipOf(remote)).toBe(copy.base)
  })

  it('checkDiff refuses a file moved out of .github', async () => {
    const remote = makeRemote()
    const earlier = await freshCopy('diff-moved-earlier', remote)
    write(earlier, '.github/old.yml')
    await commitWork(earlier)
    hostGit(earlier, ['push', '--quiet', 'origin', `HEAD:refs/heads/${TICKET}`])
    const copy = await freshCopy('diff-moved', remote)
    renameSync(join(copy.folder, '.github/old.yml'), join(copy.folder, 'kept.yml'))
    await commitWork(copy)

    await expect(checkDiff(deps, copy, { logins: [] })).resolves.toEqual({
      ok: false,
      error: { code: 'protected-path', paths: ['.github/old.yml'] },
    })
  })

  it('checkDiff refuses a login, and checkDiff and exportHead a .git in the folder before any git command', async () => {
    const logFile = join(ROOT, 'spy-diff.log')
    const hostDeps = spyGit(logFile)
    const copy = await freshCopy('diff-login')
    write(copy, 'a.txt', 'sk-example-login\n')
    await commitWork(copy)

    await expect(checkDiff(deps, copy, { logins: ['sk-example-login'] })).resolves.toEqual({
      ok: false,
      error: { code: 'login-in-diff' },
    })
    mkdirSync(join(copy.folder, '.git'))
    const refused = { ok: false, error: { code: 'dot-git', paths: ['.git'] } }
    await expect(checkDiff(hostDeps, copy, { logins: [] })).resolves.toEqual(refused)
    await expect(exportHead(hostDeps, copy, join(ROOT, 'diff-login', 'out'))).resolves.toEqual(refused)
    expect(existsSync(logFile)).toBe(false)
  })
})

describe('exportHead', () => {
  it('exportHead writes the committed files only, also ones export-ignore names, and leaves the copy as it was', async () => {
    const copy = await freshCopy('export')
    writeFileSync(join(copy.folder, '.gitattributes'), 'hidden.test.ts export-ignore\n')
    writeFileSync(join(copy.folder, 'hidden.test.ts'), 'test\n')
    writeFileSync(join(copy.folder, '.gitignore'), 'ignored\n')
    writeFileSync(join(copy.folder, 'ignored'), 'x\n')
    const committed = await commitWork(copy)
    const commit = committed.ok ? committed.commit : null
    writeFileSync(join(copy.folder, 'app.txt'), 'uncommitted\n')
    writeFileSync(join(copy.folder, 'untracked.txt'), 'x\n')
    writeFileSync(join(copy.folder, 'staged.txt'), 'x\n')
    hostGit(copy, ['add', 'staged.txt'])
    const target = join(ROOT, 'export', 'out')
    mkdirSync(join(ROOT, 'export'), { recursive: true })
    writeFileSync(`${target}.index`, 'not ours\n')

    await expect(exportHead(deps, copy, target)).resolves.toEqual({ ok: true, commit })

    expect(readdirSync(target).sort()).toEqual(['.gitattributes', '.gitignore', 'app.txt', 'hidden.test.ts'])
    expect(readFileSync(join(target, 'app.txt'), 'utf8')).toBe('one\ntwo\n')
    expect(readFileSync(`${target}.index`, 'utf8')).toBe('not ours\n')
    const left = hostGit(copy, ['status', '--porcelain']).trimEnd().split('\n')
    expect(left).toEqual([' M app.txt', 'A  staged.txt', '?? untracked.txt'])
    expect(readdirSync(copy.gitDir).filter((name) => name.startsWith('export-'))).toEqual([])
  })

  it('exportHead writes to a folder whose name leaves no room for a suffix', async () => {
    const copy = await freshCopy('export-long')

    await expect(exportHead(deps, copy, join(ROOT, 'export-long', 'x'.repeat(250)))).resolves.toMatchObject({
      ok: true,
    })
  })

  it.each(['read-tree', 'checkout-index'])(
    'exportHead removes the folder it made when %s fails, so it can be tried again',
    async (failing) => {
      const copy = await freshCopy(`export-failed-${failing}`)
      const bin = join(ROOT, `export-failed-${failing}`, 'bin')
      mkdirSync(bin)
      const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
      writeFileSync(
        join(bin, 'git'),
        `#!/bin/sh\ncase " $* " in *" ${failing} "*) exit 1 ;; esac\nexec ${real} "$@"\n`,
        {
          mode: 0o755,
        },
      )
      const target = join(ROOT, `export-failed-${failing}`, 'out', 'src')

      await expect(exportHead({ PATH: `${bin}:${PATH}` }, copy, target)).resolves.toEqual({
        ok: false,
        error: { code: 'git-failed', operation: failing, detail: 'exit 1' },
      })
      expect(readdirSync(join(target, '..'))).toEqual([])
      await expect(exportHead(deps, copy, target)).resolves.toMatchObject({ ok: true })
      expect(readdirSync(join(target, '..'))).toEqual(['src'])
    },
  )

  it('exportHead refuses a folder that exists or is inside the copy, and a .git in the copy', async () => {
    const copy = await freshCopy('export-refused')
    const taken = join(ROOT, 'export-refused', 'taken')
    mkdirSync(taken)

    await expect(exportHead(deps, copy, taken)).resolves.toEqual({
      ok: false,
      error: { code: 'git-failed', operation: 'export', detail: 'EEXIST' },
    })
    await expect(exportHead(deps, copy, join(copy.folder, 'out'))).rejects.toThrow('outside')
    await expect(exportHead(deps, copy, join(copy.gitDir, 'out'))).rejects.toThrow('outside')
    mkdirSync(join(copy.folder, '.git'))
    await expect(exportHead(deps, copy, join(ROOT, 'export-refused', 'out'))).resolves.toEqual({
      ok: false,
      error: { code: 'dot-git', paths: ['.git'] },
    })
    expect(existsSync(join(ROOT, 'export-refused', 'out'))).toBe(false)
  })
})

it('host git names both dirs, runs outside the folder, reads no global config, never forces, and keeps the token out of argv and config', async () => {
  const remote = makeRemote()
  const logFile = join(ROOT, 'spy-all.log')
  const hostDeps = spyGit(logFile)
  const token = 'ghp_ExampleTokenValue456'
  const copy = await freshCopy('spy-run', remote, hostDeps, token)
  writeFileSync(join(copy.folder, 'app.txt'), 'changed\n')
  await commitChanges(hostDeps, copy, WORK)
  await pushBranch(hostDeps, copy, { jobId: JOB, logins: [], token })

  const calls = readSpy(logFile)
  const inside = (path: string) => path === copy.folder || path.startsWith(`${copy.folder}${sep}`)
  const sub = (call: SpyCall) => (call.args[0] === 'clone' ? 'clone' : (call.args[2] ?? ''))
  const network = calls.filter((call) => ['clone', 'ls-remote', 'push'].includes(sub(call)))
  expect(network.map(sub)).toEqual(['clone', 'ls-remote', 'push'])
  for (const call of calls) {
    expect(call.env.GIT_CONFIG_GLOBAL).toBe('/dev/null')
    expect(call.env.GIT_CONFIG_NOSYSTEM).toBe('1')
    expect(call.env.GIT_TERMINAL_PROMPT).toBe('0')
    expect(inside(call.cwd) || inside(call.env.HOME) || call.args.join('\n').includes(token)).toBe(false)
    expect(call.args.filter((arg) => /^--force|^\+/.test(arg))).toEqual([])
    if (call.args[0] !== 'clone') {
      expect(call.args.slice(0, 2)).toEqual([`--git-dir=${copy.gitDir}`, `--work-tree=${copy.folder}`])
    }
    const auth = [call.env.GIT_CONFIG_COUNT, call.env.GIT_CONFIG_KEY_0, call.env.GIT_CONFIG_VALUE_0]
    if (network.includes(call)) {
      expect(auth).toEqual([
        '1',
        'http.https://github.com/.extraheader',
        expect.stringMatching(/^Authorization: Basic /),
      ])
    } else {
      expect(auth).toEqual(['', '', ''])
    }
  }
  const clone = calls.find((call) => call.args[0] === 'clone')
  expect(clone?.args).toEqual(
    expect.arrayContaining(['--no-hardlinks', '--dissociate', '--branch', TICKET, '--single-branch']),
  )
  const config = readFileSync(join(copy.gitDir, 'config'), 'utf8')
  expect([config.includes(token), config.includes('extraheader')]).toEqual([false, false])
})

describe('readTip', () => {
  it('sees only the claim on a fresh claim branch', async () => {
    const copy = await freshCopy('tip-claim')

    await expect(readTip(deps, copy, JOB)).resolves.toEqual({ ok: true, work: 'none' })
  })

  it.each([
    [false, 'passed'],
    [true, 'checks-failed'],
  ])('sees work this job committed, checks failed %s, as %s', async (checksFailed, work) => {
    const copy = await freshCopy(`tip-work-${String(checksFailed)}`)
    writeFileSync(join(copy.folder, 'app.txt'), 'agent\n')
    await commitWork(copy, { checksFailed })

    await expect(readTip(deps, copy, JOB)).resolves.toEqual({ ok: true, work })
  })

  it('refuses a tip without this job marker, such as a commit of the owner', async () => {
    const copy = await freshCopy('tip-other')

    await expect(readTip(deps, copy, OTHER_JOB)).resolves.toEqual({ ok: false, error: { code: 'no-marker' } })
  })

  it('refuses a folder with a .git before git runs', async () => {
    const copy = await freshCopy('tip-dot-git')
    mkdirSync(join(copy.folder, '.git'))

    await expect(readTip(deps, copy, JOB)).resolves.toEqual({ ok: false, error: { code: 'dot-git', paths: ['.git'] } })
  })
})

describe('noteTip', () => {
  it('rewrites only the message of the commit of the run, and keeps what was committed', async () => {
    const copy = await freshCopy('note')
    writeFileSync(join(copy.folder, 'app.txt'), 'agent\n')
    await commitWork(copy)
    writeFileSync(join(copy.folder, 'later.txt'), 'staged but never committed\n')
    hostGit(copy, ['add', '-A'])

    const noted = await noteTip(deps, copy, { ...WORK, checksFailed: true, subagentFailed: true })

    expect(noted.ok).toBe(true)
    expect(hostGit(copy, ['log', '-1', '--format=%B']).trim()).toBe(
      `apply agent work\n\nsteward-checks: failed\nsteward-subagent: failed\nsteward-job: ${JOB}`,
    )
    expect(hostGit(copy, ['show', '--name-only', '--format=', 'HEAD']).trim()).toBe('app.txt')
    expect(hostGit(copy, ['rev-parse', 'HEAD~1']).trim()).toBe(copy.base)
    await expect(pushBranch(deps, copy, { jobId: JOB, logins: [] })).resolves.toMatchObject({ pushed: true })
  })

  it('never rewrites the claim commit', async () => {
    const copy = await freshCopy('note-claim')

    const noted = await noteTip(deps, copy, { ...WORK, subagentFailed: true })

    expect(noted).toMatchObject({ ok: false, error: { operation: 'commit', detail: 'no commit of this run' } })
    expect(hostGit(copy, ['rev-parse', 'HEAD']).trim()).toBe(copy.base)
  })
})
