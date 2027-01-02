import { describe, expect, it, vi } from 'vitest'
import type { Job, Move } from '../../modules/jobs'
import { parseCommand, runCommand, runCommandWithClose, USAGE, type JobDeps } from './run'

const ID = '0f0e3a3e-6f1e-4d52-9a6b-0c8f1a9d2b11'
const OTHER_ID = '7c2a9b10-1111-4222-8333-944455566677'

function job(over: Partial<Job> = {}): Job {
  return {
    id: ID,
    workItem: {
      source: 'linear',
      trackerId: 'ext-1',
      ticketKey: 'TST-1',
      title: 'Secret title',
      body: 'Secret body',
      url: 'https://example.com/secret-title',
    },
    state: 'queued',
    attempt: 1,
    maxAttempts: 3,
    nextRunAt: null,
    runId: null,
    ...over,
  }
}

/** Fakes that hold `jobs`; `update` applies the decision it is given, as the store does. */
function deps(jobs: Job[], over: Partial<JobDeps> = {}) {
  const out: string[] = []
  const errors: string[] = []
  const moves: Move[] = []
  const all: JobDeps = {
    list: () => Promise.resolve(jobs),
    findByTicketKey: (key) =>
      Promise.resolve(jobs.filter((found) => found.workItem.ticketKey.toUpperCase() === key.toUpperCase())),
    find: (id) => Promise.resolve(jobs.find((found) => found.id === id) ?? null),
    update: (id, decide) => {
      const before = jobs.find((found) => found.id === id)!
      const move = decide(before)
      if (!move) return Promise.resolve({ job: before, moved: false })
      moves.push(move)
      return Promise.resolve({ job: { ...before, state: move.to, attempt: move.attempt }, moved: true })
    },
    print: (line) => out.push(line),
    printError: (line) => errors.push(line),
    ...over,
  }
  return { all, out, errors, moves }
}

const cancel = (target = 'TST-1') => ({ name: 'cancel' as const, target })
const retry = (target = 'TST-1') => ({ name: 'retry' as const, target })
const noTicketText = (lines: string[]) => expect(lines.join('\n')).not.toMatch(/secret/i)

describe('parseCommand', () => {
  it('parseCommand reads list, and cancel or retry with one job', () => {
    expect(parseCommand(['list'])).toEqual({ name: 'list' })
    expect(parseCommand(['cancel', 'TST-1'])).toEqual({ name: 'cancel', target: 'TST-1' })
    expect(parseCommand(['retry', ID])).toEqual({ name: 'retry', target: ID })
  })

  it.each([
    [[]],
    [['list', 'TST-1']],
    [['cancel']],
    [['retry', '']],
    [['cancel', 'TST-1', 'TST-2']],
    [['delete', 'TST-1']],
  ])('parseCommand refuses the arguments %j', (args) => {
    expect(parseCommand(args)).toBeNull()
  })

  it('the usage names the three commands', () => {
    expect(USAGE).toContain('pnpm job:list')
    expect(USAGE).toContain('pnpm job:cancel <ticket key or job id>')
    expect(USAGE).toContain('pnpm job:retry <ticket key or job id>')
  })
})

