import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  AGENT_LOGIN_ENV,
  AGENT_PATHS,
  agentRunArgs,
  containerName,
  GUARD_DNS,
  guardRunArgs,
  projectRunArgs,
  RUN_LABELS,
  type AgentRunInput,
  type ContainerKind,
  type ProjectRunInput,
} from './container-args'

const JOB = '11111111-1111-4111-8111-111111111111'
const RUN = '22222222-2222-4222-8222-222222222222'

const BASE: AgentRunInput = {
  instance: 'personal',
  jobId: JOB,
  runId: RUN,
  image: 'localhost/steward-pi:1.12.0',
  copyDir: '/home/kim/steward/runs/personal/run/work',
  gitDir: '/home/kim/steward/runs/personal/run/git',
  homeDir: '/home/kim/steward/runs/personal/run/home',
  uid: 1000,
  gid: 1000,
  timeoutSeconds: 3300,
  model: 'anthropic/claude-sonnet-5-6',
  extension: '/home/pi/.pi/agent/extensions/subagent/index.ts',
  prompt: 'Fix the failing test',
}

const args = (overrides: Partial<AgentRunInput> = {}) => agentRunArgs({ ...BASE, ...overrides })

describe('containerName', () => {
  it('names a container by instance, kind and run, so two runs of a job never share one', () => {
    expect(containerName('agent', { instance: 'personal', runId: RUN })).toBe(`steward-personal-agent-${RUN}`)
    expect(containerName('guard', { instance: 'personal', runId: RUN })).toBe(`steward-personal-guard-${RUN}`)
    expect(containerName('agent', { instance: 'personal', runId: JOB })).not.toBe(
      containerName('agent', { instance: 'personal', runId: RUN }),
    )
  })

  it('refuses an instance or run id that would make a bad name', () => {
    expect(() => containerName('agent', { instance: 'Personal', runId: RUN })).toThrow(RangeError)
    expect(() => containerName('agent', { instance: 'personal', runId: 'a b' })).toThrow(RangeError)
    expect(() => containerName('agent', { instance: 'personal', runId: '-x' })).toThrow(RangeError)
  })

  it('refuses a run id that would put anything but lower-case letters, digits or hyphens in the name', () => {
    for (const runId of ['A.B', 'ABC', 'a_b', 'a.b']) {
      expect(() => containerName('agent', { instance: 'personal', runId }), runId).toThrow(RangeError)
      expect(() => containerName('guard', { instance: 'personal', runId }), runId).toThrow(RangeError)
    }
  })

  it('names the guard that agentRunArgs joins for the run', () => {
    const guard = containerName('guard', { instance: BASE.instance, runId: RUN })
    expect(args()).toContain(`--userns=container:${guard}`)
    expect(args()).toContain(`--network=container:${guard}`)
  })

  it('keeps the longest name, a 31-letter instance with an install container, within 84 characters', () => {
    const longest = containerName('install', { instance: 'a'.repeat(31), runId: RUN })
    expect(longest).toBe(`steward-${'a'.repeat(31)}-install-${RUN}`)
    expect(longest.length).toBe(84)
  })

  it('refuses a kind it does not know', () => {
    expect(() => containerName('spy' as ContainerKind, { instance: 'personal', runId: RUN })).toThrow(RangeError)
  })
})

