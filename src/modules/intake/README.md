# intake

Decides which Linear tickets become jobs. Plan: `docs/plans/intake.md`. Only the pure rules exist so far: nothing polls Linear or GitHub yet.

- Tables owned: none.
- Public API (`index.ts`): `mapIssue`, `namesKey`, `decide`, and their types.
- Layers: flat. `types.ts`, plus pure `map-issue.ts`, `match-key.ts`, `decide.ts`. The clients and the poll loop come in later steps.
- Rules: fail closed (unknown evidence never creates), a whole-token key match, a cap per poll and a limit on open jobs ([ADR 0013](../../../docs/adr/0013-poll-intake-fail-closed.md), [ADR 0014](../../../docs/adr/0014-limit-open-jobs.md)).
