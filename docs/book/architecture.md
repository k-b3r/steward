# Architecture

## Modular monolith

Steward is one program with one deploy. The code is split into **modules**, one per feature. A module owns its logic, its tables and its public entry point. Other modules reach it only through `index.ts` ([ADR 0002](../adr/0002-modular-monolith-with-tiers.md)).

Why this shape:

- Jobs, work items and events own tables, and more will come. One flat folder hides that.
- It is an application that runs outside coding agents, not a library.
- One person works on it, so separate services would add cost and no benefit.
- Only one part may later run on its own: the agent container.

## Folder layout

```text
src/
  modules/        one folder per feature, each with index.ts
    jobs/         jobs, their states and tables (lowest tier)
    claim/        who holds a ticket on GitHub, and the claim: a branch, a commit and a draft PR (off by default)
    runner/       does the work of one job (containers with their network guard, container arguments, network guard rules, a podman client, install and check containers, the .git check, host git, the login fetch and the Pi run outcome; the runner is still a fake)
    intake/       decides which Linear tickets become jobs (rules, clients, one poll, top tier)
  platform/       shared plumbing with no business rules (db.ts, delay.ts, flush.ts, gh-token.ts)
  workers/        entry points that wire things together (worker/, which also runs intake; job/, the commands)
drizzle/          generated database migrations
tests/integration tests with a real database, a real container, or real Pi against a stand-in model server
docs/
  book/           this book
  adr/            decision records
  spikes/         records of how a feature was planned
```

A module may import only modules in lower tiers: `runner` may use `jobs`, never the reverse. `claim` sits beside `runner`, and `intake` sits above all three.

The generated [Code shape](code-shape.md) page draws these folders and the files inside them as diagrams.

A module starts flat: `index.ts` and the files beside it. A layer folder such as `domain/` is added only when it earns its place, for example at about six pure files ([ADR 0008](../adr/0008-flat-module-layout.md)).

## Pure code and the shell

- **Decisions are pure functions.** They take data and return data.
- **The shell is thin.** It reads, calls a decision, and writes.
- **Functions come before classes.** A class is for something with a real life cycle, such as a connection pool.
- **Dependencies are passed in.** The database handle, the clock and the delay are parameters, so tests can replace them.

The lint configuration lists the pure files and rejects a clock, randomness or a network call in them.

## Where checks live

A rule goes where it can be enforced:

1. Decidable from data you hold: a pure function.
2. Depends on other rows or on two callers at once: the database.
3. Needs a fact from outside: the shell fetches it, then a pure function decides.

Ask: "if two callers ran this at the same instant, could both pass?" If yes, the database must enforce it.

## Naming ids by owner

Each id says who owns it: `id` is ours, `trackerId` is the tracker's, and `ticketKey` is for people ([ADR 0009](../adr/0009-name-ids-by-owner.md)).

## Stack

TypeScript (strict, ESM), Node 22, pnpm, Drizzle with Postgres, and Vitest. ESLint, dependency-cruiser and knip check the structure.

Not chosen yet: the API framework (the earlier version used Hono). There is no Redis and no job-queue library: the queue is a Postgres query ([ADR 0011](../adr/0011-postgres-is-the-queue.md)).