describe('guardRunArgs', () => {
  const guard = { instance: 'personal', jobId: JOB, runId: RUN, image: BASE.image, timeoutSeconds: 3300 }

  it('builds a detached, IPv4-only guard that only sleeps, with the labels, limits and no extra rights', () => {
    expect(guardRunArgs(guard)).toEqual([
      'run',
      '--detach',
      '--rm',
      '--pull=never',
      `--name=steward-personal-guard-${RUN}`,
      '--label=steward.instance=personal',
      `--label=steward.job=${JOB}`,
      `--label=steward.run=${RUN}`,
      '--userns=keep-id',
      `--network=pasta:-4,--dns-forward,${GUARD_DNS}`,
      `--dns=${GUARD_DNS}`,
      '--cpus=2',
      '--memory=4096m',
      '--pids-limit=1024',
      '--timeout=3300',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--http-proxy=false',
      '--env-host=false',
      '--entrypoint=sleep',
      BASE.image,
      'inf',
    ])
  })

  it.each([{ instance: 'A' }, { jobId: '-x' }, { runId: 'A' }, { timeoutSeconds: 0 }, { image: '--privileged' }])(
    'refuses a guard input that would break a podman flag or label: %j',
    (bad) => {
      expect(() => guardRunArgs({ ...guard, ...bad })).toThrow(RangeError)
    },
  )
})

