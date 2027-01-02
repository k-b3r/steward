# Glossary

**ADR.** Architecture decision record. A short file that records one hard-to-reverse decision. It is never rewritten. A changed decision gets a new ADR that supersedes the old one.

**Agent.** The coding tool (a language model with tools) that does the ticket's coding work inside a container.

**Attempt.** One failed try, counted on the job. It resets on a manual retry.

**Cancel.** A person stopping a job that is queued or running. It stays cancelled until someone retries it.

**Claim.** Two meanings. Taking the next due job and moving it to `running`, safely, so no other worker takes it (`claimNextJob`). And marking a ticket as taken on GitHub, the work of the [claim module](claim-module.md) (off by default).

**Marker.** The last line of the claim commit, `steward-job: <job id>`. It is how steward knows a branch is its own.

**Contract test.** A test written from a function's stub and doc comment alone, before the code exists. It is never edited afterwards.

**Draft pull request.** A pull request marked not ready. Steward opens these. A person marks them ready.

**Dry run.** Intake reads and decides, and only logs what it would do. No row is written. It is always on for now: setting `INTAKE_DRY_RUN=false` is refused until a real runner exists.

**Event.** One row in the append-only log of state changes.

**Failure kind.** `infra`, `agent` or `setup`. It decides whether a retry is allowed.

**Git dir.** The folder where git keeps a repository's history and settings, normally named `.git`.

**Instance.** One full copy of steward for one account, with its own configuration and database.

**Integration test.** A test against a real Postgres or a real container. Unit tests use plain data and neither.

**Job.** Our effort on one work item. It has a state and an attempt count.

**Module.** One feature folder under `src/modules/`, with a public entry point.

**Manual retry.** A person queueing a failed or cancelled job again, with its attempt count back at 0.

**Move.** A requested state change for a job, with its new `attempt`, `nextRunAt`, failure and the run it was made for.

**Network guard.** A small container that holds the network of one run, with firewall rules that close this machine, the router, the local network and Tailscale, and leave the public internet open. The run's other containers join it and cannot change the rules.

**Open job.** A job in `queued` or `running`. Jobs in `done`, `failed` or `cancelled` are not open. Intake limits how many open jobs exist.

**Poll.** One round of intake: read Linear, check GitHub, decide, and create jobs or log what it would create.

**Pure function.** A function that takes data and returns data, with no clock, network or database.

**Runner.** The module that does the work of one job and reports success or a failure kind. Today it holds a fake, the containers of a run, the agent container's arguments, the install and check containers, the `.git` check, the host git step of the real one, the rules that read Pi's events into an outcome and the DeepSeek sub-agent files.

**Recovery.** What a worker does at start with jobs still `running`: it kills what is left of each run, then queues or fails the job.

**Run.** One execution of a job. It is derived from events, with no table of its own.

**Run id.** The id a job gets each time it starts to run. A write or a kill made for one run cannot touch another.

**Shell.** The thin code that reads and writes, and calls the pure decisions.

**Spike.** A throwaway build, made to find out what a plan got wrong. It is deleted afterwards.

**Tracker.** The tool where tickets live. Today Linear.

**Work item.** A ticket as the tracker reports it, stored in our database.

**Worker.** The process that claims jobs, runs them and records the result.

**Worker lock.** A lock in Postgres that a worker holds while it runs, so that only one worker uses a database.
