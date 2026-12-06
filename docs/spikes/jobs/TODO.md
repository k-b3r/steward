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
- `tests/integration/jobs.test.ts`: real Postgres via `testDatabaseUrl()`; cases: duplicate create (one work item, one job), retry then exhaust, manual retry resets `attempt`, illegal move, two concurrent moves, event count and `to` match the job state
- `package.json`: `drizzle-orm`, `pg`, `drizzle-kit`, `@types/pg` (already added)
- `pnpm-lock.yaml`: generated
- `eslint.config.js`, `package.json` `agentConfig.mutationPaths`, `stryker.config.json`: pure-file list includes `row-mapper.ts`
- `knip.json`: remove the temporary ignore for `src/modules/jobs/**` once a test or entry point imports the module
