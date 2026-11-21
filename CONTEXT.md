# Context

steward: a self-hosted orchestrator that turns tracker tickets into draft pull requests. Personal tool, one Linux box. This repo is the rebuild of the earlier `main` branch, done slowly, one module per PR.

## Architecture

**Decision (2026-11-21): modular monolith with tiers.** Fit check from the global coding standards:

1. Fewer than 3 features with their own data? **No.** Jobs, runs, slots and events each own tables, and more come later (PR records, approvals).
2. Mostly a library or SDK? **No.** It is an application. It runs external coding agents as CLIs; it is not an in-process model SDK (Vercel AI SDK compared, 2026-11-21: different layer, not needed now).
3. Mostly a framework app? **Not the orchestrator.** A dashboard comes later as its own workspace member, following its framework's conventions.
4. A part that must scale, deploy, fail or run independently? **Later:** the agent container. Not yet.
5. Several teams with separate release cycles? **No.** Personal project.
6. Event-driven or realtime core? **No.** The lifecycle is a state machine stored in Postgres; no event bus.

Module list (lowest tier first) is added to `.dependency-cruiser.cjs` `moduleTiers` when the second module lands.
