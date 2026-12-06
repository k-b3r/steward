# jobs: spike review

Evidence: `docs/spikes/jobs/evidence.md`. Diff: `b55f3d0..spike/jobs`.

## Changed data structures

- `JobEvent.failure`: plan said `{ kind, reason }` optional; spike stores it as one `jsonb` column, no `failure_kind` / `reason` columns. Reason: "faster to write". Row shape is untyped on read (evidence: Hacks and escape hatches added / `schema.ts:27`).
- `Job.state` and `WorkItem.source`: plan types are the unions `JobState` and `'linear'`; DB columns are `text` and `toJob` casts them (`as JobState`, `as 'linear'`) with no validation. Type unchanged, value trust changed (evidence: Hacks and escape hatches added / `store.ts:10`).
- `types.ts` itself: no diff. `Job` has no field for the failure that last moved it; the spike keeps that only in `job_events`.
- Stub changes section has no `[ ]` item: signatures of `decideRetry` and `canTransition` are unchanged (only `_` prefixes dropped from params); bodies were filled in.

## Changed interfaces

- `decideRetry`, `canTransition`: signatures same as plan, bodies implemented. `decideRetry` inlines `30_000` and `900_000` instead of named `BASE_DELAY_MS` / `MAX_DELAY_MS`; the doc comment names them. `canTransition`'s `LEGAL` table was inserted between the doc comment and the function, so the doc comment now sits on `LEGAL`.
- New, not in plan: `createJob(db, item, maxAttempts, now): Promise<Job | null>` (null on duplicate `source`+`externalId`, no event written), `getJob(db, id)`, `moveJob(db, id, to, now, failure?)`. Plan said the spike decides the store shape. Findings: `createJob` returns null for a duplicate (invariant 2 is handled by `onConflictDoNothing`, not an error); `moveJob` takes `now` as a param; `failure.kind` is an inline union duplicating `FailureKind` (should import the type).
- `index.ts` does not export the store. Plan listed it as public API re-exporting only transitions, retry and types.

## Touch points the plan missed

- `drizzle.config.ts`: drizzle-kit needs a config to generate `drizzle/` (evidence: Files touched but not in TODO.md / `drizzle.config.ts`).
- `pnpm-lock.yaml`: result of the `package.json` dependency adds; TODO.md lists `package.json` but not the lockfile (evidence: Files touched but not in TODO.md / `pnpm-lock.yaml`).
- `spike.ts` (repo root): throwaway driver script; connects to a unix socket DB `steward_test`, drops the `public` schema, runs the migration, exercises create/duplicate/retry/exhaust/illegal move/race. Not part of the real build; its scenarios are the source for the integration test list (evidence: Files touched but not in TODO.md / `spike.ts`).
- `src/modules/jobs/schema.ts`: Drizzle tables were put in their own file; TODO.md put schema and queries together in `store.ts`. Not flagged by the evidence script (the module directory matched).
- `package.json` also gained `tsx` and `@types/pg` (dev), beyond the TODO.md list (`drizzle-orm`, `pg`, `drizzle-kit`) (evidence: Stub changes diff / `package.json`).

## Planned touch points the spike didn't need

- `src/platform/db.ts`: skipped. The spike builds `pg.Pool` and `drizzle()` inline in `spike.ts`; store functions take `db` as a parameter. The real build still needs a connection factory for entry points (evidence: TODO.md entries the spike never touched / `src/platform/db.ts`). Skipped by shortcut, not unnecessary.
- `eslint.config.js`: skipped. `pureCorePaths` was not edited, so `transitions.ts` and `retry-policy.ts` are not lint-checked as pure. Needed in the real build (evidence: TODO.md entries the spike never touched / `eslint.config.js`).
- Also not touched: `src/modules/jobs/README.md` (listed in the module row of TODO.md).

## Hacks

- `src/modules/jobs/schema.ts:27` SPIKE-HACK [shortcut]: `failure` as `jsonb`. Real build: `failure_kind` and `failure_reason` columns, both null or both set, with a CHECK; read mapping validates `kind` against `FailureKind` (evidence: Hacks and escape hatches added / `schema.ts:27`).
- `src/modules/jobs/store.ts:10` SPIKE-HACK [shortcut]: inline `toJob`, casts `state` and `source` without checks. Real build: row mapper that validates `state` against the `JobState` set and fails loudly on an unknown value (evidence: Hacks and escape hatches added / `store.ts:10`).
- `src/modules/jobs/store.ts:51` SPIKE-HACK [shortcut]: `moveJob` calls `decideRetry` and rewrites the target (`failed` becomes `queued`), and increments `attempt`. Real build: caller calls `decideRetry`, then passes the final target state, attempt delta and `nextRunAt`; the store does state change plus event and nothing else (evidence: Hacks and escape hatches added / `store.ts:51`). Behavior that follows from it: the event records `from: running, to: queued` with `failure` set, and no `failed` event is written on a retry.
- Unmarked, not in evidence: `moveJob` writes the `job_events` row and returns `upd!` even when the conditional `UPDATE ... WHERE state = job.state` matched no row (the `!` swallows it). Row lock via `.for('update')` makes it unreachable today, but an event could be written for a move that did not happen if the lock were removed [shortcut].
- Unmarked: `spike.ts` resets the DB by `drop schema public cascade`; the only guard is the database name in the code. Real tests use `testDatabaseUrl()` per standards [shortcut].

