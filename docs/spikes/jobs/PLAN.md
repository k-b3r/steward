# jobs: plan

## 1. Data structures

Types live in `src/modules/jobs/types.ts`.

- `Source`: `'linear'`.
- `WorkItem`: the ticket as the tracker reports it. `source`, `trackerId` (the tracker's id for the ticket), `ticketKey` (human label such as `TST-12`, display only), `title`, `body`, `url`. Nothing nullable.
- `JobState`: `queued | running | done | failed | cancelled`.
- `FailureKind`: `infra | agent | setup`.
- `FailureRecord`: `{ kind: FailureKind, reason: string }`.
- `Job`: `id` (database-generated uuid), `workItem: WorkItem` (the ticket, read from `work_items`), `state`, `attempt` (failed attempts so far), `maxAttempts`, `nextRunAt` (`Date | null`). One row per ticket.
- `JobEvent`: append-only, one row per state change. `jobId`, `from` (null on creation), `to`, `at`, optional `failure: FailureRecord`.
- `RetryDecision`: `{ action: 'retry', nextRunAt } | { action: 'fail' }`.
- `Move`: `{ to, attempt, nextRunAt, failure? }`, a requested state change with everything that goes with it. Built by the caller.

Tables (Drizzle, `src/modules/jobs/schema.ts`). The ticket and the job are separate rows: the tracker changes the first, the worker changes the second.

- `work_items`: `id` uuid primary key default `gen_random_uuid()`; `source`, `tracker_id`, `ticket_key`, `title`, `body`, `url` all text not null. Unique on (`source`, `tracker_id`).
- `jobs`: `id` uuid primary key default `gen_random_uuid()`; `work_item_id` uuid not null references `work_items` (unique: one job per ticket); `state` text not null; `attempt` integer not null default 0; `max_attempts` integer not null; `next_run_at` timestamptz null. Index on `state`.
- `job_events`: `id` uuid primary key; `job_id` uuid not null references `jobs`; `from_state` text null; `to_state` text not null; `at` timestamptz not null; `failure_kind` text null; `failure_reason` text null. CHECK: `failure_kind` and `failure_reason` are both null or both set.
- `Job.workItem` is built by joining `jobs` to `work_items`. `moveJob` locks only the `jobs` row.

## 2. Invariants

1. Only the moves listed in `canTransition` are legal; a move to the same state is never legal.
2. `source` + `trackerId` is unique across work items, and each work item has at most one job: a ticket never gets two jobs.
3. A state change and its `JobEvent` are written in one transaction, or neither is. A move whose update matches no row writes no event and throws.
4. `attempt` never exceeds `maxAttempts`.
5. A `setup` failure is never retried.
6. `done` is final.
7. `JobEvent.failure` is present exactly on `running -> failed` and on the retry `running -> queued`, and absent on every other move. The store rejects a violation.
8. Concurrent moves on one job run one after the other. The loser throws and writes no event.
9. A retried failure writes one event, `running -> queued`, with `failure`. A final failure writes one event, `running -> failed`, with `failure`. No `failed` event is written for a job that is retried.
10. A manual retry (`failed -> queued`, `cancelled -> queued`) sets `attempt` to 0.
11. `nextRunAt` is set only while a job is queued after an automatic retry. Every other move sets it to null.
12. Every event's `to` equals the job's state after the move.

## 3. Interfaces

- `src/modules/jobs/transitions.ts`: `canTransition(from, to): boolean`. Pure.
- `src/modules/jobs/retry-policy.ts`: `decideRetry(job, kind, now): RetryDecision`. Pure. Defines `BASE_DELAY_MS` and `MAX_DELAY_MS` as named constants at the top of the file.
- `src/modules/jobs/row-mapper.ts`: `toJob(row: JobRow): Job`. Pure; `JobRow` is the joined `jobs` + `work_items` row, flat; throws on an unknown `state` or `source`.
- `src/modules/jobs/move-rules.ts`: `checkMove(job, move): void`. Pure; throws on a move that breaks the rules in its doc comment. `moveJob` calls it after locking the row.
- `src/modules/jobs/store.ts`: `createJob(db, workItem, maxAttempts, now): Promise<Job | null>`, `getJob(db, id): Promise<Job | null>`, `moveJob(db, id, move, now): Promise<Job>`. `moveJob` does no retry decision: the caller calls `decideRetry` and passes the final `move`. The rules it enforces are `checkMove`'s.
- `src/platform/db.ts`: `Db`, the Postgres handle type. The real build also adds the code that opens a pool, called from entry points only.
- `src/modules/jobs/index.ts`: public API. Re-exports the types and the functions above, except `toJob`.

## Out of scope

Runs: there is no `runs` table. A run is derived from `job_events` (it starts at an event with `to = 'running'` and ends at the job's next event). Runner data (session id, transcript path, slot) goes in a 1:1 side table keyed by the start event, added with the runner. Slots, intake from the tracker, the queue and picking up the next queued job (worker feature), the API, `proposed` and `declined` states, PR states.
