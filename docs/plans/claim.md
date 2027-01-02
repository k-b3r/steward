# Plan: claim a ticket with a draft pull request

Status: 2027-01-02. Steps 1 to 6 are done (step 6: one-off live trial on the scratch repo). Decision: [ADR 0020](../adr/0020-claim-with-a-draft-pr.md).

## What it does

After the worker takes a job, and before the agent runs, steward marks the
ticket as taken on GitHub: a branch named exactly the ticket key (`TST-12`),
one empty commit, and a draft pull request (PR).

```mermaid
flowchart TD
  T[worker takes a job] --> R[read branches and PRs]
  R -->|cannot read| F[failure: retry later]
  R --> D{who holds the ticket?}
  D -->|owner| C[cancel the job]
  D -->|nobody| N[create branch, open draft PR]
  D -->|this job| S[resume: open the PR if missing]
  N --> A[run the agent]
  S --> A
```

## The marker

Steward and the owner use the same GitHub account, so the author proves nothing.

- The claim commit message ends with `steward-job: <job id>`. This is the proof.
- The PR body also holds `<!-- steward:job=<job id> -->`, which the page hides.
  It is for people and tools. Nothing decides on it.

The branch is this job's only if the commit at its tip carries this job id.
Any commit the owner adds on top makes it the owner's.

## How the claim is made (GitHub API, no clone)

1. Read the repo (default branch, private or not), all branches, all PRs.
2. Create an empty commit on top of the default branch.
3. Create `refs/heads/TST-12` pointing at that commit. One call, so the branch
   never exists without its marker. It fails if the branch exists.
4. Open the draft PR.

No git runs on the host and no working copy is needed.

## Who holds the ticket

Keys match as whole words, any letter case (the intake rule). First hit wins.

| What GitHub shows                                           | Result                |
| ----------------------------------------------------------- | --------------------- |
| A merged PR naming the key                                  | owner: cancel         |
| Any other branch naming the key (`tst-12`, `feat/TST-12-x`) | owner: cancel         |
| An open PR naming the key from another branch               | owner: cancel         |
| Branch `TST-12` without this job's marker at its tip        | owner: cancel         |
| Our branch, its PR closed or no longer a draft              | owner: cancel         |
| Our branch, open draft PR                                   | resume                |
| Our branch, no PR                                           | open the PR, then run |
| Nothing                                                     | claim                 |

An unmerged PR from a fork by another account is ignored, so a stranger cannot
stall a ticket. A merged one counts: merging needs write access. A closed,
unmerged PR from an earlier branch is ignored (compare the PR's tip commit with
the branch tip). To restart after closing steward's PR, delete the branch and
retry the job.

## Text on GitHub

- Title: the key only (`TST-12`). Commit subject: `claim TST-12`. A subject
  that starts uppercase fails CI's `commits` check.
- Private repo body: the Linear link, one fixed line, the hidden marker. The
  link stops at the ticket key, because Linear adds a slug made from the title.
- Public repo body: the fixed line and the marker. No link.
- If steward cannot tell whether the repo is private, treat it as public.
- Ticket title and text never go to GitHub.
- The commit author comes from config. GitHub's default used a real email.

## When the agent fails

When a claimed job moves to `failed`, the draft PR stays open and steward adds
one comment: a fixed sentence plus the hidden marker. No error text (it may
hold secrets). If a comment with the marker exists, do not add another.
The comment is posted before the job is moved. If it cannot be posted, log it
and move the job anyway. An automatic retry adds no comment. The post is not
sent again after a 5xx, which may follow a comment GitHub took. Nothing is
written once the ticket has become the owner's, and recovery at start posts no
comment (see Open questions).

## Crashes and reruns

