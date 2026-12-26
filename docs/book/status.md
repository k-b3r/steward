# Status and roadmap

Last updated: 2026-12-26.

## Built

| Part                                                              | State                   |
| ----------------------------------------------------------------- | ----------------------- |
| Repository set up with shared lint, dependency and CI rules       | Done                    |
| `jobs` module: create, read, move and claim jobs, retry decisions | Done, merged into `dev` |
| Database tables and three migrations                              | Done                    |
| 113 unit tests and 22 integration tests                           | Passing                 |
| 10 decision records                                               | Written                 |
| Fake runner, delay, and the moves for a finished run              | Done                    |

## Not built yet

| Part                | What it will do                                                                         |
| ------------------- | --------------------------------------------------------------------------------------- |
| **Worker loop**     | Claim a job, run the fake runner, record the result. Its parts exist; the loop is next. |
| Intake              | Read tickets from Linear and call `createJob`.                                          |
| Failure classifier  | Turn an error into `infra`, `agent` or `setup`.                                         |
| Real agent runner   | A fresh clone, a sandboxed container, no credentials.                                   |
| Reconciler          | After a crash, fail jobs stuck in `running` and clean up.                               |
| Pull request states | Open pull request, in review, merged.                                                   |
| API and dashboard   | Read and act on jobs.                                                                   |

## Known gaps

- A worker that crashes after claiming a job leaves it in `running`. The reconciler closes this gap.
- No test proves the rollback when a failure happens after the update inside `moveJob`.
- A work item that already exists is reused as stored. Refreshing work items from the tracker is a separate feature.
- The knip configuration still ignores the unused public exports of `jobs`, `runner` and `delay`. The worker will use them, and the ignore goes then.

## Next

1. **Worker loop with a fake runner.** It proves the whole cycle works with the pieces that exist, and it is the first code under `src/workers/`.
2. Intake from Linear.
3. The reconciler.
4. The real runner.

## Open decisions

- Whether the failure classifier uses plain rules only, or also a model for unclear cases (Jev was noted as an option).
- Where each run's working copy lives. The leading idea is a fresh local clone per run, with the pushed branch as the truth for the code, and the database as the truth for the job.
- How two accounts (work and personal) are kept apart. The leading idea is one instance per account, with separate config, database and credentials.
