# intake

Decides which Linear tickets become jobs. Plan: `docs/plans/intake.md`. The pure rules, the Linear client and the GitHub check exist so far: nothing polls yet.

- Tables owned: none.
- Public API (`index.ts`): `mapIssue`, `namesKey`, `decide`, `fetchIssues`, `checkTickets`, and their types.
- Layers: flat. `types.ts`, pure `map-issue.ts`, `match-key.ts`, `decide.ts`, and shell `linear-client.ts` and `github-check.ts`. The poll loop comes in a later step.
- Rules: fail closed (unknown evidence never creates), a whole-token key match, a cap per poll and a limit on open jobs ([ADR 0013](../../../docs/adr/0013-poll-intake-fail-closed.md), [ADR 0014](../../../docs/adr/0014-limit-open-jobs.md)). The Linear client reads pages with Relay cursors (50 per page, 20-page cap), retries only 429 and 5xx up to 4 tries with bounded waits, skips malformed nodes, and fails the whole fetch rather than return a partial result. The GitHub check makes read-only GET calls only: it lists branches once per poll, lists all pull requests per new ticket (every state, 100 per page, 20-page cap) and matches branch names, PR titles and PR head branches as whole tokens. It retries 429, 5xx and 403 rate limits up to 4 tries with bounded waits, cancels failed response bodies, times out every request including the body read, and returns `unknown` evidence on any failure, cap overflow, bad JSON or unexpected shape. The API key, the GitHub token and ticket text never enter errors or logs.
