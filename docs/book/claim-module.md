# The claim module

The claim module answers one question: who holds a ticket on GitHub?

To **claim** a ticket is to mark it as taken before the agent runs: a branch named exactly the ticket key (`TST-12`), one empty commit and a draft pull request. The module lives in `src/modules/claim/`. It owns no tables.

Nothing claims anything yet: the calls that write to GitHub and the worker wiring are not built. See the [plan](../plans/claim.md) and [ADR 0020](../adr/0020-claim-with-a-draft-pr.md).

## The parts

| File               | Kind  | What it does                                                                                                           |
| ------------------ | ----- | ---------------------------------------------------------------------------------------------------------------------- |
| `match-key.ts`     | pure  | `namesKey` says whether a branch name or pull request text names a ticket key ([how](intake-module.md#the-key-match)). |
| `claim-text.ts`    | pure  | The text that goes to GitHub: title, commit message, pull request body and failure comment.                            |
| `github-client.ts` | shell | `readRepo` reads every branch and pull request of the repository, read-only.                                           |
| `types.ts`         | types | The shapes shared inside the module.                                                                                   |

## Text on GitHub

| Where                 | What it says                                                                                             |
| --------------------- | -------------------------------------------------------------------------------------------------------- |
| Pull request title    | The ticket key.                                                                                          |
| Claim commit message  | `claim TST-12`, and a last line `steward-job: <job id>`.                                                 |
| Pull request body     | One fixed sentence and a hidden comment with the job id. A private repository also gets the ticket link. |
| Comment when it fails | One fixed sentence and the same hidden comment. No error text, which may hold secrets.                   |

The last line of the commit message is the **marker**: it is how steward knows the branch is its own. The hidden comment is for people and tools.

Ticket title and text never go to GitHub. A Linear ticket link ends in words made from the title, so the body keeps the link only up to the ticket key. If steward cannot tell whether the repository is private, it leaves the link out.
