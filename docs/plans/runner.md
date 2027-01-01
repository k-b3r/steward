# Plan: the real agent runner

Status: 2026-12-31. Nothing here is built. "Checked" means tried on this box.

## What it does

It replaces the fake runner. For each job steward takes a fresh clone of the
claim branch, installs the packages, runs a coding agent in a container, checks
the result in more containers, then commits and pushes. The pull request (PR)
stays a draft. A person reviews it.

Already decided: one program; one agent first, later a setting for up to 3 (needs
[#74](https://github.com/k-b3r/steward/issues/74)); the agent gets a fresh copy
with the git dir read-only and nothing else
([ADR 0015](../adr/0015-untrusted-agent-folder.md)); steward pushes; a person
reviews; a draft PR claims the ticket first ([claim plan](claim.md)).

## Flow

```mermaid
flowchart TD
  T[take job, new run id] --> C[claim: draft PR] --> F[fresh clone, git dir moved outside]
  F --> I[install container] --> A[agent container] --> M[steward commits] --> D{diff allowed?}
  D -->|no| X[job failed]
  D -->|yes| K[check containers]
  K -->|a check fails| X
  K -->|all pass| P[steward pushes, job done]
```

- After **every** container, steward looks for `.git` in the copy before its next
  git command. If one is there, the run fails.
- Commit comes before checks, so a file that a check changes is never committed.
- Refused diffs: no change, or anything under `.github/` or `node_modules/`.
- The agent gets the ticket key, title, body (first 4000 characters) and fixed
  rules. Ticket text is untrusted.
- Commit subjects start lowercase, as CI requires
  ([#109](https://github.com/k-b3r/steward/issues/109)), and end with the claim's
  `steward-job:` line.

## Containment

| Container | Sees                        | Network             | Model key (option A) |
| --------- | --------------------------- | ------------------- | -------------------- |
| install   | the copy                    | package helper only | none                 |
| agent     | the copy, git dir read-only | model helper only   | none                 |
| check     | the copy                    | none                | none                 |

All three: rootless, no extra rights, limits on time, memory, CPU and processes,
`HOME` outside the copy, only listed environment variables, an image never
downloaded during a run. A fresh clone has only committed files, so no `.env`.

A **helper** is a small extra container that can reach the internet and passes on
only what it should. The agent sits on a private network. Its only way out is the
model helper.

- Model helper: holds the key, adds it to each call, forwards only model calls.
- Package helper: lets through `registry.npmjs.org` and `codeload.github.com`
  (this repo has one package from GitHub).

Still open: pushed code is untrusted, and CI runs it once a person marks the PR
ready (this repo's CI skips drafts). A bad package's build script could send the
code out through the package helper (no key is there).

## Crash, stop, cancel, restart

Each time a job is taken it gets a new **run id** (new column `jobs.run_id`).
Containers carry it as a label, with the instance and the job. Every job write
and every kill names the run, so an old run cannot touch a new one.

| Case                                          | What happens                                                                                   |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Stop (Ctrl-C, `SIGTERM`)                      | Remove the run's containers at once, confirm, queue again without using an attempt             |
| Worker crashes                                | Its container runs on until its time limit; the next start removes all of this instance's      |
| Cancel while running                          | Worker sees the job is not `running` and stops the run (no cancel command yet)                 |
| Cancel while the worker is down               | The removal at start stops it ([#101](https://github.com/k-b3r/steward/issues/101))            |
| Cancel and retry while the old run still ends | The old run's result is refused (#74)                                                          |
| Crash after the push, before `done`           | Branch already holds this job's work: mark `done`, no agent (the claim plan says "runs again") |
| Owner pushes to the branch during the run     | Push is never forced, so it fails; the next try sees the owner's commit and cancels            |
| Result cannot be written                      | Try the write again ([#100](https://github.com/k-b3r/steward/issues/100))                      |

## Failure and resume

The agent's end is read from fields, never from error text: its last output line
has `is_error`, `api_error_status` and `subtype`. A refused key shows `subtype:
success` with `is_error: true`, after 10 retries (about 3 minutes). A time limit
leaves no last line.

| What happened                                                      | Treated as          | Next                                                                    |
| ------------------------------------------------------------------ | ------------------- | ----------------------------------------------------------------------- |
| Key refused, no credit, usage limit, 429, image or setting missing | not the job's fault | Queue again, no attempt used; worker takes no job for an hour, logs why |
| 5xx, network, container died, push fails, GitHub is down           | `infra`             | Retry with backoff (built)                                              |
| Time, turn or spend limit, refused diff, failed check, `.git`      | `agent`             | `failed`, no retry                                                      |

A retry starts from a fresh clone. One exception: once the work is committed, the
copy is kept and a retry does not run (or pay for) the agent again (ADR 0015 needs
this for a failed push). A manual retry throws a kept copy away. No continued
agent conversation and no "fix your failing check" round yet.

## What is stored

- **Database:** as today, plus `jobs.run_id`. Short failure reasons, no key.
- **Disk, one folder a run:** copy, git dir (both deleted at the end unless a
  commit waits), commit id, agent output (private, size capped, kept 14 days).
- **GitHub:** the claim and the pushed commit. No ticket text, no agent output.

## Where the code goes

`src/modules/runner/`; the image and helpers in `deploy/`.

| File                       | Job                                               |
| -------------------------- | ------------------------------------------------- |
| `domain/container-args.ts` | Pure: podman arguments for the three containers   |
| `domain/agent-result.ts`   | Pure: agent output to a result                    |
| `domain/push-rules.ts`     | Pure: may this diff be pushed                     |
| `find-dot-git.ts`          | Moved from the tests, with #104 fixed             |
| `host-git.ts`              | Clone, commit, push on the host, with time limits |
| `containers.ts`            | Run, time limit, kill by label                    |
| `run-job.ts`               | The order in the flow                             |

`jobs` gets `run_id` and refuses writes from an old run. The worker calls `claim`,
then gives `runner` the branch and marker line, so `runner` never imports `claim`. Settings: `RUNNER` (`fake` by default, or
`agent`), `STEWARD_INSTANCE`, `RUNS_DIR`, later `WORKER_SLOTS`. Install and check
commands come from an instance file, never from the repo.

## Decisions for you

### 1. How the model is paid for and reached

- **A. API key in its own workspace, with a monthly cap.** Pay per token: Sonnet
  5.6 is $2 in, $10 out per million (Opus 5.6: $4, $20). Max and Ultra plans
  include $100 or $200 of API credit a month. Terms: the normal way for scripts.
  The key stays in the model helper. Cost per run is not known until real runs.
- **B. Subscription token** (`claude setup-token`, lasts a year). Nothing extra to
  pay; uses your plan limits, shared with your own work. Terms: scripted use needs
  explicit permission; Claude Code docs offer this token for scripts and CI (my
  reading: allowed). Other tools may be billed as extra. The token sits in the agent's container,
  where the agent can read it, with no spend cap.
- **C. OpenCode Go key** (from $10 a month) with Pi. Flat fee with limits. Its
  terms for unattended use are not checked. Your code goes to another company,
  and the key is exposed as in B.

**Recommend A.** The agent never holds a real key, spend has a cap, and the terms
are clear. It replaces [ADR 0012](../adr/0012-model-key-by-env-var.md): the helper
is the proxy that ADR put off. Your rules prefer subscriptions to pay per token,
and A costs nothing extra only inside the plan's API credit. If you will not pay,
take B, knowing a hostile ticket could get the token out: network rules cannot
stop a send to another account on the same model host (not tried). Never B on a
work repo.

### 2. Agent tool and image

- **Claude Code** (`claude -p`): has turn and spend caps, gives status codes, and
  works with a stand-in model server in place of Anthropic (checked).
- Pi: many providers, old steward code to reuse. No turn or spend cap flag, so
  steward must count and kill. With a Claude subscription it warns of extra billing.
- OpenCode, Codex: not studied.

**Recommend Claude Code, with Sonnet 5.6 set by `--model`** (without it, an API
key got Opus 5.6). Our own image, about 900 MB: `node:22-bookworm-slim` pinned by
digest, `git`, `ripgrep`, pnpm 10.33.3, Claude Code 2.1.358, no auto-update. It
runs with `--permission-mode dontAsk` and an allowed tool list (Bash, Read, Edit,
Write), never `--dangerously-skip-permissions`, and `--setting-sources user` so the
repo's settings file cannot add hooks or variables.

### 3. Limits

Start with: 30 minutes per agent run (`podman --timeout`, works even if steward is
dead), 60 turns, $3 per run (an estimate; the workspace cap is the real one), 10
minutes each for install and for one check, and per container 4 GB memory, 2 CPUs
and 1024 processes. Options: tighter (old steward: 20 minutes, 40 turns) or
looser. **Recommend these**, tuned after 5 real runs. They are guesses. This box
(8 CPUs, 30 GB) fits 3 jobs. Disk use is not limited.

### 4. Network

- Normal container network: no. It reaches the internet, the home router, a
  Tailscale address and services here that listen on all addresses (checked).
- **Private network plus the two helpers: recommended now.**
- Later, make the model helper also refuse Anthropic's server-side web tools: an
  agent writing its own call might use them to fetch any address (not tried). **Do
  this before a private or work repo.**

### 5. Installing packages

- **Own container before the agent (recommended):** package helper only,
  `pnpm install --frozen-lockfile`, build scripts only where the repo allows, no
  shared cache at first. 12 seconds here (checked). Cost: the agent cannot add a
  new package, so such a ticket fails.
- The agent installs during its run: a way out stays open while it works.
- Packages built into the image: rebuild at every lockfile change.

### 6. Checks

- **Commands from the instance file, each in a new container with no network
  (recommended).** `pnpm check` passed like this: 334 tests, 26 seconds. Tests that
  need Postgres or podman are left to CI.
- Trust the agent's own report: no. One fix round for the agent: later, costs more.

### 7. Failure and resume

**Recommended:** as above. Other option: keep copy and conversation for every
retry: cheaper, but a broken copy spoils the next try, and it is more code.

## Steps (one small PR each)

1. Run id: `jobs.run_id`, writes and kills carry it (#74). A migration.
2. ADR for your answers; `container-args.ts`, the image, `find-dot-git.ts` (#104).
3. `containers.ts`: real kill, clean-up at start (#101), time limit.
4. `host-git.ts`, tested against a local bare repo.
5. Private networks and helpers; test: the agent reaches only the model helper.
6. Install and check containers, diff rules.
7. `agent-result.ts` from recorded lines, and a stand-in model server so the real
   Claude Code runs in tests.
8. `run-job.ts`, pause, write retry (#100), wiring behind `RUNNER=agent`. Needs
   claim steps 1 to 4.
9. One real run on a scratch repo (you run it, it costs tokens).
10. `WORKER_SLOTS` up to 3.

**Testing without tokens:** all but step 9: plain data, real podman, a local bare
repo, real Postgres, and real Claude Code against the stand-in server.

## Checked (2026-12-31, podman 5.7.0 rootless)

- A private network reaches nothing outside; a helper on two networks does.
- `--timeout` kills a container; killing the `podman run` client does not.
  `podman rm -f -t 0 --filter label=...` removes by label.
- `pnpm install` works through an allow list and fails without it.
- Claude Code 2.1.358 on a private network, stand-in model server, placeholder
  key: tools ran, git history was readable; turn cap, spend cap, 401, 429 and time
  limit each ended so code can tell. No model was called.
- Terms and prices, read today: [Claude Code legal](https://code.claude.com/docs/en/legal-and-compliance),
  [consumer terms](https://www.anthropic.com/legal/consumer-terms), [third-party tools](https://support.claude.com/en/articles/13189465),
  [plan limits](https://support.claude.com/en/articles/15036540), [API credit](https://support.claude.com/en/articles/17154008),
  [prices](https://platform.claude.com/docs/en/about-claude/pricing), [OpenCode Go](https://opencode.ai/docs/go/).
- Not checked: a real model run, a usage-limit or no-credit error, the real helper
  software, a subscription token through a helper, the spend estimate against the
  bill, running under systemd.

## Open questions

- Which Claude plan do you have? Only Max, Ultra and Team give API credit.
- Which monthly spend cap?
- OK to add `jobs.run_id` (a migration)?
- OK that account problems pause the worker instead of failing the job? (Today
  `setup` covers bad login, and is never retried.)
- "One program": should intake also run inside the worker? Its plan gives it its
  own entry point.
