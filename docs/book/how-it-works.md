# How it works

This chapter follows one ticket, for example `TST-12`, from start to end. Parts marked **not built yet** are planned. Everything else exists today.

## The journey of a ticket

1. **Intake** _(built, off by default)_. Steward asks Linear for the tickets assigned to you in the state "In Progress". It turns each ticket into a **work item**, and checks GitHub for a branch or pull request that names the ticket key. If no one is on the ticket and there is room under the limits, it makes a **job**. The worker does this at start and then every few minutes, when you turn intake on. It runs in dry run, which only logs, until a real runner exists. See [The intake module](intake-module.md).
2. **Create a job** _(built)_. `createJob` stores the work item and a new **job** in the state `queued`. It also writes the first **event**. If the ticket already has a job, nothing new is made.
3. **Take** _(built)_. The worker calls `claimNextJob`. It picks the oldest job that is due and moves it to `running`. Two workers never get the same job.
4. **Claim** _(built, off)_. Before the agent runs, the worker marks the ticket as taken on GitHub: a branch, an empty commit and a draft pull request. If you hold the ticket already, it cancels the job. If the job later fails, it says so once on that pull request. It cannot be turned on while the runner is fake. See [The claim module](claim-module.md#in-the-worker).
5. **Run** _(only a fake runner exists)_. The worker prepares a clean copy of the repository and starts the coding agent in a container. The container can use the owner's model logins, which the agent can read, and has open internet but not this machine's own networks ([ADR 0019](../adr/0019-logins-in-the-agent-container.md)). The rules for reading Pi's end are built: a normal end keeps the work and notes any failed sub-agent, a rate limit or unknown error retries with backoff, and a real login or usage limit pauses the worker and queues the job again without using an attempt. The DeepSeek sub-agents, the fetch of the two logins from steward's own Pi login and a stand-in model server that runs real Pi in tests are also built; the worker does not use them yet.
6. **Result** _(built)_. The worker moves the job to its next state with `moveJob`:
   - Success: `done`.
   - A failure that may pass on a second try (the machine ran out of memory): back to `queued`, to wait, with a later start time.
   - A failure that will not pass (bad configuration), or no tries left: `failed`.
7. **Validate, push, pull request** _(not built yet)_. Steward checks the agent's work, pushes it, and opens a draft pull request. The pull request is where a person takes over. If the checks still fail after one fix round, steward pushes the work anyway, marks the pull request as failing, and the job fails ([runner plan](../plans/runner.md)).

## The folder the agent edited

The agent can write anything into its copy of the repository, and some files tell git to run a program. So the host does not trust the folder. These rules are decided ([ADR 0015](../adr/0015-untrusted-agent-folder.md)), and a test with a real container proves the git ones. Host git that follows them is built (`host-git.ts`) and tested against local bare repos: a fresh copy, a commit that keeps the claim's marker, diff rules (no change, `.github/`, `node_modules/` or a login are refused), a clean export for the checks, and a push that never forces. The containers and their network guard are built (`containers.ts`) and tested with real rootless podman: this machine, the router, the local network and Tailscale are closed, public HTTPS is open. So are the install and check containers: the commands come from steward's instance file, the install has the network and no login, and each check runs on a clean export of the commit with no network and no login. The runner that puts these together is **not built yet**.

- Each run gets its own copy.
- Git keeps its history and settings in a folder called the **git dir**. It sits outside the agent's folder. The agent can read it but not change it.
- On every command, the host tells git where the git dir is. It ignores the user's own git settings.
- Before the host runs git, it looks for anything named `.git` in the folder. If there is one, the run fails.
- The project's tests and scripts run only in a container.
- Before the host says there is nothing to push, it compares with the branch on GitHub.

## The worker loop

```mermaid
flowchart LR
    lock[Take the worker lock] --> recover[Recover jobs left running] --> stopped[Stop runs a cancel left] --> take[Take the next due job]
    take -->|got one| run[Run it] --> record[Record the result] --> stopped
    take -->|nothing due| pause[Pause 5 seconds] --> stopped
```

When intake is on, a second loop in the same worker polls Linear every 300 seconds, whatever the job loop is doing. A stop ends both loops.

Only one worker runs on a database: it holds a lock there for as long as it runs ([ADR 0016](../adr/0016-stop-and-recover.md)). If the runner crashes, the worker records an `infra` failure, so the job is not left `running`. If the database gives a transient error at start (a failed connection, a restart or too many connections), the worker logs each failure and retries with a longer wait each time, up to a minute, until it connects or is stopped; a stop ends a wait or a connect attempt at once. Any other startup error is fatal and exits with code 1. While it runs, a failed query is logged by its error code only (its message can hold ticket text), and a result that cannot be written is retried with growing waits; after five tries the job stays `running` for the next start to recover. Losing the lock connection stops the worker.

**End of a run.** Before the worker moves the job, it kills what is left of the run. If that cannot be confirmed, the job stays `running` for the next start. A run that hit a login problem, a real usage limit or a missing image is not the job's fault: the job is queued again without using an attempt, and the worker takes no job for an hour. A sub-agent that failed while the main agent finished keeps the work, adds a note on the pull request, and a usage limit there also holds the next jobs for an hour. Only the real runner, which is **not wired yet**, reports these.

**Start.** The worker first removes every container an earlier worker left running. A job still `running` at this point was left there by a worker that ended. The worker kills what is left of its run, then records an `infra` failure, so the job is queued again (using one attempt) or `failed`. It takes no job until this has worked.

**Cancel.** While a run goes on, the worker checks every 2 seconds that the job is still `running`. A job that was cancelled has its run stopped: the worker aborts the runner, kills what is left and records that the run is gone. Nothing of its result is written. A runner that does not end within 5 seconds has what is left of it killed, and the job is released once that kill is confirmed, so a stuck runner cannot hang the worker. A run left by a cancel made while no worker ran is stopped at the next start, and a kill that fails is tried again before any job is taken. The job is not claimed again until then ([ADR 0021](../adr/0021-run-ids-cancel-and-retry.md)).

**Stop.** Ctrl-C or `SIGTERM` cuts off the run in hand. The worker kills what is left of it and queues the job again without using an attempt. If the run cannot be confirmed dead, the job stays `running` and the next start recovers it. A worker that loses its lock stops too with exit code 1, but writes and kills nothing: another worker may own the job by then, and the next start recovers it.

## Who decides what

| Decision                                          | Made by                                          |
| ------------------------------------------------- | ------------------------------------------------ |
| Is this move between states allowed?              | `canTransition` and `checkMove`, plain functions |
| Should a failed attempt be tried again, and when? | `decideRetry`, a plain function                  |
| Which job runs next?                              | `claimNextJob`, a database query                 |
| Can two workers take one job?                     | No: the database lock stops it                   |

Each answer comes from code you can read and test. See [The jobs module](jobs-module.md).

## What a person still does

A person can list the jobs, cancel one that is queued or running, and retry one that failed or was cancelled, from the command line ([how](working-on-steward.md#cancel-retry-and-list-jobs)).

Steward opens a **draft** pull request. A person reads it and marks it ready. Steward never merges a pull request.

While reviewing, the person can ask an agent questions about the change _(not built yet, [issue #79](https://github.com/k-b3r/steward/issues/79))_. It answers, then recommends fixes or next steps when it can. It changes nothing itself; the person decides.