| Stops here                       | Next run                                |
| -------------------------------- | --------------------------------------- |
| Job taken, nothing sent          | claims                                  |
| Commit made, no branch           | makes a new one; the old one is unused  |
| Branch made (or answer lost)     | sees its marker, opens the PR           |
| PR made (or answer lost)         | sees it, resumes                        |
| During the agent run             | resumes the claim; the agent runs again |
| Agent failed, comment not posted | agent runs again                        |
| Comment posted, job not moved    | agent runs again; no second comment     |
| Owner found, job not cancelled   | finds the owner again, cancels          |
| Run succeeded, job not moved     | resumes, runs again                     |

On any 422 from a write: read the state once more and decide again. If the
same write fails again, that is a `setup` failure.

Restarts: only one app instance runs (Postgres lock), startup cleans up jobs
left in `running`, and a stop requeues without using an attempt. The claim
needs nothing more from them: it reads GitHub each time, so it is safe to
repeat. Those three parts are separate work and not built.

## Races

- Owner creates `TST-12` between read and create: the create fails, the second
  read sees no marker, the job is cancelled.
- Owner creates another branch or PR in those few seconds: not caught. Accepted.
- Owner pushes to steward's branch during the run: the later push must never
  force, so it fails.
- Intake: it asks "does a job exist" first, so it never looks at its own claim.
  A `cancelled` or `failed` job stays known and is not created again. If the
  database is lost, intake sees the branch and skips.

## What is stored

Nothing new. No table, no migration. The branch name is the ticket key and the
job id is in the commit, so the claim is found again from GitHub. A cancel is
stored as a normal job event; its reason is only logged. PR number and last
pushed commit can be stored when the push step needs them.

## Errors

- Each call: 15 s limit. Up to 4 tries in total on 429, 5xx and a GitHub
  rate-limit 403 only; the wait starts at 1 s, doubles and is capped at 30 s, and
  a valid `Retry-After` in seconds wins, also capped at 30 s. Same retry and wait
  rules as the intake GitHub check; a timeout or network error fails at once,
  without a retry.
- Still failing: `infra` failure, so the normal job retry applies.
- 401, other 403, 404 on the repo, repeated 422, draft PRs not supported:
  `setup` failure, never retried.
- Incomplete list of branches or PRs: a failure, never "nobody holds it".
- Errors carry the status and a short fixed text. Never the token.

## Placement

A new module `claim` owns the question "who holds this ticket on GitHub".
Tiers: `[['jobs'], ['claim', 'runner'], ['intake']]`. Intake imports the key
match and the GitHub read from it. Intake still calls only reads.

| File in `src/modules/claim/`                                      | Kind  |
| ----------------------------------------------------------------- | ----- |
| `types.ts`                                                        | types |
| `match-key.ts` (moved from intake)                                | pure  |
| `holder.ts` (the table above: who holds the key)                  | pure  |
| `claim-text.ts` (marker, title, body, comment)                    | pure  |
| `github-client.ts` (reads and writes; `fetch` and delay injected) | shell |
| `claim-ticket.ts` (read, decide, write)                           | shell |

Public API: `claimTicket`, `noteFailure`, `namesKey`, `holderOf`, the read
function and its types. `holderOf` is the pure taken rule for the table above.
Intake keeps its own `isTaken` for now: its rule counts a stranger's fork PR as
taken, the claim ignores it (see Open questions). `jobs` gains `cancelMove(job)`.

Worker: `run.ts` calls `claimTicket` after taking the job. Its result is
`ready`, `owner` (cancel) or throws (failure). Rename the existing `claim`
dependency to `take` so the two words do not mix.

Settings: `CLAIM_ENABLED` (off unless exactly `true`), `GH_ACCOUNT`,
`CLAIM_AUTHOR_NAME`, `CLAIM_AUTHOR_EMAIL`. The repo comes from the one shared
`GITHUB_REPO` setting that intake also reads, so the two cannot target different
repos. The token comes from `gh auth token --user` and never enters an agent
container.

