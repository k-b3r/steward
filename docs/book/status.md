# Status and roadmap

Lessons kept from the old steward before pull request #57 was removed (2026-12-27): [old-steward-lessons.md](../old-steward-lessons.md).

Last updated: 2027-01-02.

## Built

| Part                                                                                                                                                                                                                  | State                      |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| Repository set up with shared lint, dependency and CI rules                                                                                                                                                           | Done                       |
| `jobs` module: create, read, list, move and claim jobs, lookup by ticket key, known-ticket lookup, open-job count, retry decisions                                                                                    | Done                       |
| `claim` module: the ticket key match, the GitHub read and write calls, who holds a ticket, the text for GitHub and `claimTicket` (the claim itself; the worker does not call it yet)                                  | Done                       |
| Database tables and four migrations                                                                                                                                                                                   | Done                       |
| 737 unit tests and 94 integration tests                                                                                                                                                                               | Passing                    |
| 21 decision records                                                                                                                                                                                                   | Written                    |
| Rules for the folder an agent edited, with a container test ([ADR 0015](../adr/0015-untrusted-agent-folder.md))                                                                                                       | Check in the runner module |
| Agent container arguments and the Pi image (runner plan step 2)                                                                                                                                                       | Built; image built by hand |
| Host git for the agent's folder: fresh copy, git dir outside it, commit with the claim marker, push never forced, refuses a login in the diff ([ADR 0020](../adr/0020-claim-with-a-draft-pr.md))                      | Done                       |
| A run id on each claim: a write made for an earlier run is refused ([ADR 0021](../adr/0021-run-ids-cancel-and-retry.md))                                                                                              | Done                       |
| The worker stops the run of a cancelled job, also one cancelled while no worker ran (the kill is a stand-in)                                                                                                          | Done                       |
| Commands to list, cancel and retry jobs (`pnpm job:list`, `job:cancel`, `job:retry`)                                                                                                                                  | Done                       |
| Fake runner, delay, and the moves for a finished run                                                                                                                                                                  | Done                       |
| Worker loop with the fake runner                                                                                                                                                                                      | Done                       |
| One worker per database, held by a Postgres lock                                                                                                                                                                      | Done                       |
| Stop cuts off the run and queues the job again; at start, jobs left `running` are recovered (the kill is a stand-in)                                                                                                  | Done                       |
| `intake` rules: ticket mapping, team matches, create/skip/defer, open-job and per-poll limits; known-ticket lookup and open-job count in `jobs`; Linear client: pages, retries, bounded waits, incomplete fetch fails | Built                      |
| GitHub check: branches and pull requests once per poll, read-only GET, fail closed                                                                                                                                    | Built                      |
| Intake in the worker: one team, known tickets skipped, per-ticket log, job creation, off by default and dry run only until a real runner exists ([ADR 0018](../adr/0018-intake-in-the-worker.md))                     | Done, not yet run live     |

## Not built yet

| Part                | What it will do                                                      |
| ------------------- | -------------------------------------------------------------------- |
| Claim in the worker | Call `claimTicket` after taking a job ([plan](../plans/claim.md)).   |
| Linear writes       | Write back to Linear. See the gaps below.                            |
| Failure classifier  | Turn an error into `infra`, `agent` or `setup`.                      |
| Real agent runner   | A fresh clone and sandboxed containers ([plan](../plans/runner.md)). |
| Check and push      | Run tests and lint on the agent's work, push it.                     |
| Pull request states | Open pull request, in review, merged.                                |
| API and dashboard   | Read and act on jobs.                                                |
| Review helper       | Answer questions about a pull request, then recommend fixes.         |

## Known gaps

- No test proves the rollback when a failure happens after the update inside `moveJob`.
- A work item that already exists is reused as stored. Refreshing work items from the tracker is a separate feature.
- The open job limit counts then creates, not atomically. The worker lock allows one intake process; a manual retry can still exceed the limit.
- A result that cannot be written leaves the job `running` until the worker restarts ([issue #100](https://github.com/k-b3r/steward/issues/100)).

- The old steward had a pull request (#55) for writing to Linear. It was closed, not merged. [Issue #77](https://github.com/k-b3r/steward/issues/77) records two Linear-write gaps that the rebuild must cover. Nothing of this is built here.
- The worker runs only the fake runner, so intake refuses `INTAKE_DRY_RUN=false` and real job creation stays blocked until the real runner exists ([plan](../plans/runner.md)).
- The Linear filter for your own In Progress tickets has not been checked against the real service. The first dry run does that.

## Next

1. **The owner's first dry run** of intake on the personal workspace ([how](intake-module.md#the-first-dry-run)).
2. The claim in the worker ([plan](../plans/claim.md)) and the real runner ([plan](../plans/runner.md)).

## Open decisions

- Whether the failure classifier uses plain rules only, or also a model for unclear cases (Jev was noted as an option).
- Where each run's working copy lives. Each run gets a fresh clone ([ADR 0015](../adr/0015-untrusted-agent-folder.md)). The leading idea is that the pushed branch is the truth for the code, and the database for the job.
- How two accounts (work and personal) are kept apart. The leading idea is one instance per account, with separate config, database and credentials.
