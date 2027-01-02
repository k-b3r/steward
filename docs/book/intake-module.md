# The intake module

Intake answers one question: which of your Linear tickets should steward work on?

Linear is the **tracker**, the tool where tickets live. Intake looks at tickets of one team that are in the state "In Progress" and assigned to the key's owner. A **ticket key** is the short label people say, such as `TST-12`. Intake turns each ticket into a **work item**, which is the ticket as steward stores it. Then it decides whether to make a **job**, which is steward's effort on that work item.

The module lives in `src/modules/intake/`. It owns no tables. It uses the key match and the GitHub read of the `claim` module (`src/modules/claim/`).

## The parts

| File               | Kind  | What it does                                                                                                        |
| ------------------ | ----- | ------------------------------------------------------------------------------------------------------------------- |
| `map-issue.ts`     | pure  | Turns one Linear issue into a work item, or a skip with a fixed reason. Checks the id, key, title, body and link.   |
| `match-team.ts`    | pure  | `isTeamTicket` says whether a ticket key belongs to the one team intake works for.                                  |
| `settings.ts`      | pure  | `parseIntakeSettings` reads the settings: off and dry run by default, dry run off refused while the runner is fake. |
| `decide.ts`        | pure  | For each ticket, in input order: create, or report known, skip or defer with a reason.                              |
| `linear-client.ts` | shell | `fetchIssues` reads the In Progress issues from Linear, page by page.                                               |
| `github-check.ts`  | shell | `checkTickets` turns one read of the branches and pull requests into evidence for each ticket.                      |
| `run-intake.ts`    | shell | `runPoll` does one poll: read, filter, check, decide, log, create.                                                  |
| `types.ts`         | types | The shapes shared inside the module.                                                                                |

Pure code takes data and returns data. It reads no clock and makes no network call. The shell does the reading and writing.

### The Linear client

`fetchIssues` asks Linear for issues with the state name `In Progress` that match `assignee.isMe`. It sends the personal API key in the `Authorization` header, without `Bearer`.

It reads 50 issues per page, with up to 20 pages. If more pages remain after the 20th, the fetch fails. It retries only HTTP 429 and 5xx, up to 4 tries in total. The wait starts at 1 second and doubles on each try, never above 30 seconds. A valid `Retry-After` header in seconds wins over the doubling, also capped at 30 seconds. Each request aborts after 15 seconds.

Any failure ends the whole fetch with `{ ok: false, error }`. That covers a timeout at any point, a network error, a body that is not valid JSON, a bad envelope, a missing or repeated cursor, and a 21st page. A partial list is never returned as complete.

A malformed issue is skipped with a warning. The warning carries only a safe id and a fixed reason. The API key and ticket text never enter a log line, an error or a skip.

### The GitHub check

`checkTickets` takes the ticket keys that have no job yet and returns one piece of evidence for each. It reads the repository's branches and every pull request once per poll, with `readRepo` from the `claim` module, then filters them per ticket key. Branches are read 100 per page, pull requests 100 per page with every state (`open`, `closed` unmerged and merged), both with a 20-page cap. A branch, pull request title or pull request head branch that names the key as a whole token is kept for that key.

A pull request merged with its branch deleted still reports its head branch name in `head.ref`, and its `state` is `closed` with a `merged_at` timestamp. The check maps that to `merged`. A closed pull request without a timestamp maps to `closed`.

GitHub issue search is not used for the pull request lookup: it covers title and body text, not the head branch, and it has index lag plus a lower rate limit. Listing all pull requests and matching locally is reliable. A page-cap overflow is `unknown`, never a partial list.

The check is read-only. Every call is a `GET` to the branches or pulls path. The token travels only in the `Authorization` header (`Bearer`), never in an error or a log line.

It follows the same retry rule as the Linear client: only HTTP 429, 5xx and GitHub's 403 rate limits retry, up to 4 tries. The wait starts at 1 second, doubles, uses a valid `Retry-After` in seconds when present, and is capped at 30 seconds. Each request aborts after 15 seconds, including while the body is read. Failed response bodies are cancelled before a wait or a return.