describe('runCommand list', () => {
  it('list prints each job with its key, state, attempts, next run and id, and no ticket text', async () => {
    const { all, out, errors } = deps([
      job({ nextRunAt: new Date('2026-11-21T09:00:30.123Z') }),
      job({ id: OTHER_ID, state: 'done', attempt: 0 }),
    ])

    await expect(runCommand(all, { name: 'list' })).resolves.toBe(0)

    expect(out[0]).toMatch(/TICKET +STATE +ATTEMPT +NEXT RUN +JOB/)
    expect(out[1]).toMatch(new RegExp(`^TST-1 +queued +1/3 +2026-11-21T09:00:30Z +${ID}$`))
    expect(out[2]).toMatch(new RegExp(`^TST-1 +done +0/3 +- +${OTHER_ID}$`))
    expect(errors).toEqual([])
    noTicketText(out)
  })

  it('list keeps a long ticket key apart from its state', async () => {
    const long = job()
    const { all, out } = deps([{ ...long, workItem: { ...long.workItem, ticketKey: 'PROJECTKEY-1234' } }])

    await runCommand(all, { name: 'list' })

    expect(out[1]).toMatch(/^PROJECTKEY-1234 +queued /)
  })

  it('list marks a job whose old run is not stopped yet', async () => {
    const { all, out } = deps([job({ state: 'cancelled', runId: 'run-1' }), job({ state: 'running', runId: 'run-2' })])

    await runCommand(all, { name: 'list' })

    expect(out[1]).toContain('old run not stopped yet')
    expect(out[2]).not.toContain('old run')
  })

  it('list says when there is no job', async () => {
    const { all, out } = deps([])

    await expect(runCommand(all, { name: 'list' })).resolves.toBe(0)

    expect(out).toEqual(['no jobs'])
  })
})

describe('runCommand cancel', () => {
  it('cancel moves a queued job to cancelled', async () => {
    const { all, out, moves } = deps([job()])

    await expect(runCommand(all, cancel('tst-1'))).resolves.toBe(0)

    expect(moves).toEqual([{ from: 'queued', to: 'cancelled', attempt: 1, nextRunAt: null, runId: null }])
    expect(out).toEqual([`job TST-1 (${ID}): cancelled`])
    noTicketText(out)
  })

  it('cancel says the run is stopped by the worker when the job has one', async () => {
    const { all, out } = deps([job({ state: 'running', runId: 'run-1' })])

    await runCommand(all, cancel())

    expect(out[0]).toContain('cancelled')
    expect(out[0]).toContain('the worker stops its run within a few seconds, or when it next starts')
  })

  it('cancel takes a job id as well as a ticket key', async () => {
    const { all, moves } = deps([job(), job({ id: OTHER_ID })])

    await expect(runCommand(all, cancel(OTHER_ID))).resolves.toBe(0)

    expect(moves).toHaveLength(1)
  })

  it('cancel of a cancelled job changes nothing and succeeds', async () => {
    const { all, out, moves } = deps([job({ state: 'cancelled' })])

    await expect(runCommand(all, cancel())).resolves.toBe(0)

    expect(moves).toEqual([])
    expect(out).toEqual([`job TST-1 (${ID}): already cancelled, nothing changed`])
  })

  it.each(['done', 'failed'] as const)('cancel refuses a %s job', async (state) => {
    const { all, errors, moves } = deps([job({ state })])

    await expect(runCommand(all, cancel())).resolves.toBe(1)

    expect(moves).toEqual([])
    expect(errors).toEqual([`job TST-1 (${ID}): cannot cancel a ${state} job`])
  })
})

describe('runCommand retry', () => {
  it('retry queues a failed job again with attempt 0', async () => {
    const { all, out, moves } = deps([job({ state: 'failed', attempt: 3 })])

    await expect(runCommand(all, retry())).resolves.toBe(0)

    expect(moves).toEqual([{ from: 'failed', to: 'queued', attempt: 0, nextRunAt: null, runId: null }])
    expect(out).toEqual([`job TST-1 (${ID}): queued again, attempts reset to 0`])
  })

  it('retry says it waits for an old run that is not stopped yet', async () => {
    const { all, out } = deps([job({ state: 'cancelled', runId: 'run-1' })])

    await runCommand(all, retry())

    expect(out[0]).toContain('it starts once the worker has stopped its earlier run')
  })

  it('retry of a queued job changes nothing and succeeds', async () => {
    const { all, out, moves } = deps([job()])

    await expect(runCommand(all, retry())).resolves.toBe(0)

    expect(moves).toEqual([])
    expect(out[0]).toContain('already queued, nothing changed')
  })

  it('retry refuses a running job and says to cancel it first', async () => {
    const { all, errors, moves } = deps([job({ state: 'running', runId: 'run-1' })])

    await expect(runCommand(all, retry())).resolves.toBe(1)

    expect(moves).toEqual([])
    expect(errors[0]).toContain('cannot retry a running job, cancel it first')
  })

  it('retry refuses a done job', async () => {
    const { all, errors } = deps([job({ state: 'done' })])

    await expect(runCommand(all, retry())).resolves.toBe(1)

    expect(errors[0]).toContain('cannot retry a done job')
  })
})

