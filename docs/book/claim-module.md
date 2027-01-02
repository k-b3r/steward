# The claim module

The claim module answers one question: who holds a ticket on GitHub?

To **claim** a ticket is to mark it as taken before the agent runs: a branch named exactly the ticket key (`TST-12`), one empty commit and a draft pull request. The module lives in `src/modules/claim/`. It owns no tables.

The claim (`claimTicket`) is built and the worker can call it before a run. It is **off**, cannot be turned on while the runner is fake, and has not been run against a real repository. See [In the worker](#in-the-worker), the [plan](../plans/claim.md) and [ADR 0020](../adr/0020-claim-with-a-draft-pr.md).

## The parts

| File               | Kind  | What it does                                                                                                            |
| ------------------ | ----- | ----------------------------------------------------------------------------------------------------------------------- |
| `holder.ts`        | pure  | `holderOf` says who holds a ticket, from what the repository shows.                                                     |
| `match-key.ts`     | pure  | `namesKey` says whether a branch name or pull request text names a ticket key ([how](intake-module.md#the-key-match)).  |
| `claim-text.ts`    | pure  | The text that goes to GitHub: title, commit message, pull request body and failure comment.                             |
| `settings.ts`      | pure  | `parseClaimSettings`: the claim is off unless `CLAIM_ENABLED` is `true`, and refused while the runner is fake.          |
| `github-client.ts` | shell | The GitHub calls: the reads (lists, repository, one commit, comments), the three writes of a claim and the comment.     |
| `claim-ticket.ts`  | shell | `claimTicket`: read the repository, ask who holds the ticket, make what is missing. `noteFailure`: the failure comment. |
| `types.ts`         | types | The shapes shared inside the module.                                                                                    |

## Who holds a ticket

A ticket is held by **the owner**, by **this job** or by **nobody**. Steward looks at the branches and pull requests (PRs) of the repository. A name or title "names" the ticket when it has the key as a whole word, in any letter case. The first line that fits wins:

| GitHub shows                                                | Held by  | Steward will then    |
| ----------------------------------------------------------- | -------- | -------------------- |
| A merged PR naming the key                                  | owner    | cancel the job       |
| Another branch naming the key (`tst-12`, `feat/TST-12-x`)   | owner    | cancel the job       |
| An open PR naming the key from another branch or a fork     | owner    | cancel the job       |
| A branch `TST-12` whose last commit lacks this job's marker | owner    | cancel the job       |
| That branch, its PR closed or no longer a draft             | owner    | cancel the job       |
| That branch, an open draft PR                               | this job | go on with the run   |
| That branch, no PR                                          | this job | open the PR, and run |
| None of the above                                           | nobody   | claim the ticket     |

- The **marker** is the last line of the claim commit (see below). A commit you add on top of it makes the ticket yours.
- A pull request from a fork that someone else opened does not count while it is unmerged, so a stranger cannot stall a ticket. Merged, it counts: only a person with write access can merge.
- A closed, unmerged pull request counts only when it is on the branch `TST-12` as it stands now. One left from an earlier branch is ignored. To start over after closing steward's pull request, delete the branch.

## Making the claim

`claimTicket` reads the repository every time and asks who holds the ticket. Then it makes only what is missing:

1. A merged pull request, another branch or pull request naming the key, or the key branch without this job's marker: the ticket is the owner's and nothing is written.
2. The key branch is this job's with an open draft pull request: nothing is written.
3. The key branch is this job's but has no pull request: the draft pull request is opened.
4. Nobody holds the ticket: one empty commit on the default branch tip, the branch named the key pointing at it in one call, then the draft pull request.

Nothing is stored between steps, so a rerun after a crash at any point finishes the work: it reads what is there and writes only the rest, never a second branch or pull request (a commit left unreferenced by an earlier try may stay unused). It never forces and never changes a branch or pull request. Each call has a 15 s limit; 429, a 5xx and a rate-limit 403 are retried up to 4 tries with bounded waits; a timeout or network error fails at once.

A write GitHub refuses with 422 (the branch or pull request was made in between, or the name is blocked) makes the claim read the repository and decide again. The same write refused twice is a `setup` failure, so a later try cannot help. A 401, a plain 403 or a 404 is `setup` too; anything else that outlasts the retries is `infra`, which the job retries. Any doubt fails closed: nothing is taken, and a bad repository name or sha is a `setup` failure, sent nowhere. Every error carries a short fixed text, never the token: an answer from GitHub that was not a 2xx adds its status.

## In the worker

When the claim is on, the worker claims the ticket right after it takes a job, and before the agent runs:

| The claim says                   | The worker then                                                   |
| -------------------------------- | ----------------------------------------------------------------- |
| the ticket is this job's         | runs the agent                                                    |
| the owner holds the ticket       | cancels the job; no agent runs                                    |
| it failed, and a later try may   | records a failed run (`infra`), which is retried while tries last |
| it failed, and no try would help | records a failed run (`setup`): the job is `failed`               |

A stop, a cancel or a lost worker lock cuts the claim off: nothing more is sent to GitHub and no agent starts.

When a sub-agent failed and the work was kept, the worker adds the sub-agent note before it moves the job (see [Calls for the real runner](#calls-for-the-real-runner)).

### When the job fails

When a claimed job is about to move to `failed`, the worker first adds one comment to the draft pull request: a fixed sentence and the hidden marker. The pull request stays open.

- An automatic retry adds no comment.
- A comment with the marker is looked for first, so a rerun adds no second one.
- Nothing is written if the ticket has become yours: for example you pushed to the branch, marked the pull request ready or closed it.
- If the comment cannot be posted, the worker logs why and moves the job anyway.
- A job that the worker fails while recovering at start gets no comment (an [open question](../plans/claim.md#open-questions)).

### Settings

| Setting              | Needed     | What it is                                                           |
| -------------------- | ---------- | -------------------------------------------------------------------- |
| `CLAIM_ENABLED`      | to turn on | Exactly `true` turns the claim on.                                   |
| `GH_ACCOUNT`         | when on    | The GitHub account whose `gh` login is used. It is also the owner's. |
| `GITHUB_REPO`        | when on    | The repository, as `owner/name`. Intake reads the same setting.      |
| `CLAIM_AUTHOR_NAME`  | when on    | The name on the claim commit.                                        |
| `CLAIM_AUTHOR_EMAIL` | when on    | The email on the claim commit.                                       |

A missing or bad setting stops the worker at start, as does an account `gh` has no login for. Today `CLAIM_ENABLED=true` also stops it: the runner is fake, so a claim would leave an empty draft pull request on a ticket and a job marked `done`. The token comes from `gh auth token --user`, is read again for each claim and goes only to GitHub.

## Calls for the real runner

Two more calls are built for the real runner. The worker already passes them on:

- `claimHolds` reads the repository and says whether the ticket is still this job's, with an open draft pull request. It writes nothing. The runner asks before it pushes.
- `noteSubagentFailure` adds one comment when a helper agent failed but the work was kept: `A sub-agent failed during this run. Check the work with care.` It has its own hidden comment, so it never hides or replaces the failure comment.

## Text on GitHub

| Where                 | What it says                                                                                             |
| --------------------- | -------------------------------------------------------------------------------------------------------- |
| Pull request title    | The ticket key.                                                                                          |
| Claim commit message  | `claim TST-12`, and a last line `steward-job: <job id>`.                                                 |
| Pull request body     | One fixed sentence and a hidden comment with the job id. A private repository also gets the ticket link. |
| Comment when it fails | One fixed sentence and the same hidden comment. No error text, which may hold secrets.                   |

The last line of the commit message is the **marker**: it is how steward knows the branch is its own. The hidden comment is for people and tools.

Ticket title and text never go to GitHub. A Linear ticket link ends in words made from the title, so the body keeps the link only up to the ticket key. If steward cannot tell whether the repository is private, it leaves the link out.