describe('agentRunArgs', () => {
  it('builds the exact argv for a fresh run', () => {
    expect(args()).toEqual([
      'run',
      '--rm',
      '--pull=never',
      `--name=steward-personal-agent-${RUN}`,
      `--label=steward.instance=personal`,
      `--label=steward.job=${JOB}`,
      `--label=steward.run=${RUN}`,
      `--userns=container:steward-personal-guard-${RUN}`,
      `--network=container:steward-personal-guard-${RUN}`,
      '--user=1000:1000',
      '--cpus=2',
      '--memory=4096m',
      '--pids-limit=1024',
      '--timeout=3300',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--http-proxy=false',
      '--env-host=false',
      '--volume=/home/kim/steward/runs/personal/run/work:/workspace',
      '--volume=/home/kim/steward/runs/personal/run/git:/gitdir:ro',
      '--volume=/home/kim/steward/runs/personal/run/home:/home/pi',
      '--workdir=/workspace',
      '--env=HOME=/home/pi',
      '--env=GIT_DIR=/gitdir',
      '--env=GIT_WORK_TREE=/workspace',
      '--env=npm_config_store_dir=/workspace/node_modules/.pnpm-store',
      '--env=ANTHROPIC_OAUTH_TOKEN',
      '--env=OPENCODE_API_KEY',
      'localhost/steward-pi:1.12.0',
      'pi',
      '--mode',
      'json',
      '-p',
      '--no-approve',
      '--model',
      'anthropic/claude-sonnet-5-6',
      '-e',
      '/home/pi/.pi/agent/extensions/subagent/index.ts',
      '--',
      'Fix the failing test',
    ])
  })

  it('adds --continue for a fix round, before the prompt and after --no-approve', () => {
    const withContinue = args({ continuing: true })
    expect(withContinue).toContain('--continue')
    expect(withContinue.indexOf('--continue')).toBe(withContinue.indexOf('--no-approve') + 1)
    expect(withContinue.indexOf('--continue')).toBeLessThan(withContinue.indexOf('--'))
    expect(args({ continuing: false })).not.toContain('--continue')
  })

  it('puts the prompt last, after --, so a leading dash or @ is text and not an option or file', () => {
    for (const prompt of ['-p --help', '@ticket.md please', '--model anthropic/claude-sonnet-5-6', 'line\nline']) {
      const built = args({ prompt })
      expect(built.at(-1)).toBe(prompt)
      expect(built.at(-2)).toBe('--')
      expect(built.filter((arg) => arg === '--')).toHaveLength(1)
    }
  })

  it('passes the two logins by name only, never with a value, from the podman client env', () => {
    expect(AGENT_LOGIN_ENV).toEqual(['ANTHROPIC_OAUTH_TOKEN', 'OPENCODE_API_KEY'])
    const env = args().filter((arg) => arg.startsWith('--env='))
    expect(env).toEqual([
      '--env=HOME=/home/pi',
      '--env=GIT_DIR=/gitdir',
      '--env=GIT_WORK_TREE=/workspace',
      '--env=npm_config_store_dir=/workspace/node_modules/.pnpm-store',
      '--env=ANTHROPIC_OAUTH_TOKEN',
      '--env=OPENCODE_API_KEY',
    ])
    for (const name of AGENT_LOGIN_ENV) expect(args()).toContain(`--env=${name}`)
  })

  it('takes no environment from the host but the names listed, not even the proxy settings', () => {
    const built = args()
    // Verified 2027-01-02 (podman 5.7.0): without --http-proxy=false a host http_proxy enters the container.
    expect(built).toContain('--http-proxy=false')
    expect(built).toContain('--env-host=false')
    expect(
      built.some((arg) => /^--env=[A-Z0-9_]+=/.test(arg) && !/^(HOME|GIT_DIR|GIT_WORK_TREE)=/.test(arg.slice(6))),
    ).toBe(false)
  })

  it('joins the guard of its own run, never host or none', () => {
    const guard = containerName('guard', { instance: BASE.instance, runId: RUN })
    expect(guard).toBe(`steward-personal-guard-${RUN}`)
    const built = args()
    expect(built.some((arg) => arg === '--network=host' || arg === '--network=none')).toBe(false)
    expect(built.filter((arg) => arg.startsWith('--network') || arg.startsWith('--userns'))).toEqual([
      `--userns=container:${guard}`,
      `--network=container:${guard}`,
    ])
  })

  it('joins the guard of its own run, not the one of another run of the same job', () => {
    const other = '33333333-3333-4333-8333-333333333333'
    const mine = containerName('guard', { instance: BASE.instance, runId: RUN })
    const theirs = containerName('guard', { instance: BASE.instance, runId: other })
    expect(args()).toContain(`--network=container:${mine}`)
    expect(args({ runId: other })).toContain(`--network=container:${theirs}`)
    expect(args({ runId: other })).not.toContain(`--network=container:${mine}`)
  })

  it('runs as the host user, with no extra rights and a time limit', () => {
    const built = args()
    expect(built).toContain('--user=1000:1000')
    expect(built).toContain('--cap-drop=ALL')
    expect(built).toContain('--security-opt=no-new-privileges')
    expect(built).not.toContain('--privileged')
    expect(built).toContain('--timeout=3300')
    expect(built).toContain('--rm')
  })

  it('mounts the copy writable, the git dir read-only and HOME outside the copy', () => {
    const built = args()
    const volumes = built.filter((arg) => arg.startsWith('--volume='))
    expect(volumes).toEqual([
      `--volume=${BASE.copyDir}:${AGENT_PATHS.work}`,
      `--volume=${BASE.gitDir}:${AGENT_PATHS.gitDir}:ro`,
      `--volume=${BASE.homeDir}:${AGENT_PATHS.home}`,
    ])
    expect(volumes[1]).toMatch(/:ro$/)
    expect(volumes.some((volume) => volume.includes(`:${AGENT_PATHS.home}:ro`))).toBe(false)
  })

  it('labels every container with the instance, the job and the run, and never pulls an image', () => {
    const built = args()
    expect(RUN_LABELS).toEqual({ instance: 'steward.instance', job: 'steward.job', run: 'steward.run' })
    expect(built).toContain(`--label=steward.instance=personal`)
    expect(built).toContain(`--label=steward.job=${JOB}`)
    expect(built).toContain(`--label=steward.run=${RUN}`)
    expect(built).toContain('--pull=never')
  })

  it('gives the container one image, the plan limits and the model it is told', () => {
    const built = args({ model: 'opencode-go/deepseek-v4.1-flash' })
    expect(built).toContain('--cpus=2')
    expect(built).toContain('--memory=4096m')
    expect(built).toContain('--pids-limit=1024')
    expect(built).toContain('opencode-go/deepseek-v4.1-flash')
    expect(built.indexOf('opencode-go/deepseek-v4.1-flash')).toBeGreaterThan(built.indexOf(BASE.image))
    expect(built[built.indexOf(BASE.image) + 1]).toBe('pi')
  })

  it('is a pure function of its input', () => {
    const input: AgentRunInput = { ...BASE }
    expect(agentRunArgs(input)).toEqual(agentRunArgs(input))
    expect(input).toEqual(BASE)
  })
})

