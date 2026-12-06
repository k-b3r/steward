# 0007: No runs table, runs are derived from job events

Status: accepted
Date: 2026-11-21

## Context

A run is one execution of a job. Its facts (start, end, outcome, failure) are already in `job_events`.

## Decision

A run starts at an event with `to = 'running'` and ends at the job's next event. The outcome and failure are on that event. The run number is the count of start events. One open run at a time follows from the state machine. Per-run runner data (session id, transcript path, slot) goes in a 1:1 side table keyed by the start event, added with the runner. `job_events` is append-only. `attempt` stays on `jobs`, since `decideRetry` needs it as plain data.

## Alternatives

A `runs` table: rejected for now. It needs `moveJob` to write a second row and repeats what the events hold.

## Consequences

Reading runs needs a query that pairs start events with the next one. Revisit if that query gets slow or runner data grows.
