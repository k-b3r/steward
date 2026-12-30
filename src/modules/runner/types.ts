import type { FailureRecord, Job } from '../jobs'

/** How one run ended. A failed run names its kind, so no separate classifier is needed yet. */
export type RunResult = { ok: true } | { ok: false; failure: FailureRecord }

/**
 * Does the work of one job. It reads the job and never writes it.
 *
 * When `signal` aborts, the runner stops the agent and its container, then settles, soon. The worker
 * drops what it answers after that and queues the job again.
 */
export type AgentRunner = (job: Job, signal: AbortSignal) => Promise<RunResult>

/**
 * Stops whatever is left of a job's run, such as its container. Safe to call when nothing is.
 * Resolves only once nothing of it runs any more, and rejects when it cannot tell.
 */
export type AgentKiller = (job: Job) => Promise<void>