describe('agentRunArgs guards', () => {
  it.each(['-rm', ' steward-pi', 'steward pi', '', '--privileged', 'steward\npi'])(
    'refuses the image %j, which podman would read as an option or cannot take',
    (image) => {
      expect(() => args({ image })).toThrow(RangeError)
    },
  )

  it('accepts a pinned image reference with a registry, a tag and a digest', () => {
    expect(args({ image: 'localhost/steward-pi@sha256:abc123' })).toContain('localhost/steward-pi@sha256:abc123')
    expect(args({ image: 'ghcr.io/k-b3r/steward-pi:1.12.0' })).toContain('ghcr.io/k-b3r/steward-pi:1.12.0')
  })

  it.each(['-x', '--help', '--model', ' anthropic/claude-sonnet-5-6', 'anthropic/claude sonnet', ''])(
    'refuses the model %j, which Pi could read as a flag or is malformed',
    (model) => {
      expect(() => args({ model })).toThrow(RangeError)
    },
  )

  it.each(['runs/work', './work', '/runs/a:b', '/runs/a\nb', '', '/runs/a\0b'])(
    'refuses the copy dir %j',
    (copyDir) => {
      expect(() => args({ copyDir })).toThrow(RangeError)
    },
  )

  it.each(['runs/git', '/runs/a:b', '/runs/a\nb'])('refuses the git dir %j', (gitDir) => {
    expect(() => args({ gitDir })).toThrow(RangeError)
  })

  it.each(['runs/home', '/runs/a:b', '/home/kim/steward/runs/home\n'])('refuses the home dir %j', (homeDir) => {
    expect(() => args({ homeDir })).toThrow(RangeError)
  })

  it.each(['Personal', '1personal', 'personal_x', '', 'a'.repeat(32)])('refuses the instance %j', (instance) => {
    expect(() => args({ instance })).toThrow(RangeError)
  })

  it.each(['-x', 'a b', 'nested/slash', '', 'x'.repeat(65)])('refuses the job id %j', (jobId) => {
    expect(() => args({ jobId })).toThrow(RangeError)
  })

  it.each(['-x', 'a b', 'nested/slash', 'A.B', 'ABC', '', 'x'.repeat(65)])('refuses the run id %j', (runId) => {
    expect(() => args({ runId })).toThrow(RangeError)
  })

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('refuses the time left %s', (timeoutSeconds) => {
    expect(() => args({ timeoutSeconds })).toThrow(RangeError)
  })

  it.each([-1, 1.5, Number.NaN])('refuses the uid %s', (uid) => {
    expect(() => args({ uid })).toThrow(RangeError)
  })

  it.each([-1, 1.5, Number.NaN])('refuses the gid %s', (gid) => {
    expect(() => args({ gid })).toThrow(RangeError)
  })

  it('accepts a host uid of 0, which a test runner may have', () => {
    expect(args({ uid: 0, gid: 0 })).toContain('--user=0:0')
  })

  it.each<[string, (copy: string) => Partial<AgentRunInput>]>([
    ['the git dir is the copy', (copy) => ({ gitDir: copy })],
    ['the git dir is inside the copy', (copy) => ({ gitDir: `${copy}/git` })],
    ['the git dir is inside the copy by a .. step', (copy) => ({ gitDir: `${copy}/work/../git` })],
    ['the home is the copy', (copy) => ({ homeDir: copy })],
    ['the home is inside the copy', (copy) => ({ homeDir: `${copy}/home` })],
    ['the home is inside the copy by a .. step', (copy) => ({ homeDir: `${copy}/work/../home` })],
    ['the git dir is inside a copy with a trailing slash', (copy) => ({ copyDir: `${copy}/`, gitDir: `${copy}/git` })],
    ['the git dir is inside a copy with a .. step', (copy) => ({ copyDir: `${copy}/work/../`, gitDir: `${copy}/git` })],
  ])('refuses mounts of one run that overlap: %s', (_what, overrides) => {
    expect(() => args(overrides(BASE.copyDir))).toThrow(RangeError)
  })

  it.each<[string, (run: string) => Partial<AgentRunInput>]>([
    ['the git dir contains the home', (run) => ({ homeDir: `${run}/home`, gitDir: `${run}` })],
    ['the home contains the git dir', (run) => ({ gitDir: `${run}/git`, homeDir: `${run}` })],
    ['the copy contains the home', (run) => ({ homeDir: `${run}/work`, copyDir: `${run}/work/x` })],
    ['the home contains the copy', (run) => ({ copyDir: `${run}/home/work`, homeDir: `${run}/home` })],
    ['the copy contains the git dir', (run) => ({ copyDir: `${run}/work`, gitDir: `${run}/work/git` })],
    ['the git dir contains the copy', (run) => ({ copyDir: `${run}/git/work`, gitDir: `${run}/git` })],
    ['the git dir is the home', (run) => ({ homeDir: `${run}/same`, gitDir: `${run}/same` })],
    ['the git dir contains the home by a .. step', (run) => ({ homeDir: `${run}/home`, gitDir: `${run}/work/..` })],
  ])('refuses any two of the three mounts overlapping: %s', (_what, overrides) => {
    expect(() => args(overrides('/home/kim/steward/runs/personal/run'))).toThrow(RangeError)
  })

  it('accepts a copy path written with a trailing slash or a .. step that ends at the copy', () => {
    for (const copyDir of [`${BASE.copyDir}/`, `${BASE.copyDir}/x/..`]) {
      expect(args({ copyDir })).toContain(`--volume=${copyDir}:${AGENT_PATHS.work}`)
    }
  })

  it('accepts a sibling folder whose name only starts with the copy path', () => {
    const gitDir = `${BASE.copyDir}2/git`
    expect(args({ gitDir })).toContain(`--volume=${gitDir}:/gitdir:ro`)
  })

  it.each(['extensions/index.ts', '/ext with space/index.ts', '/ext\nindex.ts', '/ext/index.ts\n', ''])(
    'refuses the extension path %j',
    (extension) => {
      expect(() => args({ extension })).toThrow(RangeError)
    },
  )

  it.each(['', 'has \0 a nul'])('refuses the prompt %j', (prompt) => {
    expect(() => args({ prompt })).toThrow(RangeError)
  })
})

