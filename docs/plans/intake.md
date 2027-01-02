# Plan: Linear intake

Status: updated 2027-01-01. Steps 1 to 5 are built: the pure rules in `src/modules/intake/` (ticket mapping, team matching, create, skip and defer, including the open job limit, settings), key matching (now in `src/modules/claim/`), `jobs.findKnownTrackerIds` and `jobs.countOpenJobs`, `linear-client.ts` (pagination, retries, bounded waits, fail on an incomplete fetch), `github-check.ts` (branches and pull requests once per poll, fail closed as unknown), the poll in `run-intake.ts`, and its loop in the worker, off by default ([ADR 0018](../adr/0018-intake-in-the-worker.md)). The owner's first dry run has not happened.

## What it does

Steward works while the owner is away. Nothing new shows in Linear: no label, no command. Every few minutes intake asks Linear for tickets that are "In Progress" and assigned to the owner, and keeps those of one team. For each new ticket it asks GitHub whether someone is already on it. If not, it calls `createJob`.

```mermaid
flowchart LR
  L[Linear API] --> C[linear client]
  C --> M[map to WorkItem]
  M --> T{ticket of the one team?}
  T -->|no| N[count only]
  T -->|yes| G{GitHub: branch or PR for the key?}
  G -->|yes| S[skip, log]
  G -->|cannot tell| W[defer, log]
  G -->|no| O{open jobs plus this poll below 3?}
  O -->|no| W
  O -->|yes| D{under 3 new jobs this poll?}
  D -->|no| W
  D -->|yes| R{dry run on?}
  R -->|on| LOG[log only]
  R -->|off| J[createJob]
```

The owner's habit is the signal: for a ticket done by hand, open a draft PR first, then move the ticket to In Progress. Steward sees that PR and stays away. Out of scope: Todo proposals, writing to Linear, work accounts, webhooks, cancelling a job when the ticket moves away, several repos.

## Layout and tiers

New module `src/modules/intake/`, the top tier (`tiers: [['jobs'], ['claim', 'runner'], ['intake']]`). Flat ([ADR 0008](../adr/0008-flat-module-layout.md)). Since [the claim](claim.md), the key match and the GitHub read live in `src/modules/claim/`.

| File               | Kind  | Job                                                                       |
| ------------------ | ----- | ------------------------------------------------------------------------- |
| `types.ts`         | types | `IntakeConfig`, `Evidence`, `PollSummary`                                 |
| `map-issue.ts`     | pure  | Linear node to `WorkItem`, or a typed skip                                |
| `match-team.ts`    | pure  | Is this ticket key one of the configured team's?                          |
| `settings.ts`      | pure  | The settings from env: off and dry run by default, dry run off refused    |
| `decide.ts`        | pure  | Per ticket: create, skip (taken), defer (github-unknown, open-limit, cap) |
| `linear-client.ts` | shell | GraphQL, pages, retries. `fetch` and delay injected                       |
| `github-check.ts`  | shell | Evidence per ticket from one read of branches and pulls (`claim`)         |
| `run-intake.ts`    | shell | One poll: fetch, check, decide, log, `createJob`                          |

Each has a test beside it; pure files join `pureCorePaths`. There is no separate program ([ADR 0018](../adr/0018-intake-in-the-worker.md)): `src/workers/worker/intake.ts` builds the poll from the settings, the clients and `jobs`, and runs it on a timer beside the job loop, under the worker lock. `src/platform/gh-token.ts` reads the GitHub token. `jobs` gains two reads: `findKnownTrackerIds`, so a dry run can say "known", and `countOpenJobs`, the open count passed to `decide`. Linear and GitHub types never leave their client files.

## Key matching

The key (`TST-1`) is matched as a whole token, case-insensitive: the character before it is not a letter or digit, and the character after it is not a digit. So `TST-1`, `feat/tst-1-fix`, `TST-1: add x` match; `TST-12`, `TST-100`, `XTST-1` do not. Because of the digit rule, `TST-1-2` counts as `TST-1`, which is acceptable (a false skip is safe, a false take is not). All branches and pull requests are listed, not searched: `match-key.ts` (in the `claim` module) decides on every branch name, PR title and PR head branch.

## GitHub check

