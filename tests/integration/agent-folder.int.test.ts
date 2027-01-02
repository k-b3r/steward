import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { findDotGit } from '../../src/modules/runner'

// Proof for ADR 0015 with real git and a real container: what the host may do with a folder an agent edited.
// Every repository here is under /tmp. A planted program only creates a marker file there.

// docker.io/alpine/git v2.52.0
const IMAGE = 'docker.io/alpine/git@sha256:4a0e72d49596a1f5d3701aeedafdadc5c0da4062be4657c7bdc4017387f591cc'

const ROOT = mkdtempSync('/tmp/steward-agent-')
const SOURCE = join(ROOT, 'source')

// Built from nothing, so no GIT_* variable and no global or system config reaches host git.
const hostEnv = (overrides: Record<string, string> = {}) => ({
  PATH: process.env.PATH,
  HOME: ROOT,
  GIT_CEILING_DIRECTORIES: '/tmp',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@test.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@test.invalid',
  ...overrides,
})

const git = (args: string[], env = hostEnv()) =>
  execFileSync('git', args, { cwd: ROOT, env, encoding: 'utf8', stdio: 'pipe', timeout: 30_000 })

/** One run: a fresh copy that shares no object file, with its git dir moved out of the agent's folder. */
function newRun(name: string, source = SOURCE) {
  const folder = join(ROOT, name, 'work')
  const gitDir = join(ROOT, name, 'git')
  git(['clone', '-q', '--no-hardlinks', '--dissociate', source, folder])
  renameSync(join(folder, '.git'), gitDir)
  const explicit = (...args: string[]) => [`--git-dir=${gitDir}`, `--work-tree=${folder}`, ...args]
  return {
    folder,
    gitDir,
    marker: join(ROOT, name, 'marker'),
    explicit,
    git: (...args: string[]) => git(explicit(...args)),
  }
}
type Run = ReturnType<typeof newRun>

/** The agent's container: its folder writable, the git dir read-only, no network, no extra rights. */
function inContainer(run: Run, script: string) {
  const args = [
    'run',
    '--rm',
    '--pull=never',
    '--network=none',
    '--userns=keep-id',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    `--volume=${run.folder}:/workspace`,
    `--volume=${run.gitDir}:/gitdir:ro`,
    '--workdir=/workspace',
    '--env=GIT_DIR=/gitdir',
    '--env=GIT_WORK_TREE=/workspace',
    // Confirmed live 2026-12-28 (podman 5.7.0): with keep-id and no HOME set, HOME was the working folder, and
    // `git config --global` wrote .gitconfig into the repository.
    '--env=HOME=/tmp',
    '--entrypoint=sh',
    IMAGE,
    '-euc',
    script,
  ]
  return spawnSync('podman', args, { encoding: 'utf8', timeout: 60_000 })
}

/**
 * Runs what hostile code in the container can do: it owns the folder and can drop the git variables.
 * `booby_trap <repo>` sets core.fsmonitor, a program that `git status` runs; this one creates the marker.
 */
function plant(run: Run, script: string) {
  const helpers = `
    unset GIT_DIR GIT_WORK_TREE
    new_repo() { git init -q "$1"; git -C "$1" -c user.name=a -c user.email=a@test.invalid commit -q --allow-empty -m x; }
    booby_trap() {
      git -C "$1" config core.fsmonitor ./trap.sh
      printf '#!/bin/sh\\ntouch "%s"\\n' '${run.marker}' > "$1/trap.sh"
      chmod +x "$1/trap.sh"
    }
  `
  const planted = inContainer(run, `${helpers}\n${script}`)
  expect(planted.status, planted.stderr).toBe(0)
}

/** Host git with no check: what an attacker hopes for. */
function addAndStatus(hostGit: Run['git']) {
  hostGit('add', '-A')
  return hostGit('status', '--porcelain')
}

/** What the host does after the container stops: the check first, and git only for a folder that passes. */
function hostStep(folder: string, hostGit: Run['git']) {
  const rejected = findDotGit(folder)
  if (rejected.length > 0) return { rejected }
  return { status: addAndStatus(hostGit) }
}

beforeAll(() => {
  if (spawnSync('podman', ['image', 'exists', IMAGE]).status !== 0) {
    execFileSync('podman', ['pull', '--quiet', IMAGE], { stdio: 'pipe', timeout: 240_000 })
  }
  git(['init', '-q', '-b', 'main', SOURCE])
  for (const [subject, content] of [
    ['first', 'one\n'],
    ['second', 'one\ntwo\n'],
  ] as const) {
    writeFileSync(join(SOURCE, 'app.txt'), content)
    git(['-C', SOURCE, 'add', '-A'])
    git(['-C', SOURCE, 'commit', '-q', '-m', subject])
  }
}, 300_000)

