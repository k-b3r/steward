import { failureMove, type Job, type Move } from '../../modules/jobs'
import type { AgentKiller } from '../../modules/runner'
import { withTimeout, type Delay } from '../../platform/delay'

/** How long a kill may take before it counts as failed. */
export const KILL_TIMEOUT_MS = 20_000
const LEFT_RUNNING = { kind: 'infra', reason: 'the worker ended while the job was running' } as const

export type RecoveryDeps = {
  listRunning: () => Promise<Job[]>
  kill: AgentKiller
  move: (id: string, move: Move, now: Date) => Promise<Job>
  now: () => Date
  delay: Delay
  log: (line: string) => void
}

export const message = (error: unknown) => (error instanceof Error ? error.message : String(error))
export const labelOf = (job: Job) => `job ${job.workItem.ticketKey} (${job.id})`

/** Kills what is left of a job's run. Rejects when that is not confirmed in time. */
export const killRun = (deps: Pick<RecoveryDeps, 'kill' | 'delay'>, job: Job) =>
  withTimeout(deps.kill(job), KILL_TIMEOUT_MS, deps.delay)

/**
 * Deals with every job left `running` by a worker that is gone: kills what is left of its run, then
 * records an `infra` failure, which queues it again or fails it when no attempt is left.
 *
 * Call it only while holding the worker lock and before the first claim, so no listed job has a live
 * worker. Safe to run again: a handled job is no longer `running`. A job whose kill or write fails
 * stays `running`; the others are still handled, then it throws. Stops taking jobs once `stop`
 * aborts, logs the ones it leaves, then throws any failures collected so far.
 */
export async function recover(deps: RecoveryDeps, stop: AbortSignal): Promise<void> {
  const failed: string[] = []
  const jobs = await deps.listRunning()
  for (const [index, job] of jobs.entries()) {
    if (stop.aborted) {
      deps.log(`stopping, left running for the next start: ${jobs.slice(index).map(labelOf).join(', ')}`)
      break
    }
    try {
      await killRun(deps, job)
      const now = deps.now()
      // `from`: a job cancelled since it was listed must not be moved.
      const move = { ...failureMove(job, LEFT_RUNNING, now), from: 'running' as const }
      await deps.move(job.id, move, now)
      deps.log(`${labelOf(job)}: was left running, now ${move.to}`)
    } catch (error) {
      failed.push(`${labelOf(job)}: ${message(error)}`)
    }
  }
  if (failed.length > 0) throw new Error(failed.join('; '))
}
