# 0004: Start with five job states

Status: accepted
Date: 2026-11-21

## Context

The old design had 13 states. Several (`proposed`, `declined`, `pr_open`, `ci_failed`, `in_review`, `changes_requested`, `merged`) were added for later phases and nothing set them.

## Decision

`JobState` is `queued | running | done | failed | cancelled`. Legal moves: `queued` to `running` or `cancelled`; `running` to `done`, `queued` (automatic retry), `failed` or `cancelled`; `failed` and `cancelled` to `queued` (manual retry); `done` is final.

## Alternatives

Keep all 13: rejected, since unreachable states cannot be tested against real behaviour.

## Consequences

Each later phase adds its states and edges with the feature that sets them.
