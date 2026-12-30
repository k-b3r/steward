# Working on steward

## Read this book

```sh
pnpm docs:dev       # serves the book at http://localhost:5173, updating as files change
pnpm docs:build     # builds it, and fails on a broken link
```

The site is built with VitePress. Its sidebar is in `docs/.vitepress/config.mjs`, so a new chapter is added there and in `SUMMARY.md`. Decision records appear by themselves.

## Run the checks

```sh
pnpm install
pnpm check          # format, lint, dependency rules, unused code, types, unit tests
```

`pnpm check` also runs before every push (a lefthook hook).

## Run the integration tests

They need a throwaway Postgres. The database name must contain `test`. A helper refuses any other name, so a real database is never reset by mistake.

They also need `podman`. The test of the agent's folder starts real containers, and its first run downloads a small image.

```sh
initdb -D /tmp/steward-test-pg -A trust
pg_ctl -D /tmp/steward-test-pg -o "-p 55432 -c listen_addresses=127.0.0.1 -k /tmp" start
psql -h 127.0.0.1 -p 55432 -d postgres -c "create database steward_test"

TEST_DATABASE_URL=postgres://$USER@127.0.0.1:55432/steward_test pnpm test:integration
```

`/tmp` is emptied on reboot, so run the first three commands again after a restart. On Ubuntu the programs are in `/usr/lib/postgresql/<version>/bin`.

## Run the worker

```sh
DATABASE_URL=postgres://... pnpm worker
```

It needs a database that already has the migrations, on PostgreSQL 14 or newer. Only one worker runs on a database: a second one exits at once. It runs the **fake** runner, which marks every job `done` without doing work. There is no command to add a job yet; that arrives with intake. Ctrl-C cuts off the job in hand and queues it again.

## Change the database

1. Edit `src/modules/<module>/schema.ts`.
2. Run `pnpm exec drizzle-kit generate`. Read the SQL it writes. Never edit it by hand.
3. Commit the new file in `drizzle/`.

When a column is renamed, answer "renamed" when drizzle-kit asks, or the column is dropped and data is lost.

## How a change ships

- Work on a branch from `dev`. Never push to `main`.
- Open a pull request into `dev`. The title is `<area>: <what it adds>`, in lowercase and the imperative, for example `jobs: add claimNextJob`.
- Commit subjects are imperative, lowercase and short. One logical change per commit.
- Merge with a merge commit.
- A pull request stays under 800 changed lines, apart from lockfiles and generated files. The label `large-diff-approved` waives it.

### Labels

| Label                      | Meaning                                                                                                                       | Who adds it    |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | -------------- |
| `needs-human`              | The change touches the rules a pull request is judged by (standards, `AGENTS.md`, workflows, the template). A person decides. | Automatic      |
| `human-approved`           | A person read it and agrees. Use `/approve` in a comment.                                                                     | The owner only |
| `large-diff-approved`      | Allows more than 800 lines.                                                                                                   | The owner      |
| `contract-change-approved` | Allows editing a contract test.                                                                                               | The owner      |

## How a feature is built

For a feature with an unclear shape, the process is plan, spike, review, revise, contract tests, then test-first code. The `jobs` module was built this way. Its records are in `docs/spikes/jobs/`. Small changes skip the spike and go straight to test-first code.

- **Test first.** Write a failing test, make it pass, then tidy up.
- **Contract tests** (`*.contract.test.ts`) are written from the stubs alone, and never edited afterwards.
- **A bug fix** starts with a test that fails for the reason the bug gives.
- **Out-of-scope findings** become tickets. They are not fixed in passing.