- Skipped as taken: any remote branch matching the key; any PR whose title or head branch matches the key that is open (draft or not) or merged. A closed, unmerged PR alone does not count (abandoned), but its branch, if still there, does. A merged PR often has its branch deleted and a title without the key, so the head branch name is checked too. Reason: an open or merged PR means someone is on it or done. See [ADR 0013](../adr/0013-poll-intake-fail-closed.md).
- Config: one target repo `GITHUB_REPO=owner/name`, shared with the claim. Only that repo is checked.
- Token (owner's decision): the existing `gh` login, one per account. The account is named in config (`GH_ACCOUNT`, here `k-b3r`) and read with `gh auth token --user`, never the active account. That token can write, so intake only ever calls read endpoints, and the token never enters an agent container.
- Cannot reach GitHub (network, 401, 403, 429, 5xx, bad JSON): the ticket is deferred, never created. Retries 429, 5xx and a rate-limit 403 (remaining quota 0 or `Retry-After`) up to 4 tries, with the same doubling waits and 30 s cap as Linear; a plain 403, a timeout or a network error fails at once. Then the poll ends for that ticket, logged with status only. Fail closed.
- Cost and lookup: branches and pull requests each listed once per poll (paginated); pull requests in every state. GitHub issue search covers title and body text, not the PR head branch, and has index lag plus a lower rate limit, so intake lists `/pulls?state=all` (100 per page, 20-page cap) and matches title and head branch locally. A cap overflow is unknown. Known tickets are never rechecked.

## Invariants

1. Only issues in the state named "In Progress", assigned to the key's owner, are asked for.
2. A ticket is matched to a job by `trackerId`, never by `ticketKey`.
3. A ticket is created only when GitHub answered and showed no matching branch or open or merged PR.
4. If GitHub cannot answer, no job is created for that ticket, and the next poll tries again.
5. A key matches a branch, PR title or PR head branch only as a whole token: `TST-1` never matches `TST-12`.
6. One poll never creates more than 3 jobs. The rest are deferred and logged.
7. A poll creates no job once 3 are in `queued` or `running`. Jobs in `done`, `failed` or `cancelled` do not count.
8. With dry run on, no row is written in any table. The log says would create, skip, defer or known.
9. Dry run is on unless `INTAKE_DRY_RUN` is exactly `false`, which the worker refuses while the runner is fake.
10. Neither the Linear key nor the GitHub token is ever in a log line, error, thrown object or the repo.
11. A malformed issue is skipped with a warning (id only) and never stops the page.
12. Intake makes no write call to GitHub or Linear.
13. The same poll twice creates no second job for a ticket. Ticket text is never logged.
14. Intake is off unless `INTAKE_ENABLED` is exactly `true`: no network call, and no other setting needed.
15. Only tickets of `INTAKE_TEAM_KEY` are checked or created.
16. No job is created after a stop or a lost worker lock.

## Duplicates, restarts, first run

`createJob` already returns `null` when the ticket has a job, and its insert is conflict-safe, so restarts and repeat polls cannot double a job (and the worker lock allows one intake process). Intake stores no cursor and no skip list: each poll reads the filtered set again and the database is the truth. A skipped ticket is simply checked again next poll, so a PR closed later makes it eligible.

First run has no special mode. With dry run on, the log shows what would be created and what was skipped as taken. The settings parser refuses `INTAKE_DRY_RUN=false` while the runner is fake: the worker exits 1 at start until a real runner exists. When the real runner lands, eligible tickets become jobs, up to 3 per poll, and only while fewer than 3 jobs are `queued` or `running`. A job that is `done` or `failed` never gets a new job from intake (retry is manual, ADR 0006).

## Pagination, rate limits, errors (Linear)

Checked on linear.app/developers, 2026-12-27: Relay cursors (`first`, `after`, `pageInfo.hasNextPage`, `endCursor`), 50 by default. Personal key header is `Authorization: <key>`, no `Bearer`. Limits: 2,500 requests and 3,000,000 complexity points per hour, 10,000 per query. HTTP 429 carries `RATELIMITED` and `Retry-After` in seconds.

Our choices from that: `first: 50` and a cap of 20 pages; about 12 requests an hour; retry only 429 and 5xx, 4 tries, doubling delay through the injected delay, with a valid `Retry-After` winning over the doubling and every wait capped at 30 s; a 401 or a GraphQL `errors` array ends the poll with status and first message only (the loop logs and waits, it does not spin); each request aborts after 15 s; a timeout, network error, bad JSON, malformed envelope, missing or repeated cursor, or a 21st page fails the whole fetch, so a partial result is never returned.

Not verified from official docs: the filters `assignee: { isMe: { eq: true } }` and `state: { name: { eq: "In Progress" } }` (docs show `state.type`, `assignee.email`; old code used both and a 2026-10-28 probe accepted them), an error with HTTP 200, a bad-key response shape. The dry run settles these. The Linear API was not called.

## What is stored

No new table, no migration. Settings are env: `INTAKE_ENABLED`, `INTAKE_DRY_RUN`, `INTAKE_TEAM_KEY`, `LINEAR_API_KEY`, `GH_ACCOUNT`, `GITHUB_REPO`, `INTAKE_POLL_SECONDS` (300, 10 to 86400), `INTAKE_MAX_NEW_PER_POLL` (3), `INTAKE_MAX_OPEN_JOBS` (3). Names go in `.env.example`, no values. Only `INTAKE_ENABLED` is read while it is not `true`. A missing or bad setting stops the worker at start with exit code 1 and names the setting. `INTAKE_DRY_RUN=false` is refused that way until a real runner exists; one named constant in `settings.ts` allows it, not an environment variable.

## The claim, and what is still missing

Decided by the owner: the branch is named exactly the ticket key (for example `TST-12`), with no prefix.

The claim is a draft PR opened first, then the agent works in it. It needs push access, so it is not intake: it belongs to the worker, after a job is claimed and before the run. Old design (`origin/main:src/claim.ts`): check identity, look for open PRs for the key, then reuse, skip or push an empty commit on branch `TST-1` and open a draft PR. Lessons to keep: the PR body holds only the ticket link and one fixed line (ticket text is untrusted, the PR may be public); PRs by other accounts are ignored; a retry after a failed PR call finds the branch already pushed and goes straight to the PR. The empty commit exists because GitHub refuses a PR with no commits between the branches (checked 2026-12-29; see the [claim plan](claim.md#checked-on-github-2026-12-29-private-scratch-repo)).

The claim also closes the gap between intake and the run: if the owner opens a PR after the job exists, the claim sees it and skips.

Until the claim exists, nothing doubles or loses a ticket: `createJob` makes one job per ticket, and an untaken ticket stays In Progress so the next poll sees it. What it cannot do is signal "taken" to GitHub, so a second tool would not see it. Plainly, AFK work needs all of these, none built yet:

1. Claim by draft PR (write token, worker only).
2. Real runner: fresh clone, container, no credentials.
3. Check and push after the run, with the validation report.
4. Reconciler for a crash mid-run.

Intake stays on dry run until the claim and the real runner exist, and the worker refuses `INTAKE_DRY_RUN=false` while the runner is fake. One race stays open even then: the owner moves a ticket to In Progress without a draft PR and works by hand; steward may take it within 5 minutes. The habit covers it.

## Steps (small PRs)

1. ADR 0013 (poll, no cursor, fail closed on GitHub, dry run default), skeleton, `map-issue`, `match-key`, `decide` with tests, tier added.
2. `jobs.findKnownTrackerIds` with an integration test.
3. `linear-client.ts` (fake fetch: pages, retries, 429, 401, malformed node, key never in output).
4. `github-check.ts` (same style; also confirm token permissions).
5. Built: `run-intake.ts` (calls `countOpenJobs` and passes the count and `INTAKE_MAX_OPEN_JOBS` to `decide`), integration test; then its loop in the worker (`pnpm worker` runs both), `.env.example`, README, book pages.
6. Owner runs it once in dry run on the personal workspace ([how](../book/intake-module.md#the-first-dry-run)), reads the log, fixes filter surprises.
7. Later, separate plans: claim, real runner. Before any work repo: employer approval for sending code to the model, and the key proxy (ADR 0012).

## Decided

[ADR 0013](../adr/0013-poll-intake-fail-closed.md) decided both earlier open questions:

- A merged pull request for the key counts as taken. A closed, unmerged pull request alone does not.
- Intake stays in dry run until the claim and the real runner exist.

[ADR 0014](../adr/0014-limit-open-jobs.md) added the open job limit: a poll creates no job once 3 are in `queued` or `running`, with `done`, `failed` and `cancelled` not counted.

[ADR 0018](../adr/0018-intake-in-the-worker.md) decided that intake runs inside the worker, is off by default, takes one team, and refuses `INTAKE_DRY_RUN=false` while the runner is fake.
