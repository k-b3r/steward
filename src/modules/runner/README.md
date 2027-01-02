# runner

Does the work of one job. Today only a fake, which runs no agent. It can be made to take time (`slowRunner`, set by `FAKE_RUN_SECONDS`), to try a stop or a cancel by hand.

- Tables owned: none.
- Public API (`index.ts`): `fakeRunner`, `slowRunner`, `parseFakeRunSeconds`, `fakeKiller`, `findDotGit`, types `AgentRunner`, `AgentKiller` and `RunResult`.
- `AgentRunner` gets an `AbortSignal`. When it aborts, the runner stops the agent and settles.
- A job carries the id of its run (`job.runId`). A runner labels what it starts with it.
- `AgentKiller` kills what is left of the run `job.runId` names, and no other. `fakeKiller` has nothing to kill.
- `container-args.ts` (pure) builds the `podman run` arguments of one run's agent container: joins the guard's network and user namespace, copy writable, git dir read-only, HOME outside the copy, the two logins by name only and no host variable or proxy, limits and the time left, labels for instance, job and run, and the Pi command with the prompt after `--`.
- The image the arguments name is built from `deploy/pi-image/` by hand, once: Node 22 slim pinned by digest, `git`, `ripgrep`, pnpm 10.33.3, Pi 1.12.0, `PI_OFFLINE=1` and the sub-agent extension at `/opt/pi/subagent`.
- `findDotGit` is the check after every container that could write the copy and before the next host git command: any `.git` in the folder, at any depth, of any kind or letter case, fails the run, and a folder it cannot list throws (ADR 0015 rule 3). Names are read as bytes.
- Layers: flat. `types.ts`, pure `container-args.ts`, and shell `fake.ts` and `find-dot-git.ts`.
