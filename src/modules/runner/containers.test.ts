import { describe, expect, it } from 'vitest'
import type { Job } from '../jobs'
import { agentRunArgs } from './container-args'
import { makeContainers, type Containers } from './containers'
import type { Podman, PodmanCall, PodmanResult } from './podman-cli'

const JOB = '11111111-1111-4111-8111-111111111111'
const RUN = '22222222-2222-4222-8222-222222222222'
const OTHER_RUN = '33333333-3333-4333-8333-333333333333'
const RULES = 'table inet rules {}\n'
const jobWith = (runId: string | null) => ({ id: JOB, runId }) as Job

const ok = (stdout = ''): PodmanResult => ({ code: 0, stdout, stderr: '', timedOut: false })
const failed = (code: number | null = 1): PodmanResult => ({ code, stdout: '', stderr: 'boom', timedOut: false })

type Box = { Id: string; Labels: Record<string, string>; guard: boolean }

/** Keeps containers in a list. `ps` ignores its filters, so only the code's own label check protects others. */
function fakePodman() {
  const boxes: Box[] = []
  const calls: { args: string[]; call: PodmanCall }[] = []
  const answers: Record<string, PodmanResult | undefined> = {}
  const fake = {
    boxes,
    calls,
    answers,
    hang: false,
    onCall: (_command: string) => {},
    podman: undefined as unknown as Podman,
  }
  const add = (Id: string, instance: string, run: string, guard = false) =>
    boxes.push({ Id, Labels: { 'steward.instance': instance, 'steward.run': run }, guard })
  fake.podman = (args, call) => {
    calls.push({ args, call })
    const [command = ''] = args
    fake.onCall(command)
    const answer = answers[command]
    if (answer) return Promise.resolve(answer)
    if (command === 'run') {
      const label = (key: string) => args.find((arg) => arg.startsWith(`--label=${key}=`))?.split('=')[2] ?? ''
      const guard = args.includes('--detach')
      add(`${guard ? 'guard' : 'box'}-${label('steward.run')}`, label('steward.instance'), label('steward.run'), guard)
      if (fake.hang && !guard) {
        return new Promise((resolve) => call.signal?.addEventListener('abort', () => resolve(failed(null))))
      }
    }
    if (command === 'inspect') return Promise.resolve(ok('4242\n'))
    if (command === 'ps') return Promise.resolve(ok(JSON.stringify(boxes)))
    if (command === 'rm') {
      for (const id of args.slice(4)) {
        const box = boxes.find((one) => one.Id === id)
        const joined = boxes.some((one) => !one.guard && one.Labels['steward.run'] === box?.Labels['steward.run'])
        if (box && !(box.guard && joined)) boxes.splice(boxes.indexOf(box), 1)
      }
    }
    return Promise.resolve(ok())
  }
  return { ...fake, fake, add, ids: () => boxes.map((box) => box.Id).sort() }
}

function setup(now: () => number = () => 0) {
  const fake = fakePodman()
  const containers = makeContainers({
    podman: fake.fake.podman,
    instance: 'personal',
    image: 'img',
    guardRules: RULES,
    now,
  })
  return { ...fake, containers }
}

const agentArgs = (runId = RUN) =>
  agentRunArgs({
    instance: 'personal',
    jobId: JOB,
    runId,
    image: 'img',
    copyDir: '/r/work',
    gitDir: '/r/git',
    homeDir: '/r/home',
    uid: 1000,
    gid: 1000,
    timeoutSeconds: 60,
    model: 'a/b',
    extension: '/ext/index.ts',
    prompt: '--network=host',
  })

const guard = (containers: Containers, runId = RUN) => containers.startGuard({ jobId: JOB, runId }, 60)
const REF = { jobId: JOB, runId: RUN }

