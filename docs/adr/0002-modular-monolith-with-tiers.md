# 0002: Modular monolith with tiers

Status: accepted
Date: 2026-11-21

## Context

Fit check from the coding standards: jobs, work items and events own tables, and more come later (so not "flat"). Steward is an application that runs external coding agents as CLIs, not an SDK (compared with the Vercel AI SDK: it calls models in-process, a different layer). The dashboard is a later framework app. The agent container may need its own deploy later. One person, no event-driven core.

## Decision

One codebase and one deploy, split into feature modules under `src/modules/`, each with an `index.ts` public API. `moduleTiers` is added to `.dependency-cruiser.cjs` when the second module lands.

## Alternatives

- Flat, one module (the old design): rejected, the data now fits 3 or more features.
- Event or actor model: rejected, the lifecycle is a state machine stored in Postgres.

## Consequences

Module boundaries are checked in CI. A shared piece moves down into a lower tier or `src/platform/`.
