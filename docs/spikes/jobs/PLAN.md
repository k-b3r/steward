# jobs: plan

## 1. Data structures

Live in `src/modules/jobs/types.ts`. Postgres tables are decided by the spike.

- `Source`: `'linear'`.
- `WorkItem`: the ticket as the tracker reports it. `source`, `externalId` (tracker's id), `identifier` (human key, display only), `title`, `body`, `url`. Nothing nullable.
- `JobState`: `queued | running | done | failed | cancelled`.
- `FailureKind`: `infra | agent | setup`.
- `Job`: `id` (database-generated uuid), `item: WorkItem` (snapshot at intake), `state`, `attempt` (failed attempts so far), `maxAttempts`, `nextRunAt` (`Date | null`, null = as soon as possible). One row per ticket.
- `JobEvent`: append-only, one row per state change. `jobId`, `from` (null on creation), `to`, `at`, optional `failure: { kind, reason }`.
- `RetryDecision`: `{ action: 'retry', nextRunAt } | { action: 'fail' }`.

## 2. Invariants

1. Only the moves listed in `canTransition` are legal; a move to the same state is never legal.
2. `source` + `externalId` is unique across jobs: a ticket never gets two jobs.
3. A state change and its `JobEvent` are written in one transaction, or neither is.
4. `attempt` never exceeds `maxAttempts`.
5. A `setup` failure is never retried.
6. `done` is final.
7. `JobEvent.failure` is present exactly when the move was caused by a failure.

## 3. Interfaces

- `src/modules/jobs/transitions.ts`: `canTransition(from, to): boolean`. Pure.
- `src/modules/jobs/retry-policy.ts`: `decideRetry(job, kind, now): RetryDecision`. Pure; backoff constants in the doc comment.
- `src/modules/jobs/index.ts`: public API, re-exports the above and the types.
- Not stubbed yet, the spike decides: the store (create job, get job, move state plus event in one transaction).

## Out of scope

Runs (one execution of a job), slots, intake from the tracker, the queue, the API, `proposed` and `declined` states, PR states.
