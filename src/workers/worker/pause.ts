import type { AgentPause } from '../../modules/runner'

/** How long no job is taken after a problem no job caused (docs/plans/runner.md, "Failure and resume"). */
export const PAUSE_MS = 60 * 60 * 1_000

/**
 * Holds job taking off after a login, usage limit or missing image. Kept in memory: after a restart the next job
 * is taken at once, and holds again if the problem is still there, using no attempt. `take` wraps the job claim
 * and answers null while held.
 */
export function jobPause(now: () => Date, log: (line: string) => void) {
  let until = 0
  return {
    hold: (reason: AgentPause) => {
      until = now().getTime() + PAUSE_MS
      log(`no job is taken for ${PAUSE_MS / 60_000} minutes: ${reason}`)
    },
    take:
      <T>(take: (at: Date) => Promise<T | null>) =>
      (at: Date): Promise<T | null> =>
        at.getTime() < until ? Promise.resolve(null) : take(at),
  }
}
