# Concepts

## Work item

A **work item** is a ticket, as the tracker reports it. It holds the title, the body, the link, and three ids.

| Field                  | Meaning                                                                                                                                                              | Example             |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| `source`               | Which tracker it came from. Today only `linear`.                                                                                                                     | `linear`            |
| `trackerId`            | The tracker's own id for the ticket. It never changes.                                                                                                               | `b1f3a8d2-77c4-...` |
| `ticketKey`            | The label people say out loud. A person can name a job by it. It can change with the team, but Steward keeps the key it first stored and a command matches that one. | `TST-12`            |
| `title`, `body`, `url` | The ticket text and its link.                                                                                                                                        |                     |

A work item also has an `id`: our own row key, made by the database. `source` plus `trackerId` is unique, so one ticket is one work item.

## Job

A **job** is our effort on one work item. The tracker never sees it.

| Field         | Meaning                                                             |
| ------------- | ------------------------------------------------------------------- |
| `id`          | Our own id, made by the database.                                   |
| `workItem`    | The ticket this job is for.                                         |
| `state`       | Where the job is now. See below.                                    |
| `attempt`     | How many attempts have failed so far.                               |
| `maxAttempts` | How many failed attempts are allowed.                               |
| `nextRunAt`   | When a queued job may start again. Empty means as soon as possible. |
| `runId`       | The id of the latest run while it may still be alive, else empty.   |

A work item has at most one job. The job and the work item are separate tables because two different things change them: the tracker changes the ticket, and the worker changes the job ([ADR 0003](../adr/0003-split-work-item-and-job.md)).

## States

A job is in one of five states.

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> running
    queued --> cancelled
    running --> done
    running --> queued: automatic retry
    running --> failed
    running --> cancelled
    failed --> queued: manual retry
    cancelled --> queued: manual retry
    done --> [*]
```

- `done` is final.
- A move to the same state is never allowed.
- A person cancels a `queued` or `running` job, and retries a `failed` or `cancelled` one, with `pnpm job:cancel` and `pnpm job:retry`.
- Later features add states, such as one for an open pull request ([ADR 0004](../adr/0004-five-job-states.md)).

## Event

An **event** is one row in an append-only log. Each state change writes one. It records the old state, the new state, the time, and the failure if there was one. Events are never edited or deleted. A move from `running` back to `queued` with no failure means a stop cut the run off.

## Failure

A failure has a **kind** and a **reason**.

| Kind    | Meaning                                               | Retried?                                        |
| ------- | ----------------------------------------------------- | ----------------------------------------------- |
| `infra` | The environment broke: out of memory, a network drop. | Yes, with a wait, while tries remain.           |
| `agent` | The agent ran but its result is not usable.           | No, not by backoff. A later feature handles it. |
| `setup` | Bad configuration or credentials.                     | Never.                                          |

## Runner

The **runner** does the work of one job and answers with success, or a failure kind and reason ([ADR 0010](../adr/0010-runner-reports-failure-kind.md)). It gets a signal that aborts when the worker stops or the job is cancelled, and comes with a way to kill what is left of a run. Today the module holds the containers of a run (with the network guard), the agent container's arguments, the `.git` check, the host git step of the real one, the fetch of a run's logins, the rules that read Pi's headless events into an outcome, the DeepSeek sub-agent files and only a fake runner.

## Run

A **run** is one execution of a job. There is no table for runs. A run starts at an event that moves the job to `running` and ends at the next event for that job. Its outcome and failure are on that next event ([ADR 0007](../adr/0007-runs-derived-from-job-events.md)).

Each run also has a **run id**, a new one every time. The worker names it in what it writes, and what it starts for the run (such as a container) carries it. So an old run can never change, or stop, a newer one ([ADR 0021](../adr/0021-run-ids-cancel-and-retry.md)).

## Attempt and retries

`attempt` counts failed attempts. A stopped run uses none. A job found `running` when a worker starts uses one, as an `infra` failure. A person who retries a `failed` or `cancelled` job by hand resets `attempt` to 0, so the job gets a full set of tries again. The run count keeps going and never resets ([ADR 0006](../adr/0006-manual-retry-resets-attempt.md)).