afterAll(() => {
  // A test leaves a folder without read permission.
  execFileSync('chmod', ['-R', 'u+rwx', ROOT])
  rmSync(ROOT, { recursive: true, force: true })
})

describe('a fresh copy per run', () => {
  const hardLinked = (gitDir: string) =>
    readdirSync(join(gitDir, 'objects'), { recursive: true, withFileTypes: true }).filter(
      (entry) => entry.isFile() && statSync(join(entry.parentPath, entry.name)).nlink > 1,
    )
  const alternates = (gitDir: string) => join(gitDir, 'objects', 'info', 'alternates')

  it('shares no object file with its source, by hard link or by alternates', () => {
    const borrower = join(ROOT, 'borrower')
    git(['clone', '-q', '--shared', SOURCE, borrower])
    const run = newRun('copy', borrower)

    expect(hardLinked(run.gitDir)).toEqual([])
    expect(existsSync(alternates(run.gitDir))).toBe(false)

    // Controls: a default local clone hard links, and --no-hardlinks alone keeps borrowed objects.
    git(['clone', '-q', SOURCE, join(ROOT, 'linked')])
    expect(hardLinked(join(ROOT, 'linked', '.git'))).not.toEqual([])
    git(['clone', '-q', '--no-hardlinks', borrower, join(ROOT, 'borrowed')])
    expect(existsSync(alternates(join(ROOT, 'borrowed', '.git')))).toBe(true)
  })
})

describe('the git dir mounted read-only', { timeout: 60_000 }, () => {
  it('lets the agent read history and its own diff', () => {
    const run = newRun('read')

    const seen = inContainer(
      run,
      `git log --format=%s; git blame app.txt; echo three >> app.txt; git status --porcelain; git diff
       git config --global alias.st status`,
    )

    expect(seen.status, seen.stderr).toBe(0)
    expect(seen.stdout).toContain('second\nfirst\n')
    expect(seen.stdout).toMatch(/\) two$/m)
    expect(seen.stdout).toContain(' M app.txt')
    expect(seen.stdout).toContain('+three')
    // The agent's own global setting went to HOME, not into the folder.
    expect(readdirSync(run.folder)).toEqual(['app.txt'])
  })

  it.each([
    ['stage', 'git add -A'],
    ['commit', 'git -c user.name=a -c user.email=a@test.invalid commit -am x'],
    ['change settings', 'git config core.fsmonitor ./trap.sh'],
    ['write to a settings file directly', 'echo "[core]" >> /gitdir/config'],
    ['add a hook', 'touch /gitdir/hooks/pre-commit'],
  ])('does not let the agent %s', (name, command) => {
    const run = newRun(`write-${name.replaceAll(' ', '-')}`)
    const state = () => [
      run.git('rev-parse', 'HEAD'),
      run.git('config', '--list'),
      readdirSync(join(run.gitDir, 'hooks')),
    ]
    const before = state()

    const tried = inContainer(run, `echo three >> app.txt; ${command}`)

    expect(tried.status, tried.stderr).not.toBe(0)
    expect(state()).toEqual(before)
    expect(run.git('diff', '--cached', '--name-only')).toBe('')
  })
})

