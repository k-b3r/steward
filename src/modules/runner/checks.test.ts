import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { checkHead, installCopy, type ProjectDeps } from './checks'
import { makeContainers } from './containers'
import type { RunCopy } from './host-git'
import type { Podman, PodmanResult } from './podman-cli'

// Real git in temp folders, and a stand-in for the podman client: no container is started.
const ROOT = mkdtempSync(join(tmpdir(), 'checks-'))
afterAll(() => rmSync(ROOT, { recursive: true, force: true }))

const PATH = process.env.PATH ?? ''
const RUN = { jobId: '11111111-1111-4111-8111-111111111111', runId: '22222222-2222-4222-8222-222222222222' }
const COMMANDS = {
  install: ['pnpm', 'install', '--frozen-lockfile'],
  checks: [
    ['pnpm', 'lint'],
    ['pnpm', 'test'],
  ],
}

const git = (args: string[]) =>
  execFileSync('git', args, {
    cwd: ROOT,
    env: { PATH, HOME: ROOT, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    stdio: 'pipe',
  })

let counter = 0
/** A run's copy with one commit, and an uncommitted change and file that the checks must not see. */
function makeCopy(): RunCopy & { dir: string } {
  const run = join(ROOT, `run-${(counter += 1)}`)
  const [folder, gitDir] = [join(run, 'work'), join(run, 'git')]
  git(['init', '--quiet', folder])
  writeFileSync(join(folder, 'app.txt'), 'committed\n')
  git(['-C', folder, 'add', '-A'])
  git(['-C', folder, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--quiet', '-m', 'one'])
  renameSync(join(folder, '.git'), gitDir)
  writeFileSync(join(folder, 'app.txt'), 'uncommitted\n')
  mkdirSync(join(folder, 'node_modules'))
  return { folder, gitDir, branch: 'TST-1', base: '0'.repeat(40), dir: join(run, 'step') }
}

type Box = { args: string[]; logins: unknown; files: string[]; app: string }

const ok: PodmanResult = { code: 0, stdout: '', stderr: '', timedOut: false }

/** Answers each container from `exits` by its command, and notes what it mounted. */
function setup(exits: Record<string, Partial<PodmanResult>> = {}, now: () => number = () => 0) {
  const boxes: Box[] = []
  const inside = (box: Box) => box.args.slice(box.args.indexOf('img') + 1).join(' ')
  const podman: Podman = (args, call) => {
    if (args[0] === 'inspect') return Promise.resolve({ ...ok, stdout: '4242\n' })
    if (args[0] === 'ps') return Promise.resolve({ ...ok, stdout: '[]' })
    if (args[0] !== 'run' || args.includes('--detach')) return Promise.resolve(ok)
    const folder =
      args.find((arg) => arg.endsWith(':/workspace'))?.slice('--volume='.length, -':/workspace'.length) ?? ''
    const box = {
      args,
      logins: call.env,
      files: readdirSync(folder).sort(),
      app: readFileSync(join(folder, 'app.txt'), 'utf8'),
    }
    boxes.push(box)
    return Promise.resolve({ ...ok, ...exits[inside(box)] })
  }
  const containers = makeContainers({ podman, instance: 'personal', image: 'img', guardRules: 'rules', now })
  const deps: ProjectDeps = { git: { PATH }, containers, instance: 'personal', image: 'img', uid: 1000, gid: 1000, now }
  return { deps, containers, boxes, ran: () => boxes.map(inside) }
}

const stepOf = (copy: RunCopy & { dir: string }, deadline = 600_000) => ({ run: RUN, copy, dir: copy.dir, deadline })
const volumes = (box: Box) => box.args.filter((arg) => arg.startsWith('--volume='))

describe('checkHead', () => {
  it('installs a clean export with the network guard, then runs each check with no network, never with a login', async () => {
    const copy = makeCopy()
    const { deps, containers, boxes, ran } = setup()
    await containers.startGuard(RUN, 600)

    await expect(checkHead(deps, stepOf(copy), COMMANDS)).resolves.toEqual({ ok: true })

    expect(ran()).toEqual(['pnpm install --frozen-lockfile', 'pnpm lint', 'pnpm test'])
    expect(boxes.map((box) => box.args.find((arg) => arg.startsWith('--network=')))).toEqual([
      `--network=container:steward-personal-guard-${RUN.runId}`,
      '--network=none',
      '--network=none',
    ])
    for (const box of boxes) {
      expect(box.logins).toBeUndefined()
      expect(box.args.join(' ')).not.toMatch(/ANTHROPIC|OPENCODE/)
      expect(volumes(box)).toEqual([
        `--volume=${join(copy.dir, 'src')}:/workspace`,
        `--volume=${join(copy.dir, 'home')}:/home/pi`,
      ])
      expect([box.files, box.app]).toEqual([['app.txt'], 'committed\n'])
    }
  })

  it('stops at the first failing check and answers with its command, exit code and output', async () => {
    const { deps, containers, ran } = setup({
      'pnpm lint': { code: 1, stdout: `${'x'.repeat(20_000)}lint failed\n`, stderr: 'why\n' },
    })
    await containers.startGuard(RUN, 600)

    const result = await checkHead(deps, stepOf(makeCopy()), COMMANDS)

    expect(ran()).toEqual(['pnpm install --frozen-lockfile', 'pnpm lint'])
    expect(result).toEqual({
      ok: false,
      error: {
        code: 'command-failed',
        step: 'check',
        command: ['pnpm', 'lint'],
        exitCode: 1,
        timedOut: false,
        aborted: false,
        output: expect.stringMatching(/^x+lint failed\n\nwhy\n$/) as string,
      },
    })
    expect(!result.ok && result.error.code === 'command-failed' && result.error.output.length).toBe(12_000 + 5)
  })

  it('runs no check after a failed install', async () => {
    const { deps, containers, ran } = setup({ 'pnpm install --frozen-lockfile': { code: 1 } })
    await containers.startGuard(RUN, 600)

    const result = await checkHead(deps, stepOf(makeCopy()), COMMANDS)

    expect(ran()).toEqual(['pnpm install --frozen-lockfile'])
    expect(result).toMatchObject({ ok: false, error: { step: 'install', exitCode: 1 } })
  })

  it('gives each container the time left, and starts none when it is up', async () => {
    let time = 0
    const { deps, containers, boxes } = setup({}, () => (time += 100_000))
    await containers.startGuard(RUN, 600)

    const result = await checkHead(deps, stepOf(makeCopy(), 450_000), COMMANDS)

    const limits = boxes.map((box) => box.args.find((arg) => arg.startsWith('--timeout=')))
    expect(limits).toEqual(['--timeout=350', '--timeout=50'])
    expect(result).toMatchObject({ ok: false, error: { command: ['pnpm', 'test'], timedOut: true, exitCode: null } })
  })

  it('exports nothing and starts nothing when the copy holds a .git', async () => {
    const copy = makeCopy()
    const { deps, boxes } = setup()
    mkdirSync(join(copy.folder, '.git'))

    await expect(checkHead(deps, stepOf(copy), COMMANDS)).resolves.toEqual({
      ok: false,
      error: { code: 'dot-git', paths: ['.git'] },
    })
    expect(boxes).toEqual([])
    expect(existsSync(join(copy.dir, 'src'))).toBe(false)
  })

  it('refuses a step folder that already exists, so HOME and the export are new', async () => {
    const copy = makeCopy()
    mkdirSync(copy.dir)

    await expect(checkHead(setup().deps, stepOf(copy), COMMANDS)).rejects.toThrow('EEXIST')
  })
})

describe('installCopy', () => {
  it("installs on the agent's copy with the network guard and its own HOME, with no login", async () => {
    const copy = makeCopy()
    const { deps, containers, boxes } = setup()
    await containers.startGuard(RUN, 600)

    await expect(installCopy(deps, stepOf(copy), COMMANDS.install)).resolves.toEqual({ ok: true })

    expect(boxes.map((box) => [volumes(box), box.app, box.logins])).toEqual([
      [
        [`--volume=${copy.folder}:/workspace`, `--volume=${join(copy.dir, 'home')}:/home/pi`],
        'uncommitted\n',
        undefined,
      ],
    ])
  })

  it.each(['folder', 'gitDir'] as const)(
    'makes no step folder inside the %s of the copy, for a HOME or an export',
    async (inside) => {
      const copy = makeCopy()
      const step = { ...stepOf(copy), dir: join(copy[inside], 'step') }
      const { deps, boxes } = setup()

      await expect(installCopy(deps, step, COMMANDS.install)).rejects.toThrow('outside')
      await expect(checkHead(deps, step, COMMANDS)).rejects.toThrow('outside')

      expect([existsSync(step.dir), boxes]).toEqual([false, []])
    },
  )

  it('makes nothing for a relative step folder', async () => {
    const step = { ...stepOf(makeCopy()), dir: 'relative-step' }

    await expect(installCopy(setup().deps, step, COMMANDS.install)).rejects.toThrow('absolute')

    expect(existsSync('relative-step')).toBe(false)
  })

  it('fails the run when the install left a .git in the copy', async () => {
    const copy = makeCopy()
    const { deps, containers } = setup()
    await containers.startGuard(RUN, 600)
    deps.containers = {
      run: async (...args) => {
        const result = await containers.run(...args)
        mkdirSync(join(copy.folder, 'node_modules', 'dep', '.git'), { recursive: true })
        return result
      },
    }

    await expect(installCopy(deps, stepOf(copy), COMMANDS.install)).resolves.toEqual({
      ok: false,
      error: { code: 'dot-git', paths: ['node_modules/dep/.git'] },
    })
  })
})
