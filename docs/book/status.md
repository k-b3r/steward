# Status and roadmap

Lessons kept from the old steward before pull request #57 was removed (2026-12-27): [old-steward-lessons.md](../old-steward-lessons.md).

Last updated: 2027-01-02.

## Built

- Repository set up with shared lint, dependency and CI rules: done.
- `jobs` module: create, read, list, move and claim jobs, lookup by ticket key, known-ticket lookup, open-job count, retry decisions: done.
- `claim` module: the ticket key match, the GitHub read and write calls, who holds a ticket, the text for GitHub and `claimTicket`: done.
- Database tables and migrations: done.
- Rules for the folder an agent edited, with a container test ([ADR 0015](../adr/0015-untrusted-agent-folder.md)): check in the runner module.
- Agent container arguments and the Pi image (runner plan step 2): built; image built by hand.
- Containers of a run (runner plan step 3): network guard, time limit, removal by run and at start, tested with real rootless podman: built; the worker does not call them yet.
- Install and check containers (runner plan step 6): the first install and the checks of a clean export, with real rootless podman; the worker does not call them yet.
- Pi run outcome from headless events, DeepSeek sub-agent files for the container and a stand-in model server that runs real Pi in tests (runner plan step 7): done.
- The logins of one run (runner plan step 5): a short-lived Claude token and the OpenCode Go key from steward's own Pi login, tested with a stand-in `pi`; nothing calls it yet. The [login and its refresh test](working-on-steward.md#give-steward-its-own-login) are the owner's to do.
- Host git for the agent's folder: fresh copy, git dir outside it, commit with the claim marker, push never forced; diff rules refuse no change, `.github/`, `node_modules/` and a login ([ADR 0020](../adr/0020-claim-with-a-draft-pr.md)): done.
- A run id on each claim, refusing a write made for an earlier run ([ADR 0021](../adr/0021-run-ids-cancel-and-retry.md)): done.
- The worker stops the run of a cancelled job, also one cancelled while no worker ran (the kill is a stand-in): done.
- Commands to list, cancel and retry jobs (`pnpm job:list`, `job:cancel`, `job:retry`): done.
- Fake runner, delay, and the moves for a finished run: done.
- The claim in the worker: before a run; a ticket you hold cancels the job, and a job that fails gets one comment on its pull request. Off by default and refused while the runner is fake: done, never run live in the worker. One-off live trial of `claimTicket` and `noteFailure` on the private scratch repo (claim, rerun, owner branch, one failure comment): done, 2027-01-02.
- Worker loop with the fake runner: done.
- One worker per database, held by a Postgres lock: done.
- Stop cuts off the run and queues the job again; at start, jobs left `running` are recovered (the kill is a stand-in): done.
- A failed query is logged by its code only: done.
- A result write is retried before the job is left for recovery: done.
- `intake` rules: ticket mapping, team matches, create/skip/defer, open-job and per-poll limits; known-ticket lookup and open-job count in `jobs`; Linear client: pages, retries, bounded waits, incomplete fetch fails: built.
- GitHub check: branches and pull requests once per poll, read-only GET, fail closed: built.
- Intake in the worker: one team, known tickets skipped, per-ticket log, job creation, off by default and dry run only until a real runner exists ([ADR 0018](../adr/0018-intake-in-the-worker.md)): done, not yet run live.

## Not built yet

- Linear writes: write back to Linear. See the gaps below.
- Failure classifier: turn an error into `infra`, `agent` or `setup`.
- Real agent runner: a fresh clone, sandboxed containers and the job wiring that uses the run outcome ([plan](../plans/runner.md)).
- Check and push in a run: the real runner wiring the checks and the push.
- Pull request states: open pull request, in review, merged.
- API and dashboard: read and act on jobs.
- Review helper: answer questions about a pull request, then recommend fixes.

## Known gaps

- No test proves the rollback when a failure happens after the update inside `moveJob`.
- A work item that already exists is reused as stored. Refreshing work items from the tracker is a separate feature.
- The open job limit counts then creates, not atomically. The worker lock allows one intake process; a manual retry can still exceed the limit.
- The old steward had a pull request (#55) for writing to Linear. It was closed, not merged. [Issue #77](https://github.com/k-b3r/steward/issues/77) records two Linear-write gaps that the rebuild must cover. Nothing of this is built here.
- The worker runs only the fake runner, so intake refuses `INTAKE_DRY_RUN=false` and real job creation stays blocked until the real runner exists ([plan](../plans/runner.md)).
- The Linear filter for your own In Progress tickets has not been checked against the real service. The first dry run does that.

## Next

1. **The owner's first dry run** of intake on the personal workspace ([how](intake-module.md#the-first-dry-run)).
2. The real runner ([plan](../plans/runner.md)); the claim stays off until it exists.

## Open decisions

- Whether the failure classifier uses plain rules only, or also a model for unclear cases (Jev was noted as an option).
- Where each run's working copy lives. Each run gets a fresh clone ([ADR 0015](../adr/0015-untrusted-agent-folder.md)). The leading idea is that the pushed branch is the truth for the code, and the database for the job.
- How two accounts (work and personal) are kept apart. The leading idea is one instance per account, with separate config, database and credentials.