describe('startGuard', () => {
  it('starts the guard and loads the rules into its network namespace, never the host one', async () => {
    const { containers, calls } = setup()

    await guard(containers)

    expect(calls.map(({ args }) => args[0])).toEqual(['run', 'inspect', 'unshare'])
    expect(calls[2]?.args).toEqual(['unshare', 'nsenter', '-t', '4242', '-n', 'nft', '-f', '-'])
    expect(calls[2]?.call.input).toBe(RULES)
  })

  it.each([
    ['run', failed()],
    ['inspect', ok('0\n')],
    ['unshare', failed()],
    ['unshare', failed(null)],
  ])('removes the guard and lets nothing join it when %s answers %j', async (command, answer) => {
    const { containers, fake, ids, calls } = setup()
    fake.answers[command] = answer

    await expect(guard(containers)).rejects.toThrow()

    expect(ids()).toEqual([])
    await expect(containers.run(REF, agentArgs())).rejects.toThrow('rules loaded')
    expect(calls.filter(({ args }) => args[0] === 'run')).toHaveLength(1)
  })

  it('says so when the guard that failed cannot be removed either', async () => {
    const { containers, fake } = setup()
    fake.answers.unshare = failed()
    fake.answers.ps = failed()

    await expect(guard(containers)).rejects.toThrow('may still be there')
    await expect(containers.run(REF, agentArgs())).rejects.toThrow('rules loaded')
  })

  it.each([
    ['run', ['run', 'ps', 'rm', 'ps']],
    ['inspect', ['run', 'inspect', 'ps', 'rm', 'ps']],
    ['unshare', ['run', 'inspect', 'unshare', 'ps', 'rm', 'ps']],
  ])('makes no further step after a stop during %s, and leaves no guard', async (during, expected) => {
    const { containers, fake, ids, calls } = setup()
    const stop = new AbortController()
    fake.onCall = (command) => {
      if (command === during) stop.abort()
    }

    await expect(containers.startGuard(REF, 60, stop.signal)).rejects.toThrow('stopped')

    expect(calls.map(({ args }) => args[0])).toEqual(expected)
    expect(ids()).toEqual([])
  })
})

describe('run', () => {
  it('gives the logins to the container client only, and answers with its output', async () => {
    const { containers, calls } = setup()
    const logins = { ANTHROPIC_OAUTH_TOKEN: 'fake-login' }
    await guard(containers)

    const result = await containers.run(REF, agentArgs(), { logins })

    expect(result).toEqual({ exitCode: 0, stdout: '', stderr: '', timedOut: false, aborted: false })
    expect(calls.at(-1)?.call).toMatchObject({ env: logins, timeoutMs: 90_000 })
    expect(calls.filter(({ call }) => call.env !== undefined)).toHaveLength(1)
  })

  const without = (flag: string) => agentArgs().filter((arg) => !arg.startsWith(flag))
  const withNetwork = (network: string) => agentArgs().map((arg) => (arg.startsWith('--network=') ? network : arg))
  const inCommand = (flag: string, args = agentArgs()) => args.flatMap((arg) => (arg === 'img' ? [arg, flag] : [arg]))
  const beforeImage = (tokens: string[], args = agentArgs()) =>
    args.flatMap((arg) => (arg === 'img' ? [...tokens, arg] : [arg]))

  it.each([
    ['no network flag, which is the default network', without('--network')],
    ['the host network', withNetwork('--network=host')],
    ['a second network flag', ['run', '--net=host', ...agentArgs().slice(1)]],
    ['the guard of another run', withNetwork(`--network=container:steward-personal-guard-${OTHER_RUN}`)],
    ['no label of this run', without('--label=steward.run')],
    ['no label of this instance', without('--label=steward.instance')],
    ['no time limit', without('--timeout')],
    ['a command that is not run', ['create', ...agentArgs().slice(1)]],
    ['a network flag only in the command', inCommand('--network=none', without('--network'))],
    ['a run label only in the command', inCommand(`--label=steward.run=${RUN}`, without('--label=steward.run'))],
    ['a time limit only in the command', inCommand('--timeout=60', without('--timeout'))],
    ['a conflicting run label', ['run', `--label=steward.run=${OTHER_RUN}`, ...agentArgs().slice(1)]],
    ['two time limits', ['run', '--timeout=999', ...agentArgs().slice(1)]],
    ['a short label option', beforeImage(['-l', `steward.run=${OTHER_RUN}`])],
    ['a space-form label option', beforeImage(['--label', `steward.run=${OTHER_RUN}`])],
    ['a space-form time limit', beforeImage(['--timeout', '999'])],
    ['a decoy option value', beforeImage(['--entrypoint', 'sleep'])],
    ['a bare run label', beforeImage(['--label=steward.run'])],
  ])('starts nothing with %s', async (_what, args) => {
    const { containers, calls } = setup()
    await guard(containers)
    const before = calls.length

    await expect(containers.run(REF, args)).rejects.toThrow()

    expect(calls).toHaveLength(before)
  })

  it('needs no guard for a container with no network', async () => {
    const { containers } = setup()

    await expect(containers.run(REF, withNetwork('--network=none'))).resolves.toMatchObject({ exitCode: 0 })
  })

  it('removes the run on abort, the guard after the container that joined it', async () => {
    const { containers, fake, ids } = setup()
    const stop = new AbortController()
    await guard(containers)
    fake.hang = true
    const running = containers.run(REF, agentArgs(), { signal: stop.signal })
    stop.abort()

    expect(await running).toMatchObject({ aborted: true, timedOut: false })
    expect(ids()).toEqual([])
  })

  it('rejects when an abort cannot confirm that the containers are gone', async () => {
    const { containers, fake } = setup()
    const stop = new AbortController()
    await guard(containers)
    fake.hang = true
    const running = containers.run(REF, agentArgs(), { signal: stop.signal })
    fake.answers.ps = failed()
    stop.abort()

    await expect(running).rejects.toThrow('podman ps failed')
  })

  it.each([
    [255, 60_000, true],
    [255, 59_000, true],
    [255, 58_999, false],
    [1, 59_000, false],
    [137, 60_000, false],
  ])('calls exit %i after %i ms of a 60 s limit a time out: %s', async (code, elapsed, timedOut) => {
    let time = 0
    const { containers, fake } = setup(() => (time += elapsed))
    await guard(containers)
    fake.answers.run = failed(code)

    expect(await containers.run(REF, agentArgs())).toMatchObject({ exitCode: code, timedOut })
  })

  it('removes the run and calls no time out when the client fails to start', async () => {
    let time = 0
    const { containers, fake, ids } = setup(() => (time += 60_000))
    await guard(containers)
    fake.answers.run = failed(null)

    expect(await containers.run(REF, agentArgs())).toMatchObject({ exitCode: null, timedOut: false, aborted: false })
    expect(ids()).toEqual([])
  })

  it('removes the run when the client outlives the time limit', async () => {
    const { containers, fake, ids } = setup()
    await guard(containers)
    fake.answers.run = { ...failed(null), timedOut: true }

    expect(await containers.run(REF, agentArgs())).toMatchObject({ timedOut: true })
    expect(ids()).toEqual([])
  })
})

