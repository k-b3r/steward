# Plan: the real agent runner

Status: 2027-01-02. Steps 1 to 7 are built: `jobs.run_id` and the writes that carry it, `src/modules/runner/container-args.ts` (podman arguments of the guard and agent containers, still flat beside the module), the image in `deploy/pi-image/`, `findDotGit` in the runner module, `containers.ts` with the rules in `deploy/guard.nft`, `host-git.ts`, `login.ts`, `checks.ts` and the diff rules (`push-rules.ts`), `agent-result.ts` (pure), the DeepSeek sub-agent files in `deploy/pi-agent/`, and a stand-in model server that runs real Pi in tests. The rest is not built. **Decided**: your choices (2026-12-31 to 2027-01-02). "Checked": tried here.

It replaces the fake runner: fresh clone of the claim branch, install, the Pi coding agent in a container, commit,
checks again in clean containers, push. The pull request (PR) stays a draft. A person reviews it.

**Decided:**

- One program. One agent first, later up to 3 (needs [#74](https://github.com/k-b3r/steward/issues/74)).
- The agent is Pi, as you work now: Claude Sonnet 5.6 (`anthropic/claude-sonnet-5-6`) with DeepSeek v4.1 flash
  sub-agents (`opencode-go/deepseek-v4.1-flash`).
- Your Claude subscription and OpenCode Go key are usable inside the agent container. No model helper
  ([ADR 0019](../adr/0019-logins-in-the-agent-container.md)).
- A fresh copy with the git dir read-only ([ADR 0015](../adr/0015-untrusted-agent-folder.md)). Steward pushes, a
  person reviews, a draft PR claims the ticket first ([claim plan](claim.md)).
- Never on a work repository (proposed to you, not objected to).
- The container gets a short-lived Claude token with every scope of your login. You accept that exposure, and the
  terms and billing risk without a check (Anthropic, OpenCode Go). Extra usage is off on your side (2027-01-01).

## What follows from these choices

- **The agent can read both logins and has open internet.** A hostile ticket, package or web page can make it send
  them anywhere. Nothing here stops that.
- The Claude login asks for more than model calls: `org:create_api_key`, `user:profile`, `user:mcp_servers`,
  `user:file_upload` and others (read in Pi's code). What its token can read is under test b.
- Pi warns that a Claude subscription used this way "draws from extra usage and is billed per token, not your
  Claude plan limits". Extra usage is off on your side; whether such calls are then refused or billed is untested.
- Terms: in the earlier plan's reading (2026-12-31), scripted use of a subscription needs explicit permission.
  Claude Code's docs give that for Claude Code, not for Pi ([consumer terms](https://www.anthropic.com/legal/consumer-terms),
  [third-party tools](https://support.claude.com/en/articles/13189465)). The account could be restricted.
- Code from a package the agent adds runs next to the logins. Your code goes to Anthropic and OpenCode Go (DeepSeek).
- Steward refuses to push a diff that holds a login value. That stops accidents, not someone who encodes it first.
- CI runs the pushed code once a person marks the PR ready (this repo's CI skips drafts).

## Flow

```mermaid
flowchart TD
  T[take job, new run id] --> C[claim: draft PR] --> F[fresh clone, git dir moved outside]
  F --> N[network guard up, Claude token fetched] --> I[install, no logins]
  I --> A[agent: Pi] --> M[steward commits] --> D{diff allowed?}
  D -->|no| X[job failed]
  D -->|yes| K[clean export, install, checks with no network]
  K -->|first failure| A
  K -->|second failure| Q[steward pushes, marked as failing] --> X
  K -->|all pass| P[steward pushes, job done]
```

- After **every** container that can write the copy, steward looks for `.git` in it before its next git command.
  If one is there, the run fails.
- Refused diffs: no change, anything under `.github/` or `node_modules/`, or a login value.
- The agent gets the ticket key, title, body (first 4000 characters) and fixed rules. Ticket text is untrusted.
- Commit subjects start lowercase ([#109](https://github.com/k-b3r/steward/issues/109)) and end with the claim's
  `steward-job:` line.

## Containment

| Container     | Sees                         | Network           | Logins                 |
| ------------- | ---------------------------- | ----------------- | ---------------------- |
| network guard | nothing                      | holds the rules   | none                   |
| install       | the copy, or the export      | open, host closed | none                   |
| agent         | the copy, git dir read-only  | open, host closed | Claude and OpenCode Go |
| check         | a clean export of the commit | none              | none                   |

All are rootless with no extra rights (`--cap-drop=all`, no new privileges), `HOME` outside the copy, only listed
environment variables, and an image never downloaded during a run. A fresh clone has only committed files, so no
`.env`. Steward's `DATABASE_URL` is never passed.

**Network** (**Decided:** open internet, but not the router, LAN, Tailscale or services on this machine). A guard
container holds an IPv4-only network. Steward loads firewall rules into it from the host before anything else runs;
if that fails, nothing starts. Install and agent containers join it and have no right to change the rules (test d).

**Pi.** Our own image: `node:22-bookworm-slim` pinned by digest, `git`, `ripgrep`, pnpm 10.33.3, Pi 1.12.0,
`PI_OFFLINE=1`. Each run gets a new Pi config folder built from `deploy/`: settings (`defaultProjectTrust: never`,
so the repo's `.pi/` folder loads nothing), sub-agent definitions and the extension. Your `~/.pi/agent` is never
mounted, and nothing reaches a later run. Command:
`pi --mode json -p --no-approve --model anthropic/claude-sonnet-5-6 -e <extension>`.

**Logins** (test b). Steward has its own Claude login in a folder only the host reads, meant to be revocable alone.
At the start of a run the host gets a token that outlasts it (`pi --agent-dir "$STEWARD_PI_DIR" auth
print-bearer-token --provider anthropic --min-expiry 70m`). The agent container gets that token and the OpenCode Go
key, as `ANTHROPIC_OAUTH_TOKEN` and `OPENCODE_API_KEY`. The long-lived refresh token never enters a container.
The OpenCode Go key is stored in the same folder (`auth print-api-key --provider opencode-go`). The steps to make
this login and test it are in [Working on steward](../book/working-on-steward.md#give-steward-its-own-login).

**Dependencies** (**Decided**). Steward installs first, in a container with no logins
(`pnpm install --frozen-lockfile`, build scripts only where the repo allows, no shared cache at first; 12 seconds
here on 2026-12-31). The agent may add more itself.

## Checks (**Decided**)

- Commands come from the instance file, never from the repo.
- An install container (network, no logins) installs a clean export of the commit. Each check then runs in a new
  container with no network and no logins, so the agent's `node_modules` and uncommitted files do not count.
- A failure gives the agent **one** round to fix: a new agent container continues the session (`--continue`,
  checked) with the check output. Then commit and check again.
- Still failing: steward puts `steward-checks: failed` above the `steward-job:` line, pushes anyway and fails the job.
  The PR stays a draft, marked as failing by a note: the claim's failure comment ([claim plan](claim.md)).
- On 2026-12-31 `pnpm check` passed with no network (334 tests then, 26 seconds). Postgres and podman tests stay in CI.

## Limits (**Decided**)

- 60 minutes for a whole run. Each container gets the time left as `podman --timeout`, which works without steward.
- 4 GB memory and 2 CPUs per container (checked), 1024 processes: this box fits 3 jobs. Disk use is not limited.
- No turn or cost limit, and no spend cap in steward.

## Crash, stop, cancel, restart

Each time a job is taken it gets a new **run id** (**Decided:** an added column, `jobs.run_id`). Containers carry
it as a label, with the instance and the job. Every job write and every kill names the run, so an old run cannot
touch a new one. Checked 2027-01-01 (podman 5.7.0 rootless): killing the `podman run` client leaves the container
running, `--timeout` still kills it, and `podman rm -f -t 0 --filter label=...` removes only that label's containers.

| Case                                                  | What happens                                                                                                                    |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Stop (Ctrl-C, `SIGTERM`)                              | Remove the run's containers at once, confirm, queue again without using an attempt                                              |
| Worker crashes                                        | Its containers run on until their time limit; the next start removes all of this instance's                                     |
| Cancel while running                                  | Worker sees the job is not `running` and stops the run (no cancel command yet)                                                  |
| Cancel while the worker is down                       | The removal at start stops it ([#101](https://github.com/k-b3r/steward/issues/101))                                             |
| Cancel and retry while the old run still ends         | The old run's result is refused (#74)                                                                                           |
| Crash after the push, before the job moves            | Branch holds this job's work: `done`, or `failed` if the commit says checks failed. No agent (the claim plan says "runs again") |
| Owner pushes, closes or readies the PR during the run | Steward pushes only to an open draft PR, never forced; the next try sees the owner and cancels                                  |
| Result cannot be written                              | Try the write again ([#100](https://github.com/k-b3r/steward/issues/100))                                                       |

## Failure and resume (**Decided**)

Pi exits 0 even when the model call fails (test c), so steward reads the events: the last assistant `stopReason`
and `errorMessage`, then `agent_settled`, and every sub-agent result. The kind of error is only text, so steward
matches a short list of known texts and treats the rest as `infra`. `agent-result.ts` (pure, built) does this and
answers `done` (with sub-agent notes), `failed` (a `FailureRecord` that `decideRetry` handles) or `pause` (a fixed
reason: `login`, `usage-limit` or `missing-image`). Only fixed reason words are stored, never error or agent text.

| What happened                                             | Treated as          | Next                                                                                                      |
| --------------------------------------------------------- | ------------------- | --------------------------------------------------------------------------------------------------------- |
| Login expired, refused key, missing image                 | not the job's fault | Queue again, no attempt used; no job taken for an hour, logged                                            |
| Real session or usage limit (main agent)                  | not the job's fault | Same pause: queue again, no attempt used; no job taken for an hour, logged                                |
| Rate limit or busy error (main or sub-agent)              | `infra`             | Retry from a fresh clone, with exponential backoff (`decideRetry`)                                        |
| 5xx, network, container died, GitHub down before the push | `infra`             | Retry from a fresh clone, with backoff (built)                                                            |
| Time limit, refused diff, checks still failing, `.git`    | `agent`             | `failed`, no auto retry, draft PR stays. Work is pushed only for failing checks                           |
| The push fails                                            | `infra`             | Keep the copy, retry only the push, then `done` or `failed` as the checks ended (a manual retry drops it) |

A sub-agent that failed while Sonnet finished: keep the work and say a sub-agent failed, in a fixed PR comment and
the commit message. That does not queue the job again. A sub-agent usage or session limit still pauses the worker
(the work is kept, the job finishes, the worker takes no job for the pause); a sub-agent rate limit or busy error
retries the whole run with exponential backoff.

**Assumed (2027-01-02):** Claude's real usage-limit wording is unverified. `agent-result.ts` matches a short list
of likely phrases (`usage limit`, `session limit`, `hit your limit`, `extra usage`, `credit balance`,
`insufficient_quota`, and the OpenCode Go `GoUsageLimitError`). An unknown error text is treated as `infra` (retry
with backoff, then fail when attempts run out), never as an instant job failure and never as a pause. A real Claude
limit worded outside that list therefore retries with backoff instead of pausing. Checked locally 2027-01-02
(podman 5.7.0): `--timeout` exits 255, read as the agent time limit; a missing image exits 125 with `image not
known`, read as a pause; `podman run --pull=never` with no image names it in stderr.

## Storage and code

- **Database:** as today, plus `jobs.run_id`. Short failure reasons, no login.
- **Disk, one folder a run:** copy, git dir and session (deleted at the end unless a commit waits), agent output
  (private, size capped, login values blanked, kept 14 days).
- **GitHub:** the claim, the pushed commit and the sub-agent note. No ticket text, no agent output.

Code goes in `src/modules/runner/`: pure `agent-result.ts` (Pi events, sub-agent results included),
`container-args.ts` and `push-rules.ts` (flat until a layer folder earns its place); `find-dot-git.ts` (moved from
the tests, #104 fixed), `host-git.ts`, `containers.ts` (guard, run, kill by label), `login.ts` (a token for one run)
and `run-job.ts`. Image, guard rules and agent files go in `deploy/`: `deploy/pi-image/` and `deploy/pi-agent/`
(run settings and the DeepSeek `scout` and `worker` agents). `jobs` gets `run_id` and refuses writes from an old run.
The worker calls `claim`,
then gives `runner` the branch and marker line, so `runner` never imports `claim`. Settings: `RUNNER` (`fake` by
default, or `agent`), `STEWARD_INSTANCE`, `RUNS_DIR`, `STEWARD_PI_DIR` (steward's login), later `WORKER_SLOTS`.
Install and check commands and model names come from an instance file, never from the repo.

## Steps (one small PR each, all but 9 testable without tokens)

1. Run id: `jobs.run_id`, writes and kills carry it (#74). A migration.
2. `container-args.ts`, the image, `find-dot-git.ts` (#104).
3. `containers.ts`: guard, kill, clean-up at start (#101), time limit. Test: router and host closed, HTTPS open.
4. `host-git.ts`, tested against a local bare repo.
5. `login.ts`, tested with a fake login.
6. Install and check containers, diff rules.
7. `agent-result.ts` from recorded events, the sub-agent extension, a stand-in model server so the real Pi runs in
   tests.
8. `run-job.ts` with the fix round, account pause, write retry (#100), behind `RUNNER=agent`. Needs claim steps 1
   to 4. Only then may intake leave dry run ([ADR 0018](../adr/0018-intake-in-the-worker.md)).
9. One real run on a scratch repo (you run it, it uses your plans).
10. `WORKER_SLOTS` up to 3.

## To test before building

Checked 2027-01-01 with Pi 1.12.0, fake logins, a stand-in model server and containers with no network (d used the real
network). Only b also used your real login. No test called a real model.

### a. Sub-agents with no Herdr

Checked: your `pi-herdr-subagents` gives only a setup hint outside Herdr. Pi's example extension
(`examples/extensions/subagent`) starts each child as its own `pi --mode json -p` process. In a container, a parent
on the Sonnet model id started a child on the DeepSeek model id and got its answer.

**Recommend** a copy of Pi's example in the image (works today, small), with `scout` and `worker` on DeepSeek and no
sub-agent tool for children. Not: a headless mode in `pi-herdr-subagents` (your tool, but new code to keep), Herdr in
the container (no new code, but heavy and unwatched) or a third-party package (not reviewed, next to the logins).
Built 2027-01-02: the image copies Pi's example to `/opt/pi/subagent`; `deploy/pi-agent/` holds the run settings and
`agents/scout.md` and `agents/worker.md` on `opencode-go/deepseek-v4.1-flash`, both without `subagent` in their tools;
a test runs real Pi against a stand-in model server and sees the parent delegate, the child call the DeepSeek model id
and the child have no `subagent` tool. Still to test: the real DeepSeek service, whether Sonnet delegates unasked, two
children within 4 GB.

### b. A second Claude login and token refresh

Checked in Pi's code and with fake logins. `pi --agent-dir <dir> auth login anthropic` keeps a login in its own folder.
Pi refreshes a token shortly before it ends; the answer holds a new refresh token, and Pi's code assumes the old one may
stop working. The login file cannot be shared: mounted read-only with a refresh due, Pi asks for a new token and then
cannot save it; in a read-only folder it cannot read even a valid login (it must write a lock); a copy changes alone,
and the original keeps the old token. With only the two environment variables, Pi and a sub-agent work with no login
file.

So no container gets the login file. Steward's login and these tests: just before building the runner (**Decided**):

- Does Anthropic allow two logins, and does a refresh of one end the other, or a token a container holds? Refresh
  yours, then steward's, then yours again: `pi auth print-bearer-token --provider anthropic --min-expiry 1000000h`
  (add `--agent-dir` for steward's). It always reports failure; the login file changes only if the refresh worked.
  Worst case: log in again.
- Does a real run work with the token alone? Can you revoke it alone? Can opencode.ai give steward its own key?

Checked 2027-01-01 with your real login, `GET` only (paths from Claude Code 2.1.346 and the API docs):

- The token can read your name, email, organization, role, plan, limits (extra usage: off) and claude.ai connectors
  (`/api/oauth/{profile,usage,claude_cli/roles}`, `/v1/mcp_servers`). Listing API keys is refused (403).
- It likely lasts 8 hours, so it outlives a run: 6 were left 2 hours after the login file changed. Probed offline.
- Pi cannot ask for less. **Decided** (2027-01-02): keep this token; a one-year, model-calls-only `setup-token` is
  rejected. You accept the exposure, so testing whether it can make an API key or use a connector is not needed and not
  approved. A leaked token may use a connector, as Claude Code does with it
  ([docs](https://code.claude.com/docs/en/errors#claude-ai-rejected-the-session-token)).

### c. How Pi reports the end, headless (checked)

| Case                          | Exit | What shows                                            |
| ----------------------------- | ---- | ----------------------------------------------------- |
| Normal end                    | 0    | `stopReason: stop`, then `agent_settled`              |
| Rejected token (401)          | 0    | `error`, `401 {... authentication_error ...}`         |
| Rate limit (429, Claude form) | 0    | `error`, `429 ...`, after 3 retries by Pi (14 s)      |
| OpenCode Go plan limit        | 0    | `error`, `GoUsageLimitError`, no retry                |
| Refresh refused               | 0    | `error`, `OAuth refresh failed for anthropic ...`     |
| No login at all               | 1    | no events; `No API key found` on stderr               |
| Sub-agent hits its limit      | 0    | only its tool result is an error; the run ends `stop` |

A time limit kills the container, so no `agent_settled` arrives. Checked locally 2027-01-02 (podman 5.7.0):
`--timeout` exits 255; a missing image exits 125 with `image not known`. Still to test: the real text of a Claude
usage limit, and what a call does with extra usage off.

### d. Open internet without the host's networks, rootless

Checked (podman 5.7.0, pasta). The default network reaches the router and services on this machine (through
`host.containers.internal` and its Tailscale address). With the guard, all are closed, public HTTPS works, and a
joined container has no capabilities.

```sh
podman run -d --name guard --userns=keep-id --network pasta:-4 --cap-drop=all --dns 169.254.1.1 <image> sleep inf
podman unshare nsenter -t <guard pid> -n nft -f guard.nft
podman run --network container:guard --userns container:guard --cap-drop=all ...
```

`guard.nft` filters outgoing traffic: accept loopback and DNS to `169.254.1.1`; reject `0/8`, `10/8`, `100.64/10`
(Tailscale), `127/8`, `169.254/16`, `172.16/12`, `192.0.0/24`, `192.168/16`, `198.18/15`, `224/3`, `::1`,
`fc00::/7`, `fe80::/10`, `ff00::/8`.

Other ways: an egress proxy (a helper), host firewall rules for a separate user (needs root), or pasta options alone
(no destination filter). Not closed: your home's public address. Still to test: another network, reboot, systemd.

## Open questions

None. What is left to test is listed above.