describe('host git that uses only what the host wrote', { timeout: 60_000 }, () => {
  it('runs nothing from a .git planted at the root, because it names the git dir', () => {
    const run = newRun('root')
    plant(run, 'git init -q /workspace; booby_trap /workspace; echo three >> app.txt')

    expect(addAndStatus(run.git)).toContain('M  app.txt')
    expect(existsSync(run.marker)).toBe(false)
    expect(findDotGit(run.folder)).toEqual(['.git'])

    // Positive control: git that looks for the repository itself runs the planted program.
    git(['-C', run.folder, 'status'])
    expect(existsSync(run.marker)).toBe(true)
  })

  it('runs nothing from repository files at the root, which have no .git for the check to find', () => {
    const run = newRun('bare-layout')
    plant(run, 'git init -q /tmp/other; cp -r /tmp/other/.git/. .; git config -f config core.worktree .; booby_trap .')

    expect(findDotGit(run.folder)).toEqual([])
    addAndStatus(run.git)
    expect(existsSync(run.marker)).toBe(false)

    // Positive control. `all` is git's default until 3.0.
    git(['-C', run.folder, '-c', 'safe.bareRepository=all', 'status'])
    expect(existsSync(run.marker)).toBe(true)
  })

  it('runs no filter or hook from the folder, because it reads no global config', () => {
    const run = newRun('global-config')
    // The folder can only name a filter and hold a hook file. A config decides whether either runs.
    plant(
      run,
      `echo '* filter=trap' > .gitattributes
       mkdir hooks
       printf '#!/bin/sh\\ntouch "%s"\\n' '${run.marker}-hook' > hooks/pre-commit
       chmod +x hooks/pre-commit`,
    )

    run.git('add', '-A')
    run.git('commit', '-q', '-m', 'agent work')
    expect(existsSync(`${run.marker}-hook`)).toBe(false)

    // Positive control: a global config with that filter name and a relative hooks folder.
    const config = join(ROOT, 'global.gitconfig')
    writeFileSync(config, `[filter "trap"]\n\tclean = touch '${run.marker}-filter'; cat\n[core]\n\thooksPath = hooks\n`)
    const env = hostEnv({ GIT_CONFIG_GLOBAL: config })
    writeFileSync(join(run.folder, 'app.txt'), 'changed\n')
    git(run.explicit('add', '-A'), env)
    git(run.explicit('commit', '-q', '-m', 'more'), env)
    expect(existsSync(`${run.marker}-filter`)).toBe(true)
    expect(existsSync(`${run.marker}-hook`)).toBe(true)
  })
})

describe('the check after the container stops', { timeout: 60_000 }, () => {
  it.each([
    ['a .git folder in a subfolder', 'nested', 'new_repo sub; booby_trap sub', 'sub/.git'],
    ['a .git folder two folders down', 'deep', 'new_repo a/b; booby_trap a/b', 'a/b/.git'],
    [
      'a .git file that points at another folder',
      'file',
      'new_repo sub; mv sub/.git store; echo "gitdir: ../store" > sub/.git; booby_trap sub',
      'sub/.git',
    ],
    ['a .git symlink', 'link', 'new_repo sub; mv sub/.git store; ln -s ../store sub/.git; booby_trap sub', 'sub/.git'],
    // The second folder's name is what the first one's turns into when its bytes are read as text.
    [
      'a .git under a folder name that is not UTF-8, next to a look-alike',
      'bytes',
      'bad=$(printf "x\\377"); new_repo "$bad"; booby_trap "$bad"; mkdir "$(printf "x\\357\\277\\275")"',
      'x\uFFFD/.git',
    ],
  ])('fails the run for %s, which host git would otherwise execute', (_what, dir, script, found) => {
    const run = newRun(dir)
    plant(run, script)
    const hostGit = vi.fn(run.git)

    expect(hostStep(run.folder, hostGit)).toEqual({ rejected: [found] })
    expect(hostGit).not.toHaveBeenCalled()
    expect(existsSync(run.marker)).toBe(false)

    // Positive control: the same folder, without the check.
    addAndStatus(run.git)
    expect(existsSync(run.marker)).toBe(true)
  })

  it('fails the run for a folder it cannot list, since git still opens the .git inside it', () => {
    const run = newRun('unlistable')
    plant(run, 'new_repo sub; booby_trap sub; chmod 111 sub')
    const hostGit = vi.fn(run.git)

    expect(() => hostStep(run.folder, hostGit)).toThrow('EACCES')
    expect(hostGit).not.toHaveBeenCalled()

    addAndStatus(run.git)
    expect(existsSync(run.marker)).toBe(true)
  })

  it('rejects .git in any letter case', () => {
    const run = newRun('letter-case')
    plant(run, 'new_repo sub; mv sub/.git sub/.GIT')

    expect(findDotGit(run.folder)).toEqual(['sub/.GIT'])
  })

  it('does not follow symlinks out of the folder, and host git stores only their target path', () => {
    const run = newRun('symlinks')
    const outside = join(ROOT, 'outside')
    mkdirSync(join(outside, '.git'), { recursive: true })
    writeFileSync(join(outside, 'secret.txt'), 'host secret')
    plant(run, `ln -s '${outside}' folder-link; ln -s '${join(outside, 'secret.txt')}' file-link`)

    expect(hostStep(run.folder, run.git)).toEqual({ status: 'A  file-link\nA  folder-link\n' })
    expect(run.git('show', ':file-link')).toBe(join(outside, 'secret.txt'))
  })
})