describe('projectRunArgs', () => {
  const project: ProjectRunInput = {
    instance: 'personal',
    jobId: JOB,
    runId: RUN,
    image: BASE.image,
    folder: '/r/check/src',
    homeDir: '/r/check/home',
    uid: 1000,
    gid: 1000,
    timeoutSeconds: 600,
    command: ['pnpm', 'check'],
  }
  const built = (kind: 'install' | 'check', overrides: Partial<ProjectRunInput> = {}) =>
    projectRunArgs(kind, { ...project, ...overrides })
  const guard = `steward-personal-guard-${RUN}`

  it('runs a check with no network, no login and no git dir, as the host user, on the folder and its own HOME', () => {
    expect(built('check')).toEqual([
      'run',
      '--rm',
      '--pull=never',
      `--name=steward-personal-check-${RUN}`,
      '--label=steward.instance=personal',
      `--label=steward.job=${JOB}`,
      `--label=steward.run=${RUN}`,
      '--userns=keep-id',
      '--network=none',
      '--user=1000:1000',
      '--cpus=2',
      '--memory=4096m',
      '--pids-limit=1024',
      '--timeout=600',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--http-proxy=false',
      '--env-host=false',
      '--volume=/r/check/src:/workspace',
      '--volume=/r/check/home:/home/pi',
      '--workdir=/workspace',
      '--env=HOME=/home/pi',
      '--env=CI=true',
      '--env=npm_config_store_dir=/workspace/node_modules/.pnpm-store',
      '--entrypoint=',
      BASE.image,
      'pnpm',
      'check',
    ])
  })

  it('runs an install behind the guard of its run, with the same mounts and no login', () => {
    const install = built('install', { command: ['pnpm', 'install', '--frozen-lockfile'] })

    expect(install).toContain(`--name=steward-personal-install-${RUN}`)
    expect(install.filter((arg) => arg.startsWith('--network') || arg.startsWith('--userns'))).toEqual([
      `--userns=container:${guard}`,
      `--network=container:${guard}`,
    ])
    expect(install.filter((arg) => arg.startsWith('--env=')).sort()).toEqual(
      built('check')
        .filter((arg) => arg.startsWith('--env='))
        .sort(),
    )
    expect(install.slice(-3)).toEqual(['pnpm', 'install', '--frozen-lockfile'])
  })

  it('passes the command after the image as it is, so a part that looks like an option stays with it', () => {
    const args = built('check', { command: ['sh', '--network=host', '--env=ANTHROPIC_OAUTH_TOKEN'] })

    expect(args.indexOf(BASE.image)).toBeLessThan(args.indexOf('--network=host'))
    expect(args.slice(args.indexOf(BASE.image) + 1)).toEqual(['sh', '--network=host', '--env=ANTHROPIC_OAUTH_TOKEN'])
  })

  it.each<[string, Partial<ProjectRunInput>]>([
    ['no command', { command: [] }],
    ['an empty program', { command: [''] }],
    ['a NUL in a part', { command: ['pnpm', 'a\0'] }],
    ['HOME inside the folder', { homeDir: '/r/check/src/home' }],
    ['the folder inside HOME', { homeDir: '/r/check' }],
    ['a relative folder', { folder: 'src' }],
    ['a HOME with a colon', { homeDir: '/r/a:b' }],
    ['a bad job id', { jobId: '-x' }],
    ['a bad run id', { runId: 'A' }],
    ['a bad instance', { instance: 'A' }],
    ['no time left', { timeoutSeconds: 0 }],
    ['a negative uid', { uid: -1 }],
    ['an image that reads as an option', { image: '--privileged' }],
  ])('refuses %s', (_what, overrides) => {
    expect(() => built('check', overrides)).toThrow(RangeError)
  })
})

