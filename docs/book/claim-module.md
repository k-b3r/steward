# The claim module

The claim module answers one question: who holds a ticket on GitHub?

To **claim** a ticket is to mark it as taken before the agent runs: a branch named exactly the ticket key (`TST-12`), one empty commit and a draft pull request. The module lives in `src/modules/claim/`. It owns no tables.

The claim itself is built (`claimTicket`), but the worker does not call it yet and it has not been run against a real repository. See the [plan](../plans/claim.md) and [ADR 0020](../adr/0020-claim-with-a-draft-pr.md).

## The parts

| File               | Kind  | What it does                                                                                                           |
| ------------------ | ----- | ---------------------------------------------------------------------------------------------------------------------- |
| `holder.ts`        | pure  | `holderOf` says who holds a ticket, from what the repository shows.                                                    |
| `match-key.ts`     | pure  | `namesKey` says whether a branch name or pull request text names a ticket key ([how](intake-module.md#the-key-match)). |
| `claim-text.ts`    | pure  | The text that goes to GitHub: title, commit message, pull request body and failure comment.                            |
| `github-client.ts` | shell | The GitHub calls: the reads (lists, repository, one commit) and the three writes of a claim.                           |
| `claim-ticket.ts`  | shell | `claimTicket`: read the repository, ask who holds the ticket, make what is missing.                                    |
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

## Making the claim

`claimTicket` reads the repository every time and asks who holds the ticket. Then it makes only what is missing:

1. A merged pull request, another branch or pull request naming the key, or the key branch without this job's marker: the ticket is the owner's and nothing is written.
2. The key branch is this job's with an open draft pull request: nothing is written.
3. The key branch is this job's but has no pull request: the draft pull request is opened.
4. Nobody holds the ticket: one empty commit on the default branch tip, the branch named the key pointing at it in one call, then the draft pull request.

Nothing is stored between steps, so a rerun after a crash at any point finishes the work: it reads what is there and writes only the rest, never a second branch or pull request (a commit left unreferenced by an earlier try may stay unused). It never forces and never changes a branch or pull request. Each call has a 15 s limit; 429, a 5xx and a rate-limit 403 are retried up to 4 tries with bounded waits; a timeout or network error fails at once.

A write GitHub refuses with 422 (the branch or pull request was made in between, or the name is blocked) makes the claim read the repository and decide again. The same write refused twice is a `setup` failure, so a later try cannot help. A 401, a plain 403 or a 404 is `setup` too; anything else that outlasts the retries is `infra`, which the job retries. Any doubt fails closed: nothing is taken, and a bad repository name or sha is a `setup` failure, sent nowhere. Every error carries a short fixed text, never the token: an answer from GitHub that was not a 2xx adds its status.

The worker does not call it yet. Nothing calls `claimTicket` outside its tests.

## Text on GitHub

| Where                 | What it says                                                                                             |
| --------------------- | -------------------------------------------------------------------------------------------------------- |
| Pull request title    | The ticket key.                                                                                          |
| Claim commit message  | `claim TST-12`, and a last line `steward-job: <job id>`.                                                 |
| Pull request body     | One fixed sentence and a hidden comment with the job id. A private repository also gets the ticket link. |
| Comment when it fails | One fixed sentence and the same hidden comment. No error text, which may hold secrets.                   |

The last line of the commit message is the **marker**: it is how steward knows the branch is its own. The hidden comment is for people and tools.

Ticket title and text never go to GitHub. A Linear ticket link ends in words made from the title, so the body keeps the link only up to the ticket key. If steward cannot tell whether the repository is private, it leaves the link out.
