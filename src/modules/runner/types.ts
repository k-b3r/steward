import type { FailureRecord, Job } from '../jobs'
import type { AgentPause } from './agent-result'

/**
 * What the worker does beside the job's move. `subagentFailed`: a sub-agent failed and the work was kept, so say
 * so on the pull request. `pause`: a login or usage limit was hit on the way, so take no job for a while.
 */
type RunNotes = { subagentFailed?: boolean; pause?: AgentPause }

/**
 * How one run ended. A failed run names its kind, so no separate classifier is needed yet. `requeue`: no job
 * caused it (a login, a usage limit, a missing image), so the job is queued again without using an attempt, and
 * no job is taken for a while.
 */
export type RunResult =
  ({ ok: true } & RunNotes) | ({ ok: false; failure: FailureRecord } & RunNotes) | { ok: false; requeue: AgentPause }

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