describe('deploy/guard.nft', () => {
  const rules = readFileSync(new URL('../../../deploy/guard.nft', import.meta.url), 'utf8')

  it('rejects every range the plan lists and accepts port 53 of the DNS address only', () => {
    const rejected = [...rules.matchAll(/ip6? daddr (\S+) counter reject/g)].map((match) => match[1])
    expect(rejected).toEqual(
      '0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.168.0.0/16 198.18.0.0/15 224.0.0.0/3 ::1 fc00::/7 fe80::/10 ff00::/8'.split(
        ' ',
      ),
    )
    const accepted = rules.split('\n').filter((line) => / accept$/.test(line.trim()))
    expect(accepted.map((line) => line.trim())).toEqual([
      'oifname "lo" accept',
      `ip daddr ${GUARD_DNS} udp dport 53 accept`,
      `ip daddr ${GUARD_DNS} tcp dport 53 accept`,
    ])
  })

  it('accepts DNS before it rejects the range the DNS address is in', () => {
    const range = rules.indexOf('ip daddr 169.254.0.0/16 counter reject')
    for (const protocol of ['udp', 'tcp']) {
      const accept = rules.indexOf(`ip daddr ${GUARD_DNS} ${protocol} dport 53 accept`)
      expect(accept).toBeGreaterThan(-1)
      expect(accept).toBeLessThan(range)
    }
  })

  it('changes only its own table, so it can never wipe other rules', () => {
    const statements = rules.split('\n').filter((line) => /^\s*(add|flush|delete|table)\b/.test(line))
    expect(statements).toEqual([
      'add table inet steward_guard',
      'flush table inet steward_guard',
      'table inet steward_guard {',
    ])
  })
})
