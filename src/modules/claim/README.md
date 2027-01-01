# claim

Says who holds a ticket on GitHub (plan: `docs/plans/claim.md`). So far it holds what intake shares with it (the key match, the GitHub read), the rule for who holds a ticket and the text that will go to GitHub. It claims nothing yet and writes nothing.

- Tables owned: none.
- Public API (`index.ts`): `namesKey`, `holderOf`, `readRepo`, `REPO_PATTERN`, and the types `Claim`, `Holder`, `RepoView`, `GitHubDeps` and `PullRequest`.
- Layers: flat. `types.ts`, pure `match-key.ts`, `holder.ts` and `claim-text.ts`, and shell `github-client.ts`.
- Rules: `readRepo` makes read-only GET calls only. It lists every branch and every pull request (every state, 100 per page, 20-page cap), retries 429, 5xx and 403 rate limits up to 4 tries with bounded waits, cancels failed response bodies, times out every request including the body read, and fails on any error, cap overflow, bad JSON or unexpected shape, never returning a partial list. The token travels only in the `Authorization` header and never enters errors or logs.
- Text rules: the title is the ticket key, the commit subject `claim <key>` and its last line `steward-job: <job id>` (the proof of a claim). The body is one fixed line and a hidden marker, plus the ticket link up to its key in a private repository only. Ticket title and body never go to GitHub.
- Holder rules: `holderOf` fails closed to the owner. The key branch is a job's only while its tip commit ends with that job's marker. An unmerged PR from another account's fork holds nothing ([ADR 0020](../../../docs/adr/0020-claim-with-a-draft-pr.md)).
