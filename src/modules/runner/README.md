# runner

Does the work of one job. Today it holds a fake runner, which runs no agent and can be made to take time
(`slowRunner`, set by `FAKE_RUN_SECONDS`), and host git for the folder an agent edited. The real runner that
runs containers around host git is not built yet.

- Tables owned: none.
- Public API (`index.ts`): `fakeRunner`, `slowRunner`, `parseFakeRunSeconds`, `fakeKiller`, `findDotGit`, `cloneFresh`,
  `commitChanges`, `pushBranch`, `readAgentOutcome`, and the types `AgentRunner`, `AgentKiller`, `RunResult`,
  `AgentOutcome`, `AgentPause`, `AgentRunReport`, `SubagentFailure`, `HostGitDeps`,
  `RunCopy`, `CommitAuthor`, `CloneOptions`, `CommitOptions`, `PushOptions`, `CloneResult`, `CommitResult`,
  `PushResult` and `HostGitError`.
- `AgentRunner` gets an `AbortSignal`. When it aborts, the runner stops the agent and settles.
- A job carries the id of its run (`job.runId`). A runner labels what it starts with it.
- `AgentKiller` kills what is left of the run `job.runId` names, and no other. `fakeKiller` has nothing to kill.
- `container-args.ts` (pure) builds the `podman run` arguments of one run's agent container: joins the guard's network and user namespace, copy writable, git dir read-only, HOME outside the copy, the two logins by name only and no host variable or proxy, limits and the time left, labels for instance, job and run, and the Pi command with the prompt after `--`.
- The image the arguments name is built from `deploy/pi-image/` by hand, once: Node 22 slim pinned by digest, `git`, `ripgrep`, pnpm 10.33.3, Pi 1.12.0, `PI_OFFLINE=1` and the sub-agent extension at `/opt/pi/subagent`.
- `findDotGit` is the check after every container that could write the copy and before the next host git command: any `.git` in the folder, at any depth, of any kind or letter case, fails the run, and a folder it cannot list throws (ADR 0015 rule 3). Names are read as bytes.
- Host git (`host-git.ts`) follows [ADR 0015](../../../docs/adr/0015-untrusted-agent-folder.md): fresh copy
  (`--no-hardlinks --dissociate`) with its git dir moved out of the folder; every call names `--git-dir` and
  `--work-tree`, runs outside the folder, builds its env from scratch (`GIT_CONFIG_GLOBAL=/dev/null`,
  `GIT_CONFIG_NOSYSTEM=1`, no inherited `GIT_*`), has a time limit, and checks `findDotGit` first (any `.git`,
  or an unlistable folder, refuses before git runs). `commitChanges` commits what changed with a message ending
  `steward-job: <job id>` (the claim marker, [ADR 0020](../../../docs/adr/0020-claim-with-a-draft-pr.md)).
  `pushBranch` compares `ls-remote` with the remote before "nothing to push", refuses a missing branch, an
  unmarked tip or a login in any commit of the range (fail closed if too big), and never forces. A GitHub token
  travels only in the env of clone, `ls-remote` and push. `findDotGit` comes from this module.
- `agent-result.ts` (pure) turns Pi's headless JSON events, exit code and the two fixed stderr texts into an
  outcome: `done` with fixed sub-agent failure notes, `failed` with a `FailureRecord` for `decideRetry`, or `pause`
  for login, usage limit or missing image. Rate limits and busy errors are `infra` (retry with backoff); a real
  usage limit pauses; an unknown error text is `infra`. `deploy/pi-agent/` holds the run's settings and DeepSeek
  `scout` and `worker` agents; a stand-in model server runs real Pi in `tests/integration/`.
- Layers: flat. `types.ts`, pure `agent-result.ts`, `commit-message.ts`, `container-args.ts` and `push-rules.ts`,
  shell `fake.ts`, `find-dot-git.ts` and `host-git.ts`.
