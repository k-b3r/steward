import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { agentRunArgs, containerName, makeContainers, podmanCli, type Containers } from '../../src/modules/runner'
import type { Job } from '../../src/modules/jobs'
import { delay } from '../../src/platform/delay'

// The runner's containers with real rootless podman: what the network guard closes, and what a removal takes.
// No model, no login. The instance names are random, so no container of a real steward is ever touched.

// docker.io/alpine/git v2.52.0, as in agent-folder.int.test.ts: it has sh, nc and wget.
const IMAGE = 'docker.io/alpine/git@sha256:4a0e72d49596a1f5d3701aeedafdadc5c0da4062be4657c7bdc4017387f591cc'
const ROOT = mkdtempSync(join(tmpdir(), 'steward-containers-'))
const INSTANCE = `it-${randomBytes(4).toString('hex')}`
const OTHER_INSTANCE = `it-${randomBytes(4).toString('hex')}`
const JOB = randomUUID()

const { PATH = '', HOME = '', XDG_RUNTIME_DIR } = process.env
const podman = podmanCli({ PATH, HOME, XDG_RUNTIME_DIR })
const make = (instance: string): Containers =>
  makeContainers({
    podman,
    instance,
    image: IMAGE,
    guardRules: readFileSync(new URL('../../deploy/guard.nft', import.meta.url), 'utf8'),
    now: Date.now,
  })
const containers = make(INSTANCE)
const others = make(OTHER_INSTANCE)

/** The agent's own podman arguments, with a shell script in place of Pi. */
function boxArgs(instance: string, runId: string, script: string, timeoutSeconds = 60) {
  const args = agentRunArgs({
    instance,
    jobId: JOB,
    runId,
    image: IMAGE,
    copyDir: join(ROOT, 'work'),
    gitDir: join(ROOT, 'git'),
    homeDir: join(ROOT, 'home'),
    uid: process.getuid?.() ?? 0,
    gid: process.getgid?.() ?? 0,
    timeoutSeconds,
    model: 'none/none',
    extension: '/none',
    prompt: 'none',
  })
  return [...args.slice(0, args.indexOf(IMAGE)), '--entrypoint=sh', IMAGE, '-c', script]
}

const namesOf = (instance: string) =>
  execFileSync('podman', ['ps', '--all', '--format={{.Names}}', `--filter=label=steward.instance=${instance}`], {
    encoding: 'utf8',
  })
    .split('\n')
    .filter(Boolean)
    .sort()
const namesFor = (instance: string, runId: string) =>
  (['agent', 'guard'] as const).map((kind) => containerName(kind, { instance, runId }))

/** One line per target: `open` when a TCP connection to it succeeds, else `closed`. */
const probe = (targets: string[]) =>
  `for t in ${targets.join(' ')}; do nc -w 3 "\${t%:*}" "\${t#*:}" </dev/null >/dev/null 2>&1 && echo "open $t" || echo "closed $t"; done`

/** The router this machine uses, from the kernel's route table (little-endian hex). */
function gateway(): string {
  const route = readFileSync('/proc/net/route', 'utf8')
    .split('\n')
    .map((line) => line.split('\t'))
    .find((fields) => fields[1] === '00000000')
  const hex = route?.[2] ?? ''
  return [6, 4, 2, 0].map((at) => parseInt(hex.slice(at, at + 2), 16)).join('.')
}

let server: Server
/** A service on this machine, by every IPv4 address it has and by podman's name for the host. */
let hostTargets: string[]

beforeAll(async () => {
  if (spawnSync('podman', ['image', 'exists', IMAGE]).status !== 0) {
    execFileSync('podman', ['pull', '--quiet', IMAGE], { stdio: 'pipe', timeout: 240_000 })
  }
  execFileSync('mkdir', [join(ROOT, 'work'), join(ROOT, 'git'), join(ROOT, 'home')])
  server = createServer((socket) => {
    socket.on('error', () => undefined)
    socket.end('here\n')
  })
  await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve))
  const { port } = server.address() as { port: number }
  const addresses = Object.values(networkInterfaces())
    .flatMap((list) => list ?? [])
    .filter((address) => address.family === 'IPv4' && !address.internal)
    .map((address) => address.address)
  hostTargets = ['host.containers.internal', ...addresses].map((host) => `${host}:${String(port)}`)
}, 300_000)

afterAll(async () => {
  await containers.removeLeftovers()
  await others.removeLeftovers()
  server.close()
  rmSync(ROOT, { recursive: true, force: true })
}, 60_000)

