# 0003: Split WorkItem and Job into two tables

Status: accepted
Date: 2026-11-21

## Context

A `Job` first held the ticket's fields (title, body, url, ids) beside its own (state, attempt). The tracker changes the first group; the worker changes the second.

## Decision

`WorkItem` is the ticket, stored in `work_items`, unique on `source` + `external_id`. `Job` is our effort on it, stored in `jobs` with a unique `work_item_id`. `Job.workItem` is built by a join. `moveJob` locks only the `jobs` row.

## Alternatives

One table: rejected. It has two reasons to change, and a ticket refresh would wait on a job move (same row lock).

## Consequences

One join on read. A ticket refresh touches one small table. Several jobs per ticket would only need the unique constraint relaxed.
