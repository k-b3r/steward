# runner

Does the work of one job. Today it holds a fake runner, which runs no agent and can be made to take time
(`slowRunner`, set by `FAKE_RUN_SECONDS`), host git for the folder an agent edited, the containers of a run, and its installs and checks.
The real runner that runs containers around host git is not built yet.

- Tables owned: none.
- Public API (`index.ts`): `fakeRunner`, `slowRunner`, `parseFakeRunSeconds`, `fakeKiller`, `findDotGit`, `cloneFresh`,
  `commitChanges`, `pushBranch`, `readAgentOutcome`, and the types `AgentRunner`, `AgentKiller`, `RunResult`,
  `AgentOutcome`, `AgentPause`, `AgentRunReport`, `SubagentFailure`, `HostGitDeps`,
  `RunCopy`, `CommitAuthor`, `CloneOptions`, `CommitOptions`, `PushOptions`, `CloneResult`, `CommitResult`,
  `PushResult` and `HostGitError`; also `makeContainers`, `podmanCli`, `agentRunArgs`, `containerName` and
  their types `Containers`, `ContainerDeps`, `ContainerResult`, `RunOptions` and `RunRef`; `installCopy`,
  `checkHead` with `ProjectCommands`, `ProjectDeps`, `ProjectStep`, `ProjectResult` and `CommandFailure`; and
  `fetchLogins` with `AgentLogins`, `LoginDeps` and `LoginResult`.
- `AgentRunner` gets an `AbortSignal`. When it aborts, the runner stops the agent and settles.
- A job carries the id of its run (`job.runId`). A runner labels what it starts with it.
- A `RunResult` is the run's outcome (`ok`, or a `failure` record) with notes (`subagentFailed`, `pause`), or
  `requeue`: a login, usage limit or missing image that no job caused, so the worker queues the job again without
  using an attempt and takes no job for an hour.
- `AgentKiller` kills what is left of the run `job.runId` names, and no other. `fakeKiller` has nothing to kill.
- `container-args.ts` (pure) builds the `podman run` arguments of one run's agent container: joins the guard's network and user namespace, copy writable, git dir read-only, HOME outside the copy, the two logins by name only and no host variable or proxy, limits and the time left, labels for instance, job and run, and the Pi command with the prompt after `--`.
- `guardRunArgs` (same file) builds the arguments of a run's network guard: a detached container that only sleeps,
  on an IPv4-only pasta network. `deploy/guard.nft` is the rules to load into it: they close this machine, the
  router, the local network and Tailscale, and leave the public internet open.
- `projectRunArgs` (same file) builds an install container (behind the run's guard) or a check container (no
  network), neither with a login; pnpm's store is inside `node_modules`, for the agent container too.
- `checks.ts` runs the instance file's commands, never the repository's: `installCopy` (the first install on the
  agent's copy, then the `.git` check) and `checkHead` (a clean export of HEAD, its install, then each check in a
  new container; the first failure comes back with the end of its output). Nothing calls them yet.
