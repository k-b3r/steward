# jobs

The record of a ticket we are working on, and the rules for how it moves through its life.

## Features

- Create a job from a ticket (`createJob`): one work item and one job per ticket.
- Read a job (`getJob`), every job (`listJobs`), or the jobs of a ticket key (`findJobsByTicketKey`).
- Find which tracker ids already have a job for a source (`findKnownTrackerIds`).
- Count open jobs, meaning jobs in `queued` or `running` (`countOpenJobs`).
- List the jobs in `running` (`listRunningJobs`).
- Move a job to a new state, with its event, in one transaction (`moveJob`). `updateJob` picks the move from the job while it is locked.
- Build the moves a person asks for: a cancel (`cancelMove`) or a manual retry (`manualRetryMove`).
- Give each run a new id, and refuse a move made for an earlier run.
- Keep a job from being claimed while its earlier run may be alive, and record when it is gone (`releaseRun`).
- List the jobs whose cancelled run is not confirmed stopped (`listLeftoverRuns`), and say whether a run is still the job's (`isRunCurrent`).
- Take the next due job and move it to `running` in one step, safe with several workers (`claimNextJob`).
- Decide whether a failed attempt is retried, and when (`decideRetry`).
- Queue a run cut off by a stop again, without using an attempt (`interruptedMove`).
- Say whether a state change is legal (`canTransition`).

## Tables owned

- `work_items`: the ticket as the tracker reports it. Unique on `source` + `tracker_id`.
- `jobs`: our effort on one work item. `work_item_id` is unique. `created_at` sets the pickup order. `run_id` names the latest run while it may still be alive.
- `job_events`: append-only log of every state change. Runs are derived from it ([ADR 0007](../../../docs/adr/0007-runs-derived-from-job-events.md)).

## Public API (`index.ts`)

- Functions: `createJob`, `getJob`, `listJobs`, `findJobsByTicketKey`, `findKnownTrackerIds`, `countOpenJobs`, `listRunningJobs`, `listLeftoverRuns`, `isRunCurrent`, `releaseRun`, `moveJob`, `updateJob`, `claimNextJob`, `successMove`, `failureMove`, `interruptedMove`, `cancelMove`, `manualRetryMove`, `decideRetry`, `canTransition`.
- Types: `Job`, `WorkItem`, `JobState`, `Source`, `FailureKind`, `FailureRecord`, `JobEvent`, `Move`, `RetryDecision`.

## Layers

Flat, no layer folders ([ADR 0008](../../../docs/adr/0008-flat-module-layout.md)).

- Pure, no I/O: `transitions.ts`, `retry-policy.ts`, `move-rules.ts`, `outcome-moves.ts`, `row-mapper.ts`. Listed in `pureCorePaths`.
- Shell: `store.ts` (Postgres reads and writes) and `schema.ts` (Drizzle tables).
- `types.ts`: the types.

## How a caller uses it

The caller decides, the store writes ([ADR 0005](../../../docs/adr/0005-caller-decides-the-retry.md)): after a failure the worker calls `decideRetry`, builds a `Move` from the answer, and passes it to `moveJob`. `moveJob` rejects a move that breaks the rules in `move-rules.ts`.
