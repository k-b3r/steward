# Plan: Linear intake

Status: draft for the owner. No code yet.

## What it does

Every few minutes, intake asks Linear for tickets that are "In Progress" and assigned to the owner. For each ticket we do not know yet, it calls `createJob`. The worker then picks the job up as it does today.

```mermaid
flowchart LR
  L[Linear API] -->|one page at a time| C[linear client]
  C --> M[map to WorkItem]
  M --> D[decide: new or known, cap]
  D -->|dry run on| LOG[log only]
  D -->|dry run off| J[createJob]
```

Out of scope: Todo proposals, writing to Linear, work accounts, webhooks.

## Layout and tiers

New module `src/modules/intake/`, a new top tier, so it may import `jobs` but never the reverse. In `.dependency-cruiser.cjs`: `tiers: [['jobs'], ['runner'], ['intake']]`. Flat layout ([ADR 0008](../adr/0008-flat-module-layout.md)).

| File                    | Kind  | Job                                                      |
| ----------------------- | ----- | -------------------------------------------------------- |
| `types.ts`              | types | `IntakeConfig`, `IntakeDecision`, `PollSummary`          |
| `map-issue.ts`          | pure  | Linear JSON node to `WorkItem`, or a typed skip          |
| `decide.ts`             | pure  | Which items to create now, which to defer, which to skip |
| `linear-client.ts`      | shell | GraphQL call, pages, retries. `fetch` and delay injected |
| `run-intake.ts`         | shell | One poll: fetch, decide, log, `createJob`                |
| `index.ts`, `README.md` |       | Public API: `runIntakePoll`, `createLinearClient`        |

Each has a test file beside it. The pure files go in `pureCorePaths` (ADR 0008 consequence).

Entry point `src/workers/intake/`: `index.ts` reads env, wires, handles SIGTERM. `run.ts` holds the loop (poll, then wait through the injected `delay`), like the worker.

`jobs` gets one new read function, `findKnownTrackerIds(db, source, ids)`, so a dry run can say "already has a job" without writing. Intake never queries `jobs` tables itself.

## Types

- Input to `decide`: `items: WorkItem[]`, `known: ReadonlySet<string>` (tracker ids), `maxNewPerPoll`.
- Output: `{ create: WorkItem[], deferred: WorkItem[], known: WorkItem[] }`.
- Linear types never leave `linear-client.ts` and `map-issue.ts`. Only `WorkItem` (from `jobs`) crosses.

## Invariants

1. Only issues in state named "In Progress", assigned to the key's owner, are asked for.
2. A ticket is matched by `trackerId`, never by `ticketKey`.
3. One poll never creates more than `maxNewPerPoll` jobs. Extra tickets are deferred, and logged as such.
4. With dry run on, no row is written in any table. The log lists each ticket as would create, deferred or known.
5. Dry run is on unless `INTAKE_DRY_RUN` is exactly `false`. A missing or odd value means on.
6. The API key is never in a log line, an error message, a thrown object or the repo.
7. A malformed issue is skipped with a warning (id only, no body) and never stops the page.
8. A poll that fails midway creates nothing it has not decided yet, and the next poll starts clean.
9. Running the same poll twice creates no second job for a ticket.
10. `body` is `''` when Linear has no description. Ticket text is never logged.

## Duplicates and restarts

`createJob` already returns `null` when the ticket has a job, and its insert is conflict-safe. So a restart, a second poll, or two intake processes cannot make two jobs. Intake counts a `null` as "known".

Nothing is stored for intake itself: no cursor, no "last poll" time. Each poll reads the whole filtered set. It is small, and the database is the truth about what exists. A crash between two `createJob` calls is fine: the next poll creates the rest.

Consequence to accept: a ticket that left and re-entered "In Progress", or whose job is `done` or `failed`, gets no new job. Retry stays a manual move on the job (ADR 0006). The existing known gap stays: an existing work item is not refreshed when the ticket text changes.

## The ticket already In Progress on first run

First run has nothing special in code. With dry run on, the log shows every ticket that would be created. The owner reads it. Then they set `INTAKE_DRY_RUN=false`, and those tickets become jobs, 3 per poll (invariant 3), the rest on the next polls. The old code had a "baseline" mode that silently skipped them; it was complex and surprising, so it is dropped. The owner moved the ticket to In Progress, so it is wanted. See question 1.

## Pagination, rate limits, errors

Checked on linear.app/developers (read 2026-12-27):

- Relay cursors: `first`, `after`, `pageInfo { hasNextPage endCursor }`. Default 50 per page. We use `first: 50` and loop until `hasNextPage` is false, with a page cap (20) so a bug cannot loop forever.
- Personal key header: `Authorization: <key>`, no `Bearer`.
- Limits for a personal key: 2,500 requests and 3,000,000 complexity points per hour; one query max 10,000 points. A page of 50 with about 7 fields is far below. At one poll per 5 minutes we use about 12 requests an hour.
- A limited request returns HTTP 429, with `RATELIMITED` in `errors` and `Retry-After` in seconds. We wait that long.
- Retry only 429 and 5xx, 4 tries, doubling delay, through the injected delay. Never retry 4xx otherwise.
- 401, or a GraphQL `errors` array: stop the poll, log status and the first message only. A 401 is a `setup` kind of problem: the loop logs it and keeps waiting, it does not crash or spin.
- Linear says polling is discouraged and webhooks are better. A webhook needs a public URL, which this box lacks. Polling at 5 minutes is cheap and fine.

Could not verify from the official docs: the filters `assignee: { isMe: { eq: true } }` and `state: { name: { eq: "In Progress" } }` (the docs show `state.type`, and `assignee.email`). The old code used both and a live probe on 2026-10-28 accepted them, but that note is from old code, not a fresh check. Also unverified: whether a GraphQL error can arrive with HTTP 200 (we handle both), and the exact error shape of a bad key. A dry run against the real workspace (step 6) settles these. I did not call the API.

## What is stored

No new table, no migration. Work items and jobs already hold everything. A new table would only be needed for a poll cursor or an audit of skipped tickets, and neither earns its place today. The key and settings come from env: `LINEAR_API_KEY`, `INTAKE_DRY_RUN`, `INTAKE_POLL_SECONDS` (300), `INTAKE_MAX_NEW_PER_POLL` (3). `.env.example` gets the names, no values. Only the entry point reads env.

## Steps (small PRs)

1. ADR 0013 (poll, no stored cursor, dry run default) and `intake` skeleton: `types.ts`, `map-issue.ts`, `decide.ts` with tests, tier added. Pure only.
2. `jobs.findKnownTrackerIds` with an integration test on the test database.
3. `linear-client.ts` with fake `fetch`: pages, retries, 429, 401, malformed node, key never in output.
4. `run-intake.ts`: one poll, dry run and live, cap, `null` from `createJob`. Integration test.
5. `workers/intake` entry point, script in the task runner, `.env.example`, README, book pages and `status.md` date.
6. Owner runs it once in dry run against the personal workspace and reads the log. Fix any filter surprise in a small PR. Then flip dry run off.

## Open questions

1. First run: queue every existing In Progress ticket, capped at 3 per poll? Recommend yes, after reading the dry-run log.
2. Filter "In Progress" by state name (renames break it) or by state type `started` (also matches "In Review")? Recommend name, kept as one named constant.
3. Poll every 5 minutes? Recommend yes, and the cap of 3 per poll.
4. When a queued ticket leaves In Progress or is cancelled in Linear, should the job be cancelled? Recommend no for now: separate feature, and intake stays create-only.