describe('runCommand when the job cannot be picked', () => {
  it('a ticket key with no job fails and changes nothing', async () => {
    const update = vi.fn()
    const { all, errors } = deps([job()], { update })

    await expect(runCommand(all, cancel('TST-9'))).resolves.toBe(1)

    expect(errors).toEqual(['no job for TST-9'])
    expect(update).not.toHaveBeenCalled()
  })

  it('a ticket key that two jobs share is refused, with their ids', async () => {
    const update = vi.fn()
    const { all, errors } = deps([job(), job({ id: OTHER_ID, state: 'done' })], { update })

    await expect(runCommand(all, cancel())).resolves.toBe(1)

    expect(update).not.toHaveBeenCalled()
    expect(errors.join('\n')).toContain('TST-1 names 2 jobs, use the job id')
    expect(errors.join('\n')).toContain(`${ID} queued`)
    expect(errors.join('\n')).toContain(`${OTHER_ID} done`)
    noTicketText(errors)
  })
})

describe('runCommand when the database fails', () => {
  const failedQuery = (cause: Error) =>
    Object.assign(new Error('Failed query: update jobs params: Secret body, postgres://u:pw@db/x'), { cause })
  const refused = () =>
    Promise.reject(failedQuery(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })))

  it('a failed read prints the error code only', async () => {
    const { all, errors } = deps([], { list: refused, findByTicketKey: refused })

    await expect(runCommand(all, { name: 'list' })).resolves.toBe(1)
    await expect(runCommand(all, cancel())).resolves.toBe(1)

    expect(errors).toEqual(['cannot read the database (ECONNREFUSED)', 'cannot read the database (ECONNREFUSED)'])
  })

  it('a failed write says the change is not confirmed, and how to check', async () => {
    const { all, errors } = deps([job()], { update: () => Promise.reject(new Error('Query read timeout')) })

    await expect(runCommand(all, cancel())).resolves.toBe(1)

    expect(errors).toEqual(['cannot confirm the change (Query read timeout). Run pnpm job:list to see the job.'])
  })

  it('an unknown error prints no part of its message', async () => {
    const { all, errors } = deps([], { list: () => Promise.reject(failedQuery(new Error('Secret body'))) })

    await runCommand(all, { name: 'list' })

    expect(errors).toEqual(['cannot read the database (unexpected error)'])
    noTicketText(errors)
  })
})

describe('runCommandWithClose', () => {
  it.each([
    ['succeeds', job({ state: 'cancelled' }), 0],
    ['fails', job({ state: 'done' }), 1],
  ])(
    'runCommandWithClose closes the database when the command %s and keeps its exit code',
    async (_name, target, code) => {
      const close = vi.fn(() => Promise.resolve())
      const { all } = deps([target])

      await expect(runCommandWithClose(all, cancel(), close)).resolves.toBe(code)

      expect(close).toHaveBeenCalledTimes(1)
    },
  )

  it('runCommandWithClose closes the database when the command throws', async () => {
    const close = vi.fn(() => Promise.resolve())
    const boom = new Error('stdout write failed')
    const { all } = deps([], {
      print: () => {
        throw boom
      },
    })

    await expect(runCommandWithClose(all, { name: 'list' }, close)).rejects.toBe(boom)

    expect(close).toHaveBeenCalledTimes(1)
  })
})
