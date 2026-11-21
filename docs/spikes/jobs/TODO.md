# jobs: touch points

## Touch points

- `src/modules/jobs/`: new module (types, transitions, retry policy, store, `index.ts`, `README.md`)
- `src/platform/db.ts`: Postgres connection
- `src/modules/jobs/store.ts`: Drizzle schema and queries for `jobs` and `job_events`
- `drizzle/`: generated migration
- `eslint.config.js`: list the pure files in `pureCorePaths`
- `package.json`: add `drizzle-orm`, `pg`, `drizzle-kit`