## Preparatory refactors

- None. No hack is marked [prep]: the evidence shows no changes to existing files beyond `package.json`, the lockfile and the two stub bodies (`Hacks and escape hatches added` lists only new-code hacks; `Stub changes` shows only `package.json`, `retry-policy.ts`, `transitions.ts`).

## New invariants found

- Row-level lock: two concurrent `moveJob` calls on the same job must serialize (spike uses `SELECT ... FOR UPDATE` plus a state-conditional update; `spike.ts` runs the race case).
- `createJob` is idempotent: a duplicate `source`+`externalId` writes no job and no event (invariant 2 plus 3).
- Invariant 7 is not enforced: `moveJob` accepts `failure` with any `to` (e.g. cancel), and accepts `to: 'failed'` with no `failure`. Needs a rule: failure required for `running -> failed` and for the retry `running -> queued` move; forbidden otherwise.
- `attempt` counts failed attempts and is incremented only on a failure move; a manual `failed -> queued` or `cancelled -> queued` leaves `attempt` as it was, so a job at `attempt == maxAttempts` re-queued by hand fails at once on its next infra failure. Plan does not say whether a manual requeue resets `attempt`.
- `decideRetry` uses `job.attempt + 1 >= maxAttempts` to stop; the plan states "attempt never exceeds maxAttempts" but not the boundary (a job with `maxAttempts = 3` gets 3 runs).
- Every `job_events` row's `to` must equal the job's new state; with the retry rewrite, `to` is `queued`, never `failed`, on a retried failure.

## Plan changes for the real build

1. PLAN.md section 1: `JobEvent.failure` stays `{ kind, reason }` in the type; add the storage note "two columns, both null or both set" (from `schema.ts:27` hack).
2. PLAN.md section 2: add invariant 8 "concurrent moves on one job serialize; the loser gets an error, no event" (row lock finding).
3. PLAN.md section 2: restate invariant 7 as "failure present on `running -> failed` and on retry `running -> queued`, absent on every other move; the store rejects a violation" (invariant 7 finding).
4. PLAN.md section 2: add invariant 9 "a retried failure writes one event, `running -> queued` with `failure`; a final failure writes `running -> failed` with `failure`" (`store.ts:51` finding).
5. PLAN.md section 2: add the decision on manual requeue: `attempt` reset to 0 on `failed -> queued` and `cancelled -> queued` by hand (or not); decide before the build (unresolved question below).
6. PLAN.md section 3: add store stubs `createJob(db, item, maxAttempts, now): Promise<Job | null>`, `getJob(db, id)`, `moveJob(db, id, to, now, change)`, where `change` carries `attempt`, `nextRunAt`, optional `failure: { kind: FailureKind; reason }`; `moveJob` does not call `decideRetry` (`store.ts:51` hack).
7. PLAN.md section 3: `index.ts` also exports the store functions.
8. Stubs: `retry-policy.ts` gets named constants `BASE_DELAY_MS`, `MAX_DELAY_MS`; `transitions.ts` doc comment moves back onto `canTransition` (interfaces finding).
9. Stubs/types: add `src/modules/jobs/row-mapper.ts` with a validating `toJob` (`store.ts:10` hack) and a `FailureRecord` type reused by `moveJob`.
10. TODO.md: add `drizzle.config.ts`, `pnpm-lock.yaml` (generated), `src/modules/jobs/schema.ts`, `src/modules/jobs/row-mapper.ts`, `src/modules/jobs/README.md` (already in module row, keep); add `tsx` and `@types/pg` to the `package.json` row; drop `spike.ts`.
11. TODO.md: keep `src/platform/db.ts` and `eslint.config.js` rows; mark `eslint.config.js` as "add `transitions.ts`, `retry-policy.ts`, `row-mapper.ts` to `pureCorePaths`".
12. TODO.md: add `tests/integration/jobs.test.ts` using `testDatabaseUrl()`, covering the `spike.ts` scenarios: duplicate create, retry then exhaust, illegal move, concurrent move race, event count.
13. store.ts: after the conditional UPDATE, throw when no row is returned instead of `upd!` (unmarked finding).

## Spike author notes
