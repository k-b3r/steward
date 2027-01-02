# 0020: Claim a ticket with a draft pull request, proven by a commit marker

Status: accepted
Date: 2027-01-01

## Context

Before the agent runs, steward must mark the ticket as taken where the owner looks, on GitHub, so that the two never work on it at once. Steward and the owner use the same GitHub account, so the author of a branch or pull request proves nothing. Plan: `docs/plans/claim.md`.

## Decision

- **A `claim` module owns the question "who holds this ticket on GitHub".** Tiers: `[['jobs'], ['claim', 'runner'], ['intake']]`. The key match and the GitHub read moved there from intake, which imports them and still only reads.
- **The claim** is a branch named exactly the ticket key, one empty commit on it, and a draft pull request, all made through the GitHub API with no clone.
- **The commit at the branch tip is the proof.** Its message ends with `steward-job: <job id>`. A commit the owner adds on top makes the ticket theirs. The pull request body holds the same id in a hidden comment, for people and tools. Nothing decides on it.
- **In doubt, the owner holds the ticket.** Anything that names the key and is not steward's own claim cancels the job. An unmerged pull request from a fork by another account is ignored, so a stranger cannot stall a ticket. A merged one counts, because merging needs write access.
- **Nothing is stored.** The claim is read again from GitHub on every run.
- **Little text on GitHub.** The title is the ticket key and the commit subject is `claim <key>`. The body holds the Linear link only in a private repository, and only up to the ticket key: Linear puts a slug made from the title after it. Ticket title and body never go to GitHub. A failure comment carries no error text.

## Alternatives

- **Store the claim in the database.** A second truth that can drift from GitHub, and a crash between the GitHub write and the database write loses it.
- **Trust the author of the branch or pull request.** The owner and steward are the same account.
- **Take a label, or the comment in the pull request body, as the proof.** Both can be edited, and the comment is lost when the body is replaced.
- **Keep the GitHub read in intake and write a second one for the claim.** Two copies of the fail-closed reading rules.

## Consequences

- An amend or a rebase keeps the commit message, so a claim commit the owner rewrote still counts as steward's.
- The push step must keep the marker on every commit it pushes, or store the last pushed commit. Otherwise steward reads its own work as the owner's.
- The push step must also check that the pull request is still an open draft before it pushes. If GitHub leaves a closed pull request at its old commit (not checked), a later push makes that closed request look like one of an earlier branch, and steward would open a new one.
- A branch or pull request the owner creates between steward's read and its writes is not seen.