Any failure, timeout, bad JSON, unexpected shape or page-cap overflow makes every key's evidence `unknown`. A branch list failure skips the pull request call; a pull request list failure makes every key unknown too. `unknown` never means "free": `decide` defers the ticket.

### The key match

`namesKey`, in the `claim` module, matches a ticket key as a whole token, ignoring case. The character before the key must not be a letter or a digit. The character after the key must not be a digit.

- `TST-1` matches `feat/tst-1-fix` and `TST-1: add x`.
- `TST-1` does not match `TST-12`, `TST-100` or `XTST-1`.
- `TST-1-2` counts as `TST-1`, because the character after the key is not a digit.
- An empty key matches nothing.

A false skip is safe. A false take is not.

## One poll

`runPoll` does these steps, in order:

1. Read the In Progress tickets from Linear.
2. Keep the tickets of one **team**: the part of the ticket key before the dash, such as `TST`, must equal the team key, ignoring case. The others are only counted.
3. Ask the database which of them already have a job.
4. Ask GitHub about the rest.
5. Count the open jobs and `decide`.
6. Log one line per ticket and a summary, and call `createJob` for each `create`.

**Dry run** means step 6 only logs `would create`. No row is written. While the runner is fake, `INTAKE_DRY_RUN=false` is refused at start: real job creation is blocked until a real runner exists ([ADR 0018](../adr/0018-intake-in-the-worker.md)).

A poll never rejects. If Linear or the database fails, it logs why and returns, and the next poll tries again. It logs no ticket text: a failed database query puts the ticket text in its error message, so only the error code is shown. A ticket that cannot be stored is logged and left for the next poll, and the others still get their turn. A ticket that got a job in the meantime counts as known. After a stop, no further job is created.

## How it runs

Intake is part of the worker, not a program of its own ([ADR 0018](../adr/0018-intake-in-the-worker.md)). When it is on, the worker polls once at start and then every 300 seconds, in a second loop beside the job loop. A long job does not delay a poll. A stop (Ctrl-C or `SIGTERM`) ends both loops, and cuts off a request that is on its way. If the worker loses its lock, no job is created. The GitHub token comes from `gh auth token --user` for your account, read again at each poll, and goes only to GitHub.

## Settings

Intake is **off** unless you turn it on. While it is off, the worker makes no network call and needs none of these.

| Setting                   | Needed     | What it is                                                                |
| ------------------------- | ---------- | ------------------------------------------------------------------------- |
| `INTAKE_ENABLED`          | to turn on | Exactly `true` turns intake on.                                           |
| `INTAKE_DRY_RUN`          | no         | Dry run is on. Exactly `false` is refused until a real runner exists.     |
| `INTAKE_TEAM_KEY`         | when on    | The letters before the dash in your ticket keys (`TST` in `TST-12`).      |
| `LINEAR_API_KEY`          | when on    | A personal Linear API key.                                                |
| `GH_ACCOUNT`              | when on    | The GitHub account whose `gh` login is used. `gh auth status` lists them. |
| `GITHUB_REPO`             | when on    | The repository checked for branches and pull requests, as `owner/name`.   |
| `INTAKE_POLL_SECONDS`     | no (`300`) | Seconds between polls, from 10 to 86400.                                  |
| `INTAKE_MAX_NEW_PER_POLL` | no (`3`)   | The most jobs one poll creates.                                           |
| `INTAKE_MAX_OPEN_JOBS`    | no (`3`)   | No job is created while this many are queued or running.                  |

A missing or bad setting stops the worker at start with exit code 1. The message names the setting, never its value. The same happens if `gh` has no token for `GH_ACCOUNT`. Today `INTAKE_DRY_RUN=false` is one of those bad settings: the worker exits 1 and says that real job creation is blocked until a real runner exists.

