# 0017: Run the worker through tsx, with no build step

Status: accepted
Date: 2026-12-30

## Context

The worker runs its TypeScript source through `tsx`: `pnpm worker` runs `tsx src/workers/worker/index.ts`, and `package.json` has no build script. The old steward also had no build script, and its systemd units never started for that reason ([issue #90](https://github.com/k-b3r/steward/issues/90)). How the worker runs in production must be chosen before any service unit is written.

## Decision

- **Keep `tsx` at runtime.** There is no build step for now: no `tsc` emit and no `dist/` folder. The worker runs the TypeScript source through `tsx`.
- **Ship `tsx` as a dependency.** `tsx` moves from `devDependencies` to `dependencies`, so a production-only install (`pnpm install --prod`) still has it and can start the worker.
- **A service unit starts `tsx` directly.** It must run `tsx` itself (for example `node_modules/.bin/tsx src/workers/worker/index.ts`, or `node --import tsx src/workers/worker/index.ts`), not `pnpm run worker`. Verified with `tsx` 4.23.16: when only the main process gets `SIGTERM`, `pnpm run` exits and the worker keeps running without ever receiving the signal. A stop needs the worker to get the signal ([ADR 0016](0016-stop-and-recover.md)). Keeping systemd's default `KillMode=control-group` also delivers the signal to the whole process group, but starting `tsx` directly does not depend on it.
- **No service unit yet.** Writing it is a later step.

## Alternatives

- **Build with `tsc` and run `node dist/...`.** A build adds an output folder, a build step in every deploy and a generated-artifact rule. The program is small and starts once, so the build buys little now.
- **Run with Node's own type stripping.** On Node 22 (the minimum in `engines`), it needs a flag and is experimental. `tsx` is already the dev and test runner.
- **Bundle with esbuild or another bundler.** Same extra step as a `tsc` build, with more config.

## Consequences

- Production installs carry `tsx` and its `esbuild` binary. Startup pays a transform cost for the files it loads; a worker starts once and runs for a long time, so this is acceptable.
- A stop sent only to the main `pnpm run` process does not reach the worker (verified with `tsx` 4.23.16). A terminal Ctrl-C signals the whole process group, so local use is unaffected; a service unit must start `tsx` directly or signal the whole group.
- A future build step, if startup time or memory come to matter, replaces this decision with a new ADR.
