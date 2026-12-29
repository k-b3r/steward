# runner

Does the work of one job. Today only a fake, which runs no agent.

- Tables owned: none.
- Public API (`index.ts`): `fakeRunner`, `fakeKiller`, types `AgentRunner`, `AgentKiller` and `RunResult`.
- `AgentKiller` kills what is left of a job's run. `fakeKiller` has nothing to kill.
- Layers: flat. `types.ts` and `fake.ts`.
