# runner

Does the work of one job. Today only a fake, which runs no agent. It can be made to take time (`slowRunner`, set by `FAKE_RUN_SECONDS`), to try a stop or a cancel by hand.

- Tables owned: none.
- Public API (`index.ts`): `fakeRunner`, `slowRunner`, `parseFakeRunSeconds`, `fakeKiller`, types `AgentRunner`, `AgentKiller` and `RunResult`.
- `AgentRunner` gets an `AbortSignal`. When it aborts, the runner stops the agent and settles.
- A job carries the id of its run (`job.runId`). A runner labels what it starts with it.
- `AgentKiller` kills what is left of the run `job.runId` names, and no other. `fakeKiller` has nothing to kill.
- Layers: flat. `types.ts` and `fake.ts`.