describe('kill', () => {
  it("removes the run's containers and no other run's or instance's, asking podman by both labels", async () => {
    const { containers, add, ids, calls } = setup()
    add('mine', 'personal', RUN)
    add('other-run', 'personal', OTHER_RUN)
    add('other-instance', 'work', RUN)
    add('unlabelled', '', '')

    await containers.kill(jobWith(RUN))

    expect(ids()).toEqual(['other-instance', 'other-run', 'unlabelled'])
    expect(calls[0]?.args).toEqual([
      'ps',
      '--all',
      '--format=json',
      '--filter=label=steward.instance=personal',
      `--filter=label=steward.run=${RUN}`,
    ])
    expect(calls[1]?.args).toEqual(['rm', '--force', '--time=0', '--ignore', 'mine'])
  })

  it.each([
    ['a container stays', 'rm', ok()],
    ['the list fails', 'ps', failed()],
    ['the list is not a list', 'ps', ok('{}')],
    ['a listed container has no id', 'ps', ok('[{}]')],
  ])('does not confirm when %s', async (_what, command, answer) => {
    const { containers, fake, add } = setup()
    add('stuck', 'personal', RUN)
    fake.answers[command] = answer

    await expect(containers.kill(jobWith(RUN))).rejects.toThrow()
  })

  it('aborts what is running here, waits for it, and lets nothing of the run start afterwards', async () => {
    const { containers, fake, ids } = setup()
    await guard(containers)
    fake.hang = true
    const running = containers.run(REF, agentArgs())

    await containers.kill(jobWith(RUN))

    expect(await running).toMatchObject({ aborted: true })
    expect(ids()).toEqual([])
    await expect(containers.run(REF, agentArgs())).rejects.toThrow('was killed')
    await expect(guard(containers)).rejects.toThrow('was killed')
  })

  it('leaves no guard when the run is killed while it starts', async () => {
    const { containers, ids } = setup()
    const started = expect(guard(containers)).rejects.toThrow('stopped')

    await containers.kill(jobWith(RUN))

    await started
    expect(ids()).toEqual([])
  })

  it('has nothing to do for a job with no run, and refuses an id that is not one', async () => {
    const { containers, calls } = setup()

    await containers.kill(jobWith(null))
    await expect(containers.kill(jobWith('x,label=y'))).rejects.toThrow(RangeError)

    expect(calls).toHaveLength(0)
  })
})

describe('removeLeftovers', () => {
  it('removes every run container of this instance and nothing else', async () => {
    const { containers, add, ids } = setup()
    add('one', 'personal', RUN)
    add('two', 'personal', OTHER_RUN)
    add('theirs', 'work', RUN)
    add('unlabelled', '', '')

    await containers.removeLeftovers()

    expect(ids()).toEqual(['theirs', 'unlabelled'])
  })
})
