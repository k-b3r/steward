# 0018: Run intake inside the worker, off by default, for one team

Status: accepted
Date: 2026-12-31

## Context

The [intake plan](../plans/intake.md) gave intake its own program, `src/workers/intake`. The owner decided otherwise before it was built. Intake also needs a switch, and the owner of a Linear key can have tickets in more than one team.

## Decision

- **One program.** Intake is a second loop in the worker process, beside the job loop, so a long job does not delay a poll. It runs under the worker's lock ([ADR 0016](0016-stop-and-recover.md)): a stop ends both loops, and after a lost lock no job is created.
- **Off by default.** Intake runs only when `INTAKE_ENABLED` is exactly `true`. When it is off, the worker makes no network call and needs no new setting.
- **One team.** `INTAKE_TEAM_KEY` names one Linear team, by the part of the ticket key before the dash. Tickets of other teams are dropped before any GitHub check, and only counted.
- **No real jobs until the real runner.** With intake on, the worker refuses `INTAKE_DRY_RUN=false`: it exits 1 with a message that names the setting and says real job creation is blocked until a real runner exists. One named constant in `settings.ts` allows it; the real-runner work flips that constant, not an environment variable.

## Alternatives

- **A separate intake program.** It needs its own lock, service and stop handling, for a loop that makes a few requests every five minutes.
- **On by default.** Updating the worker would start reading Linear without the owner asking.
- **Every team the key can see.** Steward would take tickets of teams it must not work on.
- **Allow real job creation behind a setting.** An environment variable could bypass the block, but a typo or stale setting would let the fake runner mark jobs `done` without work.

## Consequences

- The lock now enforces the one intake process that the open job limit assumes ([ADR 0014](0014-limit-open-jobs.md)).
- Intake and jobs share one process: a crash of one stops both.
- A failed poll is logged and tried again at the next one. It does not stop the job loop.
- A second team needs a new setting.
- Real job creation stays blocked until the real runner replaces the fake one; the poll code that creates jobs stays built and tested for that day.
