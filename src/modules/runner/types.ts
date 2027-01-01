import type { FailureRecord, Job } from '../jobs'

/** How one run ended. A failed run names its kind, so no separate classifier is needed yet. */
export type RunResult = { ok: true } | { ok: false; failure: FailureRecord }

/**
 * Does the work of one job. It reads the job and never writes it. `job.runId` names this run: a real
 * runner labels what it starts with it.
 *
 * When `signal` aborts, the runner stops the agent and its container, then settles, soon. The worker
 * drops what it answers after that. It aborts when the worker stops (the job is queued again) and when a
 * person cancels the job (it stays cancelled).
 */
export type AgentRunner = (job: Job, signal: AbortSignal) => Promise<RunResult>

/**
 * Stops whatever is left of the run named by `job.runId`, such as its container, and no other run of the
 * job. Safe to call when nothing is. Resolves only once nothing of it runs any more, and rejects when it
 * cannot tell.
 */
export type AgentKiller = (job: Job) => Promise<void>
