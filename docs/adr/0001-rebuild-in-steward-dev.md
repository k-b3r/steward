# 0001: Rebuild steward in steward-dev, one module at a time

Status: accepted
Date: 2026-11-21

## Context

The first steward (branch `main`, about 18.6k lines) was generated faster than the owner could follow. Its `src/` is a flat folder of 50+ files, and its fit check said "flat" while jobs, runs, slots and events each own tables.

## Decision

Rebuild on branch `dev` in `steward-dev`, with no shared history. Build one module per PR, lowest tier first, and stop for review after each step. The old `steward` checkout is a read-only reference. The branches go to `k-b3r/steward`; `main` stays until `dev` replaces it.

## Alternatives

- Refactor the old code in place: rejected, since the owner does not know it well enough to judge it.
- A new repository: rejected, to keep one place and one history.

## Consequences

Slower, but each piece is understood. Nothing from the old code is copied unread.
