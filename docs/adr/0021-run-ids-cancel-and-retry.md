# 0021: Give each run an id, so a job can be cancelled or retried safely

Status: accepted
Date: 2027-01-01

## Context

Nothing can cancel or retry a job. The owner wants a command for both, by ticket key, that works whether or not the worker runs. Two gaps stand in the way. A worker writes a result by job id alone, so a late result could land on a newer run of the same job ([issue #74](https://github.com/k-b3r/steward/issues/74)). A job cancelled after its worker died keeps its agent running, since recovery only looks at `running` jobs ([issue #101](https://github.com/k-b3r/steward/issues/101), [ADR 0016](0016-stop-and-recover.md)).

## Decision

**A run id.** A new column, `jobs.run_id`. A job gets a new id each time it enters `running`. The id stays while that run may still be alive. A move that the worker makes once the run is over drops it. A cancel keeps it until the worker has killed what is left.

- A worker's write names its run, and is refused for any other run.
- A kill is for the run the job names.
- A job whose run is not confirmed stopped is not claimed.

**Cancel of a running job.** The command only writes `cancelled`. The worker checks every 2 seconds that its job is still `running` on its run. When it is not, the worker aborts the runner, drops the result, kills what is left and drops the run id. The runner gets 5 seconds to end by itself, and then what is left is killed. The run id is dropped once the kill is confirmed, whether or not the runner has settled, so a runner that ignores the cancel cannot hang the worker. A kill that fails is tried again before any job is taken.

**Runs left behind.** At start, and before it takes a job, the worker kills what is left for every job that is not `running` and still has a run id. This covers a cancel made while no worker ran. While such a kill fails, the worker takes no job.

**Commands.** A separate entry point (`pnpm job:list`, `job:cancel`, `job:retry`) that talks only to the database.

- A job is named by its ticket key, in any letter case, or by its job id. A key that two jobs share is refused. This narrows [ADR 0009](0009-name-ids-by-owner.md): the key a person types is matched, while the code still never uses it to tell two tickets apart.
- Cancel takes a `queued` or `running` job. Retry takes a `failed` or `cancelled` job and sets `attempt` to 0 ([ADR 0006](0006-manual-retry-resets-attempt.md)).
- The command decides under the job's row lock, so neither a worker nor a second command can change the job between the decision and the write.
- A command with nothing left to do (cancel of a cancelled job, retry of a queued one) succeeds and writes nothing.
- The output shows the ticket key, job id, state and attempts. It shows no ticket text and no database error text.

## Alternatives

- **The command kills the container itself.** It would need the runner and the container runtime, and would race the worker that owns the run.
- **Postgres `LISTEN` and `NOTIFY`, to tell the worker at once.** It needs one more connection, and a check is still needed for a missed message. Two seconds is fast enough.
- **A `cancelling` state.** It adds a state and moves ([ADR 0004](0004-five-job-states.md)). The run id already shows that a cancelled job is still being stopped.
- **The id of the run's start event as the run id.** The event says that a run started, not whether it is still alive, so a column would be needed anyway.

## Consequences

- A cancel takes effect within about 2 seconds, plus the time the runner needs to stop. The command does not wait for it.
- The column is not a runs table. Runs are still derived from `job_events` ([ADR 0007](0007-runs-derived-from-job-events.md)), and events do not record the id.
- A retried job waits until its old run is confirmed stopped. With no worker running, that happens at the next start.
- A kill that keeps failing stops the worker from taking any job, as at recovery.
- A job already `running` when the migration is applied has no run id. Recovery handles it as before.
- A ticket key changes when a ticket moves team. Steward keeps the key it first saw, and the command looks for that one.
