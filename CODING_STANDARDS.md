# Coding Standards

Project layer on top of the global [k-b3r/agent-config standards](https://github.com/k-b3r/agent-config/blob/main/CODING_STANDARDS.md): same sections and tags, only what's specific to this repo. Generic rules live there, not here. This file wins on conflict. When in doubt, match surrounding code.

## Workflow

- `tool` Canonical check: `pnpm check` (format, lint, depcruise, knip, typecheck, unit tests), run by the lefthook pre-push hook.
- `tool` CI: `k-b3r/agent-config` `ci-typescript.yml` (static checks incl. `repo-checks` and gitleaks, unit, integration, e2e) + `pr-review.yml` (agent review and gate). `pnpm exec repo-checks audit` fails if any of it is unwired.

## Architecture

```text
src/modules/    features, each with index.ts as its public API; flat until a layer folder earns its place
src/platform/   shared infra (db, logger, settings, delay)
src/workers/    entry points: wire deps + loop
```

- `tool` Module boundaries: `.dependency-cruiser.cjs` (shared `baseRules`) + ESLint.

## Testing

- `tool` Integration tests read only `TEST_DATABASE_URL` (`repo-checks test-db-env`); one that resets the database takes it from `testDatabaseUrl()` (`@k-b3r/agent-config/test-db`), which refuses a database name without `test`.

## Pure core

- `tool` `pureCorePaths` in `eslint.config.js` lists the pure files (no clock, randomness, `fetch`, `process`): `src/modules/jobs/transitions.ts`, `src/modules/jobs/retry-policy.ts`, `src/modules/jobs/row-mapper.ts`, `src/modules/jobs/move-rules.ts`, `src/modules/jobs/outcome-moves.ts`, `src/modules/claim/match-key.ts`, `src/modules/claim/claim-text.ts`, `src/modules/claim/holder.ts`, `src/modules/runner/container-args.ts`, `src/modules/runner/commit-message.ts`, `src/modules/runner/push-rules.ts`, `src/modules/intake/map-issue.ts`, `src/modules/intake/match-team.ts`, `src/modules/intake/settings.ts`, `src/modules/intake/decide.ts`, `scripts/code-shape.mjs`. A new pure file is added to that list (and `agentConfig.mutationPaths`) in the same commit. Modules move to a `domain/` folder, with a glob, when they pass about 6 files.

## Testing exemptions

- `tool` `agentConfig.untestedExempt` lists the files that need no sibling `foo.test.ts`: `src/modules/*/schema.ts` (table declarations, no logic), `src/platform/db.ts` (wiring) and `src/modules/*/store.ts`. A store holds I/O, so it is tested against a real Postgres in `tests/integration/`, not with a fake database. A file with a decision in it (a rule, a mapping, a policy) is never exempt: split the decision into a pure file with its own test.
