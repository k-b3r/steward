# The claim module

The claim module answers one question: who holds a ticket on GitHub?

To **claim** a ticket is to mark it as taken before the agent runs: a branch named exactly the ticket key (`TST-12`), one empty commit and a draft pull request. The module lives in `src/modules/claim/`. It owns no tables.

The GitHub calls a claim needs are built. `claimTicket`, which puts them together, and the worker wiring are not. See the [plan](../plans/claim.md) and [ADR 0020](../adr/0020-claim-with-a-draft-pr.md).

## The parts

| File               | Kind  | What it does                                                                                                           |
| ------------------ | ----- | ---------------------------------------------------------------------------------------------------------------------- |
| `holder.ts`        | pure  | `holderOf` says who holds a ticket, from what the repository shows.                                                    |
| `match-key.ts`     | pure  | `namesKey` says whether a branch name or pull request text names a ticket key ([how](intake-module.md#the-key-match)). |
| `claim-text.ts`    | pure  | The text that goes to GitHub: title, commit message, pull request body and failure comment.                            |
| `github-client.ts` | shell | The GitHub calls: the reads (branches and pull requests, the repository, one commit) and the three writes of a claim.  |
| `types.ts`         | types | The shapes shared inside the module.                                                                                   |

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

Nothing calls this rule yet.

## The GitHub calls

`readClaimRepo` reads the repository (its default branch and whether it is private, or null when GitHub does not say, which counts as public), every branch with its tip sha and every pull request with its head sha, draft flag, fork and author. `readCommit` reads one commit's message and tree.

The three writes are `createClaimCommit` (one empty commit on the default branch tip, with the author from config), `createClaimBranch` (the branch named the ticket key pointing at that commit, in one call) and `openDraftPull` (a draft pull request). Nothing is forced and nothing existing is edited. A 422 comes back as `refused` so the caller can read the repository again and decide.

Each call has a 15 s limit; a 429, a 5xx and a rate-limit 403 are retried up to 4 tries with bounded waits; a timeout or network error fails at once. A 401, a plain 403 or a 404 is a `setup` failure, never retried; anything else that outlasts the retries is `infra`. A bad repository name or sha is a `setup` failure, sent nowhere. Any failed read or unexpected shape fails: never a partial list. Errors carry a status and a short fixed text, never the token.

## Text on GitHub

| Where                 | What it says                                                                                             |
| --------------------- | -------------------------------------------------------------------------------------------------------- |
| Pull request title    | The ticket key.                                                                                          |
| Claim commit message  | `claim TST-12`, and a last line `steward-job: <job id>`.                                                 |
| Pull request body     | One fixed sentence and a hidden comment with the job id. A private repository also gets the ticket link. |
| Comment when it fails | One fixed sentence and the same hidden comment. No error text, which may hold secrets.                   |

The last line of the commit message is the **marker**: it is how steward knows the branch is its own. The hidden comment is for people and tools.

Ticket title and text never go to GitHub. A Linear ticket link ends in words made from the title, so the body keeps the link only up to the ticket key. If steward cannot tell whether the repository is private, it leaves the link out.
