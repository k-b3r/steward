import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { checkHead, makeContainers, podmanCli, type ProjectDeps } from '../../src/modules/runner'
import type { Job } from '../../src/modules/jobs'

// The install and check containers with real rootless podman: what each reaches and sees. No model, no login.

// docker.io/alpine/git v2.52.0, as in containers.int.test.ts: it has sh and wget.
const IMAGE = 'docker.io/alpine/git@sha256:4a0e72d49596a1f5d3701aeedafdadc5c0da4062be4657c7bdc4017387f591cc'
const ROOT = mkdtempSync(join(tmpdir(), 'steward-checks-'))
const INSTANCE = `it-${randomBytes(4).toString('hex')}`
const RUN = { jobId: randomUUID(), runId: randomUUID() }

const { PATH = '', HOME = '', XDG_RUNTIME_DIR } = process.env
const containers = makeContainers({
  podman: podmanCli({ PATH, HOME, XDG_RUNTIME_DIR }),
  instance: INSTANCE,
  image: IMAGE,
  guardRules: readFileSync(new URL('../../deploy/guard.nft', import.meta.url), 'utf8'),
  now: Date.now,
})
const deps: ProjectDeps = {
  git: { PATH },
  containers,
  instance: INSTANCE,
  image: IMAGE,
  uid: process.getuid?.() ?? 0,
  gid: process.getgid?.() ?? 0,
  now: Date.now,
}

const git = (args: string[]) =>
  execFileSync('git', args, {
    cwd: ROOT,
    env: { PATH, HOME: ROOT, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    stdio: 'pipe',
  })

beforeAll(() => {
  if (spawnSync('podman', ['image', 'exists', IMAGE]).status !== 0) {
    execFileSync('podman', ['pull', '--quiet', IMAGE], { stdio: 'pipe', timeout: 240_000 })
  }
}, 300_000)

afterAll(async () => {
  await containers.removeLeftovers()
  rmSync(ROOT, { recursive: true, force: true })
}, 60_000)

describe('the install and check containers', { timeout: 90_000 }, () => {
  it('give the install the network, each check none, and both only a clean export of the commit', async () => {
    const folder = join(ROOT, 'work')
    const gitDir = join(ROOT, 'git')
    git(['init', '--quiet', folder])
    writeFileSync(join(folder, 'app.txt'), 'committed\n')
    git(['-C', folder, 'add', '-A'])
    git(['-C', folder, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--quiet', '-m', 'one'])
    renameSync(join(folder, '.git'), gitDir)
    writeFileSync(join(folder, 'uncommitted.txt'), 'x\n')
    await containers.startGuard(RUN, 80)
    const online = 'wget -q -T 10 -O /dev/null https://github.com'
    const step = {
      run: RUN,
      copy: { folder, gitDir, branch: 'TST-1', base: '0'.repeat(40) },
      dir: join(ROOT, 'step'),
      deadline: Date.now() + 80_000,
    }

    const result = await checkHead(deps, step, {
      install: ['sh', '-ec', `for i in 1 2 3; do ${online} && break; sleep 1; done; ${online}; echo ok > installed`],
      checks: [
        ['sh', '-c', `! ${online}`],
        ['sh', '-c', 'ls; echo "CI=$CI HOME=$HOME logins=$ANTHROPIC_OAUTH_TOKEN$OPENCODE_API_KEY."; exit 7'],
      ],
    })

    expect(result).toMatchObject({ ok: false, error: { step: 'check', exitCode: 7, timedOut: false } })
    const output = !result.ok && result.error.code === 'command-failed' ? result.error.output : ''
    expect(output).toBe('app.txt\ninstalled\nCI=true HOME=/home/pi logins=.\n\n')
    expect(statSync(join(ROOT, 'step', 'src', 'installed')).uid).toBe(deps.uid)
    await containers.kill({ id: RUN.jobId, runId: RUN.runId } as Job)
  })
})
