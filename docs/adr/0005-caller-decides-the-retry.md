# 0005: The caller decides the retry, the store only writes

Status: accepted
Date: 2026-11-21

## Context

In the throwaway spike, `moveJob` called `decideRetry` mid-transaction and silently wrote `queued` when the caller had asked for `failed`.

## Decision

`decideRetry(job, kind, now)` is pure, with no I/O or clock. The worker calls it and builds a `Move` (target state, `attempt`, `nextRunAt`, failure). `moveJob(db, id, move, now)` validates the move against the invariants and writes it with its event in one transaction. It decides nothing. Backoff is `30 s * 2^attempt`, capped at 15 minutes. `agent` and `setup` failures are never retried.

## Alternatives

Decide inside `moveJob`: rejected. The store asked for one state and wrote another.

## Consequences

The retry rule is tested with plain data. The worker has to classify failures into a `FailureKind` (a later feature).