## The first dry run

A **dry run** only reads: it lists what intake would do and writes nothing. Run it once, and check each line against Linear and GitHub. Run these commands from the repository folder, in one terminal.

First, make an empty database just for dry runs, and create its tables. This uses the throwaway Postgres from [Working on steward](working-on-steward.md#run-the-integration-tests); start it first. Any PostgreSQL 14 or newer works.

```sh
createdb -h 127.0.0.1 -p 55432 steward_dryrun
for f in drizzle/*.sql; do psql -h 127.0.0.1 -p 55432 -d steward_dryrun -v ON_ERROR_STOP=1 -q -f "$f"; done
```

Then set the settings. Replace the team key, the account and the repository with yours. The last line asks for your Linear key: paste it and press Enter. It is not shown, and it is not saved in your shell history.

```sh
export DATABASE_URL=postgres://$USER@127.0.0.1:55432/steward_dryrun
export INTAKE_ENABLED=true
export INTAKE_TEAM_KEY=TST
export GH_ACCOUNT=your-github-login
export GITHUB_REPO=owner/name
read -rs LINEAR_API_KEY && export LINEAR_API_KEY
```

Leave `INTAKE_DRY_RUN` unset. Start the worker:

```sh
pnpm worker
```

You should see something like this:

```text
worker started (fake runner)
intake on (dry run): team TST, repo owner/name, every 300 s
intake: TST-12: would create
intake: TST-15: skip (taken)
intake: poll done (dry run): would-create=1 skipped=1 deferred=0 known=0 other-team=0 malformed=0
```

Each line starts with the time, left out here. Stop with Ctrl-C, then run `unset LINEAR_API_KEY`.

What to check:

- Every ticket that is In Progress and yours, in that team, is listed. If one is missing, or a ticket of someone else is listed, write it down: the Linear filter has not been checked against the real service yet.
- Every `skip (taken)` has a branch or an open or merged pull request that names the ticket.
- Every `would create` has none.

What the other lines mean:

| Line                                       | Likely cause                                                                               |
| ------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `poll failed ... Linear ...`               | The Linear key is wrong, or Linear is unreachable. The rest of the line says which.        |
| `github: ...` and `defer (github-unknown)` | `GITHUB_REPO` is wrong, the account cannot read it, or GitHub is unreachable.              |
| Only `other-team=...` above 0              | `INTAKE_TEAM_KEY` is not the key of your team.                                             |
| `defer (open-limit)` or `defer (cap)`      | A limit was reached. Raise `INTAKE_MAX_OPEN_JOBS` or `INTAKE_MAX_NEW_PER_POLL` to see all. |

Dry run is the only mode for now. Setting `INTAKE_DRY_RUN=false` stops the worker at start with exit code 1: real job creation is blocked until a real runner exists. The refusal lives in one named constant in `settings.ts` that the real-runner work flips, so no environment variable can bypass it ([ADR 0013](../adr/0013-poll-intake-fail-closed.md), [ADR 0018](../adr/0018-intake-in-the-worker.md)).

## The decision order

`decide` takes a list of candidates. A candidate is a work item plus what GitHub said about it. The checks run in this order, for each ticket:

| Order | Check                                                             | Action   | Reason           |
| ----- | ----------------------------------------------------------------- | -------- | ---------------- |
| 1     | A job already exists for the ticket's tracker id                  | `known`  | none             |
| 2     | GitHub could not answer                                           | `defer`  | `github-unknown` |
| 3     | A branch, or an open or merged pull request, names the ticket key | `skip`   | `taken`          |
| 4     | Open jobs plus jobs created in this poll reach the open limit     | `defer`  | `open-limit`     |
| 5     | Jobs created in this poll reach the per-poll cap                  | `defer`  | `cap`            |
| 6     | None of the above                                                 | `create` | none             |

Notes on the checks:

- Check 1 matches the ticket's `trackerId`, not its ticket key. The tracker id never changes. The ticket key can change if the ticket moves to another team.
- Check 2 fails closed. If GitHub did not answer, no job is created and the ticket is tried again next poll.
- Check 3 looks at branch names, pull request titles and pull request head branch names. A **draft pull request** counts as open. A closed, unmerged pull request alone does not count. A branch left behind by a closed pull request does count.
- Checks 4 and 5 count only `create` results. A ticket that is known, skipped or deferred for an earlier reason does not use an open slot or a poll slot.
- A limit fails closed too. If `maxNewPerPoll` or `maxOpenJobs` is not a whole number above 0, no job is created. If `openJobs` is not a whole number at least 0, no job is created either.

## Four tickets, one poll

Suppose the open job count is 0, the open limit is 3 and the per-poll cap is 3. A poll sees four candidates:

| Ticket | What intake sees                                                        | Decision                   | Why                                                   |
| ------ | ----------------------------------------------------------------------- | -------------------------- | ----------------------------------------------------- |
| TST-1  | A job already exists for its tracker id                                 | `known`                    | Checked first. No new job.                            |
| TST-2  | Your draft pull request names TST-2                                     | `skip` (`taken`)           | A draft pull request counts as open. You are on it.   |
| TST-3  | Only a closed, unmerged pull request names TST-3, and no branch is left | `create`                   | A closed, unmerged pull request alone does not count. |
| TST-4  | GitHub could not answer                                                 | `defer` (`github-unknown`) | Fail closed. Tried again next poll.                   |

The poll creates one job, for TST-3.

## Keeping a ticket for yourself

Intake looks only at GitHub to tell whether someone is on a ticket. When you do a ticket by hand, leave one of these on GitHub:

- A branch on GitHub with the ticket key in its name, as a whole token. For example `TST-7` or `feat/TST-7-fix`.
- Or a pull request whose title or head branch names the key. An open pull request, draft or not, is enough. A merged one is enough too.

A local-only branch is invisible. If the branch is never pushed to GitHub, intake cannot see it. The safe habit is to open a draft pull request first, then move the ticket to In Progress ([ADR 0013](../adr/0013-poll-intake-fail-closed.md)).

If you delete the branch without a pull request, nothing on GitHub names the key any more. Steward then takes the ticket on a later poll. The same happens when a pull request is closed without merge and its branch is deleted: a closed, unmerged pull request alone does not keep the ticket.

## Limits

An **open job** is a job in `queued` or `running`. Jobs in `done`, `failed` or `cancelled` are not open.

- **Open limit.** Before a poll creates a job, it adds the open jobs to the jobs created earlier in the same poll. If that sum is at or above the open limit, the ticket is deferred with `open-limit` and tried again next poll.
- **Per-poll cap.** One poll creates at most the cap in new jobs. The rest are deferred with `cap`.
- **Defaults.** Both defaults are 3: 3 open jobs and 3 new jobs per poll. `parseIntakeSettings` reads them from `INTAKE_MAX_OPEN_JOBS` and `INTAKE_MAX_NEW_PER_POLL` ([ADR 0013](../adr/0013-poll-intake-fail-closed.md), [ADR 0014](../adr/0014-limit-open-jobs.md)).
- **Finished jobs free a slot.** The open limit counts only `queued` and `running`. A draft pull request waiting for review does not count, so draft pull requests can pile up past the limit.
- **A manual retry can exceed the limit.** A manual retry moves a `failed` or `cancelled` job back to `queued`. Intake checks the limit only when it creates a job, so the open count can pass the limit this way.
- **Not atomic.** Counting the open jobs and creating new ones are separate steps. Two intake processes could both pass the check. The worker lock allows only one.

## See also

- [Plan: Linear intake](../plans/intake.md)
- [ADR 0013: Intake polls, fails closed on GitHub, and starts in dry run](../adr/0013-poll-intake-fail-closed.md)
- [ADR 0014: Intake also limits open jobs](../adr/0014-limit-open-jobs.md)
