# intake

Decides which Linear tickets become jobs. Plan: `docs/plans/intake.md`. The pure rules and the Linear client exist so far: nothing checks GitHub or polls yet.

- Tables owned: none.
- Public API (`index.ts`): `mapIssue`, `namesKey`, `decide`, `fetchIssues`, and their types.
- Layers: flat. `types.ts`, pure `map-issue.ts`, `match-key.ts`, `decide.ts`, and shell `linear-client.ts`. The GitHub client and the poll loop come in later steps.
- Rules: fail closed (unknown evidence never creates), a whole-token key match, a cap per poll and a limit on open jobs ([ADR 0013](../../../docs/adr/0013-poll-intake-fail-closed.md), [ADR 0014](../../../docs/adr/0014-limit-open-jobs.md)). The Linear client reads pages with Relay cursors (50 per page, 20-page cap), retries only 429 and 5xx up to 4 tries with bounded waits, skips malformed nodes, and fails the whole fetch rather than return a partial result. The API key and ticket text never enter errors or logs.
