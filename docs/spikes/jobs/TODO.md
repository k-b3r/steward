# jobs: touch points

## Touch points

- `src/modules/jobs/`: new module; stubs exist, fill in the bodies
- `src/modules/jobs/schema.ts`: Drizzle tables `work_items`, `jobs` and `job_events` (PLAN.md section 1)
- `src/modules/jobs/README.md`: features, tables owned, public API, layers
- `src/modules/jobs/store.ts`: implements `createJob`, `getJob`, `moveJob`
- `src/modules/jobs/row-mapper.ts`: implements `toJob`
- `src/modules/jobs/move-rules.ts`: pure `checkMove`, added during the build (the rules were too many to test through Postgres); its test file `move-rules.test.ts`
- `src/platform/db.ts`: add the function that opens a `pg` pool and returns a `Db`
- `drizzle.config.ts`: drizzle-kit config for `schema.ts`, output `drizzle/`
- `drizzle/`: generated migration
- `tests/integration/jobs.int.test.ts`, `tests/integration/test-db.ts`: real Postgres via `testDatabaseUrl()`; cases: duplicate create (one work item, one job), retry stored with its failure, manual retry resets `attempt`, rejected move writes nothing, unknown id, two concurrent moves (retry-then-exhaust is covered by the unit tests of `decideRetry` and `checkMove`)
- `package.json`: `drizzle-orm`, `pg`, `drizzle-kit`, `@types/pg` (already added)
- `pnpm-lock.yaml`: generated
- `eslint.config.js`, `package.json` `agentConfig.mutationPaths`, `stryker.config.json`: pure-file list includes `row-mapper.ts` and `move-rules.ts`
- `knip.json`: keep a small ignore for the `jobs` public API (`index.ts`) until the worker imports it, then remove it
