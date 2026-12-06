# 0006: A manual retry resets attempt to 0

Status: accepted
Date: 2026-11-21

## Context

`attempt` counts failed attempts and is compared with `maxAttempts` by `decideRetry`. A person who retries a `failed` or `cancelled` job by hand has decided to try again.

## Decision

`failed -> queued` and `cancelled -> queued` set `attempt` to 0. Automatic retries (`running -> queued`) add 1.

## Alternatives

Keep `attempt`: rejected. A job already at `maxAttempts` would fail on its next infra error with no retry.

## Consequences

`attempt` and the run count diverge: the run count (see 0007) never resets.