- `containers.ts` (one object per worker process) starts a run's guard, runs its containers and removes them.
  Nothing calls it yet.
  - `startGuard` loads the rules into the guard's network namespace (`podman unshare nsenter ... nft`), never into
    the host's. If that fails, the guard is removed.
  - `run` refuses a container without the instance's and run's labels, without a time limit, or with any network
    but `none` or its run's loaded guard. Only podman's own options count, not the command arguments after the
    image; a duplicate or conflicting label or time limit is refused. The logins reach only that call's client.
    An abort, or a client that had to be killed, removes the run's containers. An exit is `timedOut` only with
    podman's time-out exit code (255) at or after the limit minus a second, or a client that outlived the limit.
  - `kill` (an `AgentKiller`) and `removeLeftovers` (for the worker's start) remove by label, check the labels
    again themselves, and resolve only when a new list shows nothing left. `kill` first stops what this process
    is starting for the run, and starts nothing for it afterwards.
  - A run that ends normally still needs `kill`: its guard otherwise sleeps until its time limit.
  - Two stewards on one machine need different instance names.
- `login.ts` (`fetchLogins`) gets the logins of one run from steward's own Pi dir through the host's `pi`: a Claude
  token good for 70 more minutes and the OpenCode Go key. Any failure is a `pause` for `login`, with fixed words for
  the log. A stop never kills `pi`, which may be saving a new refresh token. Nothing calls it yet.
- `podman-cli.ts` runs `podman` with only `PATH`, `HOME`, `XDG_RUNTIME_DIR` and the call's own variables, with a
  time limit; it kills the client's process group.
- The image the arguments name is built from `deploy/pi-image/` by hand, once: Node 22 slim pinned by digest, `git`, `ripgrep`, pnpm 10.33.3, Pi 1.12.0, `PI_OFFLINE=1` and the sub-agent extension at `/opt/pi/subagent`.
- `findDotGit` is the check after every container that could write the copy and before the next host git command: any `.git` in the folder, at any depth, of any kind or letter case, fails the run, and a folder it cannot list throws (ADR 0015 rule 3). Names are read as bytes.
- Host git (`host-git.ts`) follows [ADR 0015](../../../docs/adr/0015-untrusted-agent-folder.md): fresh copy
  (`--no-hardlinks --dissociate`) with its git dir moved out of the folder; every call names `--git-dir` and
  `--work-tree`, runs outside the folder, builds its env from scratch (`GIT_CONFIG_GLOBAL=/dev/null`,
  `GIT_CONFIG_NOSYSTEM=1`, no inherited `GIT_*`), has a time limit, and checks `findDotGit` first (any `.git`,
  or an unlistable folder, refuses before git runs). `commitChanges` commits what changed with a message ending
  `steward-job: <job id>` (the claim marker, [ADR 0020](../../../docs/adr/0020-claim-with-a-draft-pr.md)).
  `checkDiff` and `pushBranch` apply the diff rules of `push-rules.ts` (pure): no change (for a branch already at HEAD
  that is just nothing to push), a path under `.github/` or `node_modules/`, or a login in any commit of the range (fail
  closed if too big). `pushBranch` compares `ls-remote` with the remote before "nothing to push", refuses a
  missing branch or an unmarked tip, and never forces. `exportHead` writes a clean checkout of HEAD for the checks
  (no uncommitted, ignored or `.git` file; `export-ignore` does not apply). A GitHub token
  travels only in the env of clone, `ls-remote` and push. `findDotGit` comes from this module.
- `settings.ts` (pure) reads `RUNNER` (`fake` by default, or `agent`) with its settings, and the instance file: the
  install command, at least one check command and the model. `prompt.ts` (pure) builds the first prompt (ticket key,
  title, first 4000 characters of text, fixed rules) and the fix round's. Nothing calls them yet.
- `ownerLoginProblem` (`login.ts`) refuses a login dir that is the owner's own Pi dir, or shares its `auth.json`
  (symlinks followed). Nothing calls it yet.
- `readTip` (host git) says whether the claim branch holds only the claim or work this job already pushed, and
  whether its checks failed; `noteTip` amends the unpushed commit with `steward-checks: failed` and
  `steward-subagent: failed`. Nothing calls them yet.
- `agent-result.ts` (pure) turns Pi's headless JSON events, exit code and the two fixed stderr texts into an
  outcome: `done` with fixed sub-agent failure notes, `failed` with a `FailureRecord` for `decideRetry`, or `pause`
  for login, usage limit or missing image. Rate limits and busy errors are `infra` (retry with backoff); a real
  usage limit pauses; an unknown error text is `infra`. `deploy/pi-agent/` holds the run's settings and DeepSeek
  `scout` and `worker` agents; a stand-in model server runs real Pi in `tests/integration/`.
- Layers: flat. `types.ts`, pure `agent-result.ts`, `commit-message.ts`, `container-args.ts`, `prompt.ts`,
  `push-rules.ts` and `settings.ts`,
  shell `checks.ts`, `containers.ts`, `fake.ts`, `find-dot-git.ts`, `host-git.ts`, `login.ts` and `podman-cli.ts`.
