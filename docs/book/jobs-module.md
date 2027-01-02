# The jobs module

The jobs module lives in `src/modules/jobs/`. It stores jobs and decides how they move.

## What you can call

| Function                                             | What it does                                                                                                                             |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `createJob(db, workItem, maxAttempts, now)`          | Stores the ticket and a `queued` job and the first event, in one transaction. A ticket that already has a job returns `null`.            |
| `getJob(db, id)`                                     | Returns a job with its work item, or `null`.                                                                                             |
| `findKnownTrackerIds(db, source, trackerIds)`        | Returns the ids from the list that already have a job for that source, in any state. A set. An empty list returns empty without a query. |
| `countOpenJobs(db)`                                  | Returns how many jobs are in `queued` or `running`. A job in `done`, `failed` or `cancelled` does not count.                             |
| `listRunningJobs(db)`                                | Returns every job in `running`, oldest first.                                                                                            |
| `listJobs(db)`                                       | Returns every job, oldest first.                                                                                                         |
| `findJobsByTicketKey(db, ticketKey)`                 | Returns the jobs with that ticket key, in any letter case. Usually one or none.                                                          |
| `moveJob(db, id, move, now)`                         | Moves one job to a new state and writes its event, in one transaction.                                                                   |
| `updateJob(db, id, decide, now)`                     | Like `moveJob`, but `decide` picks the move from the job while its row is locked. Null means nothing is written.                         |
| `claimNextJob(db, now)`                              | Takes the next due job with no run left to stop and moves it to `running` with a new run id. Returns `null` when none is due.            |
| `isRunCurrent(db, job)`                              | Says whether the job is still `running` on the same run.                                                                                 |
| `listLeftoverRuns(db)`                               | Returns the jobs that are not `running` but still carry a run id.                                                                        |
| `releaseRun(db, job)`                                | Records that the job's run is gone. Not a state change, so no event.                                                                     |
| `decideRetry(job, kind, now)`                        | Says whether a failed attempt is retried, and when. Pure.                                                                                |
| `successMove(job)`, `failureMove(job, failure, now)` | Build the `Move` for a finished run. Pure.                                                                                               |
| `interruptedMove(job)`                               | Builds the `Move` for a run cut off by a stop: back to `queued` with no attempt used. Pure.                                              |
| `cancelMove(job)`, `manualRetryMove(job)`            | Build the `Move` a person asks for, or null when the job is not in a state for it. Pure.                                                 |
| `canTransition(from, to)`                            | Says whether a state change is allowed. Pure.                                                                                            |

## Pure code and the shell

Code that decides is separate from code that touches the database.

**Pure files.** They take data and return data. They read no clock, make no network call and use no database. They are easy to test with plain values.

| File               | Job                                                                              |
| ------------------ | -------------------------------------------------------------------------------- |
| `transitions.ts`   | The legal moves between states.                                                  |
| `retry-policy.ts`  | The wait before a retry.                                                         |
| `move-rules.ts`    | `checkMove`: whether a move is allowed. `runEffect`: what it does to the run id. |
| `outcome-moves.ts` | The `Move` for a finished or cut off run, a cancel or a manual retry.            |
| `row-mapper.ts`    | Turns a table row into a `Job`. It throws on an unknown state.                   |

**Shell files.** They read and write.

| File        | Job                           |
| ----------- | ----------------------------- |
| `store.ts`  | The Postgres functions above. |
| `schema.ts` | The table definitions.        |

## The retry rule

`decideRetry` returns `fail` for `agent` and `setup` failures. For an `infra` failure it returns `retry` when attempts are left, with a wait that doubles each time:

| Failed attempts before this one | Wait                            |
| ------------------------------- | ------------------------------- |
| 0                               | 30 seconds                      |
| 1                               | 1 minute                        |
| 2                               | 2 minutes                       |
| 3                               | 4 minutes                       |
| more                            | doubles, never above 15 minutes |

There is no random spread, because there is one machine and one instance.

## Who decides, who writes

`moveJob` decides nothing about retries. The caller (the worker) builds a `Move` with `successMove` or `failureMove` and passes it in. `moveJob` then runs `checkMove`, and writes only if the move passes ([ADR 0005](../adr/0005-caller-decides-the-retry.md)). `updateJob` instead takes a `decide` function, which the caller uses to pick the move from the job as it is while its row is locked; returning `null` writes nothing.

A `Move` has the new state, the new `attempt`, the new `nextRunAt`, and a failure when there is one. It can also name the state it expects (`from`): the move is then refused if the job is in any other state ([ADR 0016](../adr/0016-stop-and-recover.md)). And it can name the run it was made for (`runId`): the move is then refused if the job is on another run.

| Move                                               | Failure      | `attempt`                           | `nextRunAt` |
| -------------------------------------------------- | ------------ | ----------------------------------- | ----------- |
| `running` to `queued` (automatic retry)            | `infra` only | old plus 1, and below `maxAttempts` | set         |
| `running` to `failed`                              | any kind     | old plus 1                          | empty       |
| `running` to `queued` (cut off, `from: 'running'`) | none         | unchanged                           | empty       |
| `failed` or `cancelled` to `queued` (manual retry) | none         | 0                                   | empty       |
| any other allowed move                             | none         | unchanged                           | empty       |

## The run id

Each time a job enters `running` it gets a new **run id**, in the column `jobs.run_id`. The worker names its run in every move it writes, so a late result of an earlier run cannot change the run the job is on now ([ADR 0021](../adr/0021-run-ids-cancel-and-retry.md)). Every job and row carries `runId`: `null` when it has no live run, never left out.

The id stays while the run may still be alive. It is dropped when the worker moves the job to `done`, `failed` or `queued`, because the run is over by then. A move to `cancelled` keeps it: cancelling a job does not stop its run by itself. The worker stops the run and then releases it (`releaseRun`). Until then the job is not claimed again.

## Rules the database enforces

Some rules need more than one row or more than one caller. A plain function cannot guarantee them, so the database does.

| Rule                                              | How                                                                                                                     |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| One work item per ticket                          | A unique key on `source` and `trackerId`.                                                                               |
| One job per work item                             | A unique key on `work_item_id`.                                                                                         |
| A state change and its event are written together | One transaction.                                                                                                        |
| Two callers cannot move one job at once           | A row lock (`FOR UPDATE`). The second caller waits, sees the new state, and is rejected if its move is no longer legal. |
| Two workers never claim the same job              | `FOR UPDATE SKIP LOCKED` in `claimNextJob`.                                                                             |
| A write from an earlier run changes nothing       | The move names its run, and is checked against the job under the row lock.                                              |
| No second run while one may still be alive        | `claimNextJob` skips a job that carries a run id, and `checkMove` refuses to start one.                                 |
| A failure has a kind and a reason, or neither     | A `CHECK` on the events table.                                                                                          |

## Tables

- `work_items`: the ticket.
- `jobs`: our effort on it. `created_at` sets the order jobs are picked up in.
- `job_events`: the append-only log.

## Tests

Unit tests cover the pure files. Integration tests run against a real Postgres. They cover duplicate tickets, a rejected move writing nothing, a retry stored with its failure, a manual retry resetting `attempt`, two callers moving one job, the claim order, the lookup of known tracker ids, the count of open jobs, and the run id (new on each claim, dropped when a run is over, kept through a cancel, and a late write of an earlier run refused). They also cover the lookup by ticket key, two commands at once, a cancel at the moment of a claim or a finish, and a database that does not answer. One gap is known: no test proves the rollback when a failure happens after the update. The code uses one transaction, and no input can make the event insert fail.
