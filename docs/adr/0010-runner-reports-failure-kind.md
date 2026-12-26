# 0010: The runner reports the failure kind

Status: accepted
Date: 2026-12-26

## Context

The worker needs a `FailureKind` to decide on a retry. No classifier exists.

## Decision

A run returns `{ ok: true }` or `{ ok: false, failure: { kind, reason } }`. The runner names the kind. `jobs` turns the result into a `Move` (`successMove`, `failureMove`), so the worker only wires.

## Alternatives

A separate classifier from raw errors: deferred, since only a fake runner exists and there are no real errors to classify.

## Consequences

Each real runner maps its own errors to a kind. A shared classifier can be added inside the runner module later.
