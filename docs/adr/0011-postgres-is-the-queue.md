# 0011: Postgres is the queue

Status: accepted
Date: 2026-12-26

## Context

The old design delivered job ids through BullMQ on Redis, with Postgres as the source of truth.

## Decision

A worker asks Postgres for the next due job (`claimNextJob`, `FOR UPDATE SKIP LOCKED`) and waits 5 seconds when there is none. No Redis and no queue library.

## Alternatives

BullMQ on Redis: rejected. It adds a service and a second copy of the queue to keep in step, for one machine with few jobs.

## Consequences

A new job can wait up to 5 seconds. Revisit if polling load or latency matters.
