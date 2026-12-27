# 0014: Intake also limits open jobs

Status: accepted
Date: 2026-12-27

## Context

Intake caps how many jobs one poll creates ([ADR 0013](0013-poll-intake-fail-closed.md)), but that alone sets no ceiling on open work. With enough eligible tickets, every one becomes a job within a few polls, and young jobs can pile up faster than the owner can review them.

## Decision

- **Limit open jobs.** Intake creates a job only when the open job count plus the jobs created earlier in this poll is below the limit. The default limit is 3 and it is a parameter. A would-be create past the limit is deferred with reason `open-limit`.
- **Open means `queued` or `running`.** Jobs in `done`, `failed` or `cancelled` do not count. `countOpenJobs` in the `jobs` module reads the count before the poll decides.
- **Order of checks.** For each ticket, `decide` checks known, then `github-unknown`, then `taken`, then `open-limit`, then the per-poll cap. A ticket that is known, skipped or deferred for another reason does not use up the open limit or the cap.
- **Fail closed on bad limits.** A `maxOpenJobs` that is not a whole number above 0 allows no creates. An `openJobs` that is not a whole number at least 0 also allows none.

## Alternatives

- **Cap per poll only.** Simpler, but it only slows intake down: every eligible ticket still becomes a job after a few polls, with no ceiling on open work.
- **Also counting unreviewed draft pull requests as open.** Rejected for now. It would bound the review queue too, but it needs a pull request lookup for every open job on every poll, and the claim that opens draft pull requests does not exist yet.

## Consequences

- Limits apply to `queued` and `running` jobs only, so draft pull requests awaiting review can still pile up beyond the limit.
- A manual retry moves a `failed` or `cancelled` job back to `queued` and can exceed the limit, because intake checks only when it creates a job.
- Counting open jobs and then creating them is not atomic. Two intake processes could both pass the check and exceed the limit. Intake assumes one process, as the plan already says.
- A ticket deferred by the open limit is checked again next poll and created when a job is no longer open.
