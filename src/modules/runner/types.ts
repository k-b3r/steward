import type { FailureRecord, Job } from '../jobs'

/** How one run ended. A failed run names its kind, so no separate classifier is needed yet. */
export type RunResult = { ok: true } | { ok: false; failure: FailureRecord }

/** Does the work of one job. It reads the job and never writes it. */
export type AgentRunner = (job: Job) => Promise<RunResult>

/**
 * Stops whatever is left of a job's run, such as its container. Safe to call when nothing is.
 * Resolves only once nothing of it runs any more, and rejects when it cannot tell.
 */
export type AgentKiller = (job: Job) => Promise<void>
