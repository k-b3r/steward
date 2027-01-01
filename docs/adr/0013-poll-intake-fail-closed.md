# 0013: Intake polls, fails closed on GitHub, and starts in dry run

Status: accepted (dry-run rule superseded by 0018)
Date: 2026-12-27

## Context

Steward must pick up Linear tickets that the owner moved to In Progress, without any new label or command. A ticket the owner does by hand must not also become a job. Plan: `docs/plans/intake.md`.

## Decision

- **Poll, no stored cursor.** Every few minutes intake asks Linear for the whole filtered set. The database decides what is new, by `trackerId`. No cursor or skip list is stored, so a restart or a second process cannot lose or double a ticket.
- **Fail closed on GitHub.** A job is created only when GitHub answered and showed no branch, and no open or merged pull request, that names the ticket key (a pull request names it by its title or its head branch: a merged one often has its branch deleted and a title without the key). If GitHub cannot answer, the ticket is deferred and tried again next poll. A closed, unmerged pull request alone does not count.
- **Whole-token key match.** `TST-1` never matches `TST-12`. A false skip is safe, a false take is not.
- **Cap per poll.** At most 3 new jobs per poll (a parameter).
- **Dry run by default.** Dry run is on unless `INTAKE_DRY_RUN` is exactly `false`. It logs what it would do and writes nothing.
- **The draft PR habit.** For a ticket done by hand, the owner opens a draft pull request first, then moves the ticket to In Progress. Steward sees the pull request and stays away.
- **Pure rules first.** `map-issue`, `match-key` and `decide` are pure files in the new top-tier `intake` module. The clients and the loop are shell, added later.

## Alternatives

- A Linear webhook: needs a public endpoint. Out of scope.
- A stored cursor: adds state that can drift from the database.
- Treat "cannot tell" as "free": risks a double job on a ticket someone is working.
- A Linear label or command to opt in: the owner wants nothing new in Linear.

## Consequences

- A ticket moved to In Progress without a draft pull request can be taken within one poll. The habit covers it.
- A skipped ticket is checked again each poll, so a pull request closed later makes it eligible.
- Intake stays on dry run until the claim and the real runner exist.
