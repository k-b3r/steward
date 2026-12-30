# Lessons from the old steward, for the rebuild

Read: `origin/main` (bfc54dc), `origin/publish-module` (15b887d, PR #57), `origin/dev` (bcbf329). Paths are on main unless marked (pub).
Tags: [ran] = I ran it (plain git or old code in /tmp, or GitHub read calls; no podman). [code] = read in the code. [docs] = only from old docs or PR text, not re-checked. A tag covers its whole line.

## Before deleting the branch

- The code stays fetchable as `refs/pull/57/head` (15b887d). Worktree `../steward-wt-publish` is clean with nothing unpushed [ran]; remove it before the local branch.
- Before dev replaces main: tag main. Keep `tests/fixtures/pi/*.jsonl` (real runs, one real resume) and `tests/fixtures/linear-issues.json`.
- When copying, rename old ticket keys to `TST-` (`basic-run` and `noise` fixtures, many old tests).

## Fix first (details below)

1. Host git in a folder the agent can write runs agent code on the host (runner).
2. Publish can lose work on a retry and report "no changes" (publish).
3. Cancel does not stop the agent (jobs).
4. Intake can run a ticket that should have waited for a confirm (intake).

## Intake (`src/intake.ts`, `intake-policy.ts`, `linear.ts`)

- Keep: pure policy with a reason per decision; insert ignores duplicates on (source, externalId); one bad ticket is skipped, not the whole page [code].
- Keep: raw key in `Authorization` (no `Bearer`); retry 429 and 5xx with `Retry-After`; poll delay doubles on failure, 10 min max [code].
- Live API accepted `state.name.in`, `assignee.isMe` and `first`/`after` (2026-10-28). Never seen live: Todo or Backlog tickets, page two, null description, a second user [docs].
- Wrong: a ticket skipped because 20 proposals are open is not recorded. The next poll is not the "first run", so an In Progress one is queued with no confirm (if at most 2 are left) [ran].
- Improve: dev's plan (`docs/plans/intake.md`) has no first-run rule and caps per poll only, so every eligible ticket becomes a job within a few polls. Consider a cap on open jobs.

## Jobs (`src/db/store.ts`, `jobs-commands.ts`, `worker/`)

- Keep: each command lists the states it accepts, never "any legal edge"; the failure handler re-reads the job, so a cancel wins [code].
- Keep: a fetch that cannot succeed (no remote, no base branch, repo not found) is `setup`; other fetch errors are `infra` and retried [code].
- Keep: reconciler runs before new work, collects errors per job, safe to run twice (`worker/reconcile.ts`). It assumes one worker [code].
- Wrong: cancel from the API never reaches the container. The API builds its own runner, which knows of no running job (`composition/api.ts`, `runner/pi.ts`) [code]. Let the worker watch job state, or kill by the fixed container name.
- Wrong: nothing kills containers after a restart; the reconciler only moves rows. A survivor would keep spending model tokens beside the retry [code; survival not tested].
- Wrong: resume feedback lives only in function arguments. An infra retry starts fresh without it, and a "no free slot" resume is re-queued as a plain job that is then ignored [code; no caller yet]. Store it in Postgres.
- Wrong: on SIGTERM the queue library waits for the running job, so systemd would kill it after its default 90 s [code]. dev's `runWorker` also waits: abort the agent, or set `TimeoutStopSec`.

## Runner and sandbox (`src/runner/`, `deploy/pi-image/`)

- Keep: pure argv builder with `--userns=keep-id`, CPU, memory and pid limits, `--cap-drop=ALL`, `no-new-privileges`, prompt after `--`, image and model may not start with `-`, env passed by name from an allow list [code].
- Keep: the podman client also gets an allow-listed env, not the worker's (`runner/podman.ts`) [code].
- Keep: `--network=slirp4netns`. The default (pasta) passed no traffic on this box, for builds too. Never host networking [docs].
- Keep: split Pi output on LF only (readline also splits U+2028); take tool results from `message_end`; exit 0 without `agent_settled` is a failure; 40-turn cap; 20-minute timeout [code].
- Keep: one Pi session folder per job, not per run, or resume cannot find it. Resume was checked live on Pi 1.5.2 while the image pins 1.5.0 [docs].
- Keep: step lines in the run log, per-run `seq`, repair of a half-written last line, raw output never served [code].
- Keep: clear a crashed run's leftover folder before a retry, and never delete the source clone or a parent of it (`platform/git.ts`) [code].
- Wrong: git does not work inside the container. A worktree's `.git` is a pointer into the main clone, which is not mounted [ran, code]. The prompt still says "You may commit locally".
- Wrong, serious: the agent can swap `/workspace/.git` for its own repo with `core.fsmonitor` set. The host's next `git add -A` runs its script as you [ran]. Agent test code can do the same before `commit` and `push`. Latent: validate and publish are not wired.
- Wrong: agent output is stored unredacted and served by the API, so a printed model key reaches the dashboard [code].
- Wrong: error text picks the kind, so an auth error becomes `agent` and a used-up quota (429) becomes retried `infra`. Both should stop as `setup` [code].
- Improve: fresh clone per run with `--no-hardlinks` (a default local clone shares object files with the source [ran]). Treat it as untrusted: run no host git inside it. Have the container write a patch or bundle and apply it in a clean trusted checkout.

## Validation (`src/validation-policy.ts`, `validate.ts`)

- Keep: pure policy plus executor. Check config lives in the instance folder, never the repo; its text is never quoted in errors (pub) [code].
- Keep: one container per command, stop at first failure, no env at all, per-check timeout then `podman kill`, 10 s grace [code].
- Keep: forbidden path or edited contract test fails at once, checks skipped, no retry. Judge renames by both names. Redact before cutting the output tail. Retry feedback is capped [code].
- Wrong: on a retry, `git add -A` also stages files the earlier checks created (if not ignored), so they get committed [code].
- Wrong: checks run after staging, so files they change (lockfile, formatter) are tested but not committed [code].
- Careful: the diff compares with the tip of the ref passed in. Pass the base commit, not `origin/<base>`, which moves with each fetch [code].
- Unproven: no real install or test suite ever ran in a check container, only trivial commands [docs]. A fresh worktree has no `node_modules`.
- Missing: the real podman output adapter and redactor. Only throwaway scripts had them [code].
- Gaps: `generated/` paths and binary files skip the size limit; checks run agent code with open outbound network [code].

## Publish (pub `src/publish.ts`, `validation-report.ts`)

- How: validate, resume the agent with the feedback, validate again, at most `maxRetries + 1` times; never resume after the last try. A resume error pushes nothing [code].
- How: the checks leave everything staged (`git add -A`), so the commit takes no paths and uses the clone's identity [code].
- How: failed checks write the report only; nothing staged is `no-changes`; else commit, push (never forced), then write the PR body [code].
- Keep: that order (a failed push never leaves a "passed" body); failure report in the body; output fenced so it cannot break out; 60 KB cap drops oldest lines first [code].
- Wrong: push fails, job retries, agent adds nothing: the index is clean, so it says `no-changes`, never pushes, and writes "the branch still holds only its empty claim". The commit is stranded locally [ran].
- Wrong: the same false text if the push worked but the body write failed [code]. Work the agent committed itself is also `no-changes` and not pushed [ran].
- Fix: compare local HEAD with the remote branch commit, push when they differ, and decide "no changes" from the diff against the base.
- Wrong: the report replaces the whole body, losing the claim's ticket link and any human edit [code]. Rewrite only a marked section.
- Wrong: violation lines are not escaped, so an agent-chosen file name can inject Markdown, mentions or "Closes #n" [code].
- Risk: the body carries output from tests the agent wrote, maybe on a public repo. Redact the model key and scan the diff for it [code].
- Improve: any late failure reruns the paid agent. Save each step (agent, checks, push, report) and resume from the one that failed.
- Real run, scratch repo, 2026-11-11 [docs]: pass pushed exactly one file plus report; fail left the remote at the claim commit, empty PR, failure report. Checks were trivial and retries 0, so resume never ran live. Script not committed.
- Open in PR #57: "after 1 runs" wording; should `commitStaged` be exported; decision id still `TBD-publish`; not wired (jobs still end `done`, never `pr_open`) [docs, code].
- Also ask: does the footer "Generated by steward." break the no-AI-attribution rule?

## Claim and push (`src/claim.ts`, `claim-policy.ts`, `platform/github.ts`)

- Keep: a draft PR before the agent is the visible lock. GitHub accepts one with only an empty commit, checked live 2026-11-08 [docs]; dev's intake plan asks to probe this again.
- Keep: account token from `gh auth token --user`, only in the child env; reset `credential.helper`; push to the URL; `GIT_TERMINAL_PROMPT=0`; never force; redact errors [code].
- Keep: check the remote branch before pushing the claim; PR body is the ticket link plus one fixed line; ignore strangers' PRs; your own hand-made PR blocks; match the key as a whole word [code].
- Keep: continue an existing branch and merge base into it, never rebase. Handing a conflict to the agent was never built; the job just failed [code].
- Wrong: the PR list goes through `execFile` with a 1 MiB limit. At about 18 KB per PR, about 55 open PRs fail with an empty error [ran].
- Wrong: a crash between opening the PR and saving its number makes the next try see a hand-made PR and skip [code].
- Wrong: the job branch is never fetched, so a commit added on GitHub makes every later push fail [code].
- Wrong: decision 35 says `setup-repo.sh` sets the credential helper on the clone. It does not, so worker fetches use whatever the host has [ran, code].

## Review stage (`src/api/`, `dashboard/`, `digest.ts`, PR #55)

- Keep: resume the stored session with review or CI feedback, else start fresh with it; never leave a job parked in `running` [code].
- Keep: API bearer token, exact Host and Origin allow lists; log stream with `Last-Event-ID`, numbered per run [code]. Remote access by `tailscale serve`, never `funnel` [docs].
- Keep: for Linear writes, an allow list of target states, read before write, page attachments with a repeated-cursor guard [code].
- Wrong: the dashboard has approve buttons, but on main nothing creates or executes an action [code].
- Wrong (closed PR #55, issue #77): a failed retry could not be retried; a crash after approve would leave an action `approved` forever; confirm waited on Linear retries inside the request [docs].
- Wrong: the static dashboard route has no auth and follows symlinks. Put nothing secret in `DASHBOARD_DIR` [code].

## Ops (`deploy/`, `scripts/`, `src/platform/`)

- Keep: one folder per instance (`.env` 0600, folder 0700); secrets only from env; redacting logger (dev has none yet); database pool error listener (dev has it) [docs, code].
- Keep: Podman secrets, ports on 127.0.0.1, Quadlet follows symlinks, `$$` for `$` in units. The Postgres image trusts local connections inside its container [docs].
- Wrong: there was never a build script, so the systemd units could not start. dev has the same no-emit setup: choose the build early [code].
- Wrong: user units silently ignore `ProtectSystem`, `ProtectHome`, `PrivateTmp` on this box [docs]. The container is the real wall.
- Wrong: no timeout on git or gh calls, so one hang stops the only worker. Fetch errors are matched on English text without `LC_ALL=C` [code].
- Wrong: `auto-merge.yml` failed on dev runs because the GitHub App id was empty; the workflow was removed (issue #87) [ran].

## Overall

- Worked: pure decision files with injected effects; new behavior behind off switches; fixtures from real runs; dated "checked live" notes and `UNVERIFIED` tags.
- Too much, too early: API, dashboard, 13 states, approvals, slots, sub-agent policy, two Redis servers, all before anything could push. One job ran at a time; the slots Redis was never used [code].
- PR #57 passed 1034 tests and AI review with the retry bug in it [docs]. For every step, test "what if this runs a second time".
