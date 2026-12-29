# 0016: One worker, and what a stop or a restart does to a running job

Status: accepted
Date: 2026-12-29

## Context

A stop (`SIGTERM`) let the job in hand finish first ([issue #89](https://github.com/k-b3r/steward/issues/89)). A real agent run lasts longer than systemd's 90 second stop timeout, so systemd would kill the worker. The job would stay `running` for good, and its container could keep running and spending tokens.

## Decision

- **One worker per database.** The worker holds a Postgres advisory lock on a connection of its own while it runs. A second worker exits at once. If the connection drops, the lock is gone, so the worker stops, writes nothing more and exits with code 1.
- **Wait for a transient database error at start.** If the lock connection fails with a connection-level network error, a timeout, a Postgres connection exception (class 08), a shutdown or restart error (57P01 to 57P03), or too many connections (53300), the worker logs the failure and retries with an exponential backoff: 1 second, doubling, capped at 60 seconds, with no limit on attempts. Any other failure (bad credentials, missing database, permission, unsupported setting, malformed URL) is fatal: the worker logs the redacted error and exits with code 1 at once. A stop during a wait or a connect attempt ends at once and the worker exits with code 0. Another worker holding the lock is not a failure to retry: the worker exits with code 1 at once. The log carries no database URL or credentials.
- **A stop cuts the run off.** On `SIGINT` or `SIGTERM` the worker aborts the runner's `AbortSignal`, kills what is left of the run and queues the job again without using an attempt. A result not yet in hand is dropped. A result being written is written.
- **The interrupted move names its state.** It has `from: 'running'`. Its other fields are those of a manual retry, so without `from` it would undo a cancel.
- **Requeue only what is surely dead.** The runner gets 20 seconds to end and the kill 20 seconds to confirm. If either fails, the job stays `running` for the next start. A stop is cut off after 60 seconds. A repeated signal does nothing.
- **Recovery at start.** With the lock held and before the first claim, each `running` job has its run killed and then gets an `infra` failure: one attempt used, then queued with the usual backoff, or `failed`. While a kill or a write fails, the worker tries again every 5 seconds and claims nothing.

## Alternatives

- **Wait for the run and raise `TimeoutStopSec`.** A restart would take as long as the longest run, and a crash would still leave the job `running`.
- **Use no attempt at recovery.** A job that crashes the worker would be retried for ever.
- **Queue the job again even when the kill fails.** Two agents could then work on one ticket.
- **A lock row with a heartbeat.** It needs a table, a rule for when it is stale and a migration. Postgres frees an advisory lock by itself when the connection ends.
- **Force an exit on a second signal.** `tsx` can pass one Ctrl-C on twice, so one key press could skip the stop.

## Consequences

- The work of a stopped run is lost, and a job that is often stopped is never failed for it.
- A worker started while the database is down waits without limit for a transient error, until it connects or is stopped.
- A run that cannot be confirmed dead blocks all claiming until a person fixes it. The log repeats why.
- A job cancelled while no worker runs is not `running`, so recovery does not kill its run ([issue #101](https://github.com/k-b3r/steward/issues/101)).
- The lock needs a direct connection. A pooler that shares sessions would break it.
- A silent network cut could free the lock before the worker notices. With the database on the same machine this does not happen.