Keep it off on real repos while the runner is fake: a claim followed by a fake
success leaves an empty PR and a `done` job. The worker cannot tell a scratch
repo from a real one, so it refuses `CLAIM_ENABLED=true` while the runner is
fake. Step 6 therefore waits for the real runner, unless the owner allows an
exception.

## Steps (one small PR each)

Each updates the book pages and `status.md`. Start after the intake GitHub
check lands.

1. Refactor only, with ADR 0020, which records the claim, the new module and
   the tier move: new `claim` module with its `README.md`; move key match and the
   GitHub read into it; add it to `publicApis`, update tiers and the pure lists
   (`pureCorePaths`, `agentConfig.mutationPaths`, `stryker.config.json`) for the
   moved `match-key.ts`. Intake keeps its own `isTaken` for now. The read's tests
   move with it; none is weakened.
2. `holder.ts` and `claim-text.ts` with a test per table row. Add both pure files
   to the pure lists (`pureCorePaths`, `agentConfig.mutationPaths`,
   `stryker.config.json`) in the same commit.
3. Write calls and `claimTicket`, tested with a fake `fetch`: each crash row,
   each 422, public and private bodies, token absent from all output.
4. Worker wiring, `cancelMove`, settings, `.env.example`. Rename the worker's
   existing `claim` dependency to `take` in its own commit, separate from the
   behavior change. Tests: off means no call; owner means cancel with no run;
   error means retry.
5. Failure comment, including the rerun case.
6. One live run on the scratch repo with a `TST-` key: claim, rerun, owner
   branch, forced failure. Record the date. Then clean up.

The push step (later plan) must keep the marker on every commit it pushes, or
store the last pushed commit. Otherwise steward will read its own work as the
owner's.

## Checked on GitHub (2026-12-29, private scratch repo)

- A PR with no commits is refused; with one empty commit a draft is accepted.
- A second branch create and a second PR create both return 422.
- The body marker is hidden when rendered and lost when the body is replaced.
- A new branch can point straight at a new commit in one call.
- Deleting the branch closes its PR.
- `TST-1` and `tst-1` can both exist; `TST-1/x` blocks creating `TST-1`.
- Not checked: a public repo, rate-limit responses, branch protection.

### Live trial (2027-01-02, private scratch repo)

A one-off script called `claimTicket` and `noteFailure` directly, outside the worker, with a hard-coded guard that refuses any repository other than the private scratch repo. The token came from `gh auth token --user k-b3r` into a variable and was never printed or logged.

- Claim `TST-7101` (job `trial-tst-7101`): `ready`; branch `TST-7101` on one empty commit (`claim TST-7101`, last line `steward-job: trial-tst-7101`, no files), draft PR #12 titled `TST-7101`, private body with the ticket link up to the key, the fixed line and the hidden marker.
- Rerun of the same claim: `ready`, logged as already claimed; still one branch and one PR.
- Hand-made branch `feat/TST-7102-x` for `TST-7102`: `owner`, `other-branch`; nothing written.
- Hand-made branch `TST-7103` at the default branch tip for `TST-7103`: `owner`, `unmarked-branch`; nothing written.
- `noteFailure` for `TST-7101`: one comment with the fixed sentence and the hidden marker; rerun found the marker and added no second comment (still one).
- Cleanup: PR #12 closed and branches `TST-7101`, `feat/TST-7102-x` and `TST-7103` deleted; the repository showed only its original branches and pull requests afterwards.
- Real GitHub matched the plan and the code; no code fix was needed. The worker's fake-runner refusal was left unchanged.

## Open questions

- The commit trailer is visible on the commit page. Acceptable?
- Private repo title: key only, or key plus ticket title?
- Intake counts a stranger's fork PR as taken; the claim ignores it. Align?
  Until the owner decides, intake keeps its own `isTaken`.
- There is no manual retry command yet. Where does it come from?
- A GitHub outage longer than the four tries fails the job. Acceptable?
- Which author name and email should the claim commit use?
- Should a startup cleanup that fails a job also post the comment?