describe('the network guard', { timeout: 90_000 }, () => {
  it('closes this machine, the router, the LAN and Tailscale ranges, and leaves public HTTPS open', async () => {
    // Positive control: the same pasta network without rules reaches a service on this machine. The server
    // runs in this process, so the probe must not block it.
    const plain = await podman(
      ['run', '--rm', '--pull=never', '--network=pasta:-4', '--entrypoint=sh', IMAGE, '-c', probe(hostTargets)],
      { timeoutMs: 60_000 },
    )
    expect(plain.stdout, plain.stderr).toMatch(/^open /m)

    const runId = randomUUID()
    const run = { jobId: JOB, runId }
    await containers.startGuard(run, 80)
    const closed = [
      ...hostTargets,
      `${gateway()}:80`,
      '10.255.255.254:80',
      '100.100.100.100:80',
      '169.254.169.254:80',
      '172.31.255.254:80',
      '192.168.255.254:80',
    ]
    const seen = await containers.run(
      run,
      boxArgs(
        INSTANCE,
        runId,
        `${probe(closed)}
         for i in 1 2 3; do wget -q -T 10 -O /dev/null https://github.com && echo https-open && break; done
         grep CapEff /proc/self/status`,
      ),
    )

    expect(
      seen.stdout.split('\n').filter((line) => /^(open|closed) /.test(line)),
      seen.stderr,
    ).toEqual(closed.map((target) => `closed ${target}`))
    expect(seen.stdout).toContain('https-open')
    // No capability, so the rules cannot be changed from inside.
    expect(seen.stdout).toMatch(/CapEff:\s+0{16}/)

    // The rules refused those packets, not a missing route: their counters moved.
    const guard = containerName('guard', { instance: INSTANCE, runId })
    const pid = execFileSync('podman', ['inspect', '--format={{.State.Pid}}', guard], { encoding: 'utf8' }).trim()
    const ruleset = execFileSync('podman', ['unshare', 'nsenter', '-t', pid, '-n', 'nft', 'list', 'ruleset'], {
      encoding: 'utf8',
    })
    for (const range of ['10.0.0.0/8', '100.64.0.0/10', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16']) {
      expect(ruleset, range).toMatch(new RegExp(`${range.replaceAll('.', '\\.')} counter packets [1-9]`))
    }
    await containers.kill({ id: JOB, runId } as Job)
  })
})

describe('removal by label', { timeout: 90_000 }, () => {
  it("takes one run's containers and no other run's or instance's, also ones another process started", async () => {
    const [first, second] = [randomUUID(), randomUUID()]
    const runs = [
      { instance: INSTANCE, runId: first, starter: containers },
      { instance: INSTANCE, runId: second, starter: containers },
      // The same run id under another instance name.
      { instance: OTHER_INSTANCE, runId: first, starter: others },
    ]
    const boxes = []
    for (const { instance, runId, starter } of runs) {
      await starter.startGuard({ jobId: JOB, runId }, 80)
      boxes.push(starter.run({ jobId: JOB, runId }, boxArgs(instance, runId, 'sleep 70')))
    }
    const all = (instance: string, ...ids: string[]) => ids.flatMap((id) => namesFor(instance, id)).sort()
    for (let i = 0; i < 100 && namesOf(INSTANCE).length + namesOf(OTHER_INSTANCE).length < 6; i++) await delay(100)
    expect(namesOf(INSTANCE)).toEqual(all(INSTANCE, first, second))

    // A new object, like a worker that restarted: it knows the containers by their labels only.
    await make(INSTANCE).kill({ id: JOB, runId: first } as Job)

    expect(namesOf(INSTANCE)).toEqual(all(INSTANCE, second))
    expect(namesOf(OTHER_INSTANCE)).toEqual(all(OTHER_INSTANCE, first))
    expect((await boxes[0])?.exitCode).not.toBe(0)

    await make(INSTANCE).removeLeftovers()

    expect(namesOf(INSTANCE)).toEqual([])
    expect(namesOf(OTHER_INSTANCE)).toEqual(all(OTHER_INSTANCE, first))
    await others.kill({ id: JOB, runId: first } as Job)
    expect(namesOf(OTHER_INSTANCE)).toEqual([])
    await Promise.all(boxes)
  })

  it('ends a container at its time limit, and on abort removes the run', async () => {
    const runId = randomUUID()
    const run = { jobId: JOB, runId }
    await containers.startGuard(run, 80)

    const late = await containers.run(run, boxArgs(INSTANCE, runId, 'sleep 60', 3))

    expect(late).toMatchObject({ timedOut: true, aborted: false })
    expect(namesOf(INSTANCE)).toEqual([containerName('guard', { instance: INSTANCE, runId })])

    const stop = new AbortController()
    const running = containers.run(run, boxArgs(INSTANCE, runId, 'sleep 60'), { signal: stop.signal })
    for (let i = 0; i < 100 && namesOf(INSTANCE).length < 2; i++) await delay(100)
    stop.abort()

    expect(await running).toMatchObject({ aborted: true })
    expect(namesOf(INSTANCE)).toEqual([])
  })
})
