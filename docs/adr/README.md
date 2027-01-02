# Decisions

One short file per hard-to-reverse decision. An ADR is never rewritten: a changed decision gets a new ADR that supersedes the old one, and only the old status line changes.

| #                                             | Decision                                             | Status   |
| --------------------------------------------- | ---------------------------------------------------- | -------- |
| [0001](0001-rebuild-in-steward-dev.md)        | Rebuild steward in steward-dev, one module at a time | accepted |
| [0002](0002-modular-monolith-with-tiers.md)   | Modular monolith with tiers                          | accepted |
| [0003](0003-split-work-item-and-job.md)       | Split WorkItem and Job into two tables               | accepted |
| [0004](0004-five-job-states.md)               | Start with five job states                           | accepted |
| [0005](0005-caller-decides-the-retry.md)      | The caller decides the retry, the store only writes  | accepted |
| [0006](0006-manual-retry-resets-attempt.md)   | A manual retry resets attempt to 0                   | accepted |
| [0007](0007-runs-derived-from-job-events.md)  | No runs table, runs are derived from job events      | accepted |
| [0008](0008-flat-module-layout.md)            | Modules start flat, no domain folder yet             | accepted |
| [0009](0009-name-ids-by-owner.md)             | Name ids after who owns them                         | see 0021 |
| [0010](0010-runner-reports-failure-kind.md)   | The runner reports the failure kind                  | accepted |
| [0011](0011-postgres-is-the-queue.md)         | Postgres is the queue                                | accepted |
| [0012](0012-model-key-by-env-var.md)          | Pass the model key as an environment variable        | see 0019 |
| [0013](0013-poll-intake-fail-closed.md)       | Intake polls, fails closed, and starts in dry run    | see 0018 |
| [0014](0014-limit-open-jobs.md)               | Intake also limits open jobs                         | accepted |
| [0015](0015-untrusted-agent-folder.md)        | Treat the folder an agent edited as untrusted        | accepted |
| [0016](0016-stop-and-recover.md)              | One worker, and what a stop or restart does to a job | accepted |
| [0017](0017-run-tsx-no-build-step.md)         | Run the worker through tsx, with no build step       | accepted |
| [0018](0018-intake-in-the-worker.md)          | Run intake in the worker, off by default, one team   | accepted |
| [0019](0019-logins-in-the-agent-container.md) | Logins and open internet in the agent container      | accepted |
| [0020](0020-claim-with-a-draft-pr.md)         | Claim a ticket with a draft PR and a commit marker   | accepted |
| [0021](0021-run-ids-cancel-and-retry.md)      | Give each run an id, for a safe cancel and retry     | accepted |
