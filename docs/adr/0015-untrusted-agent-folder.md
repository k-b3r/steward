# 0015: Treat the folder an agent edited as untrusted

Status: accepted
Date: 2026-12-28

## Context

The agent edits files in a container. The host then runs git on those files to commit and push them. In the old steward, the agent could swap the folder's `.git` for its own, with a `core.fsmonitor` setting that ran a script on the host at the next `git add` ([lessons](../old-steward-lessons.md)). The real runner does not exist yet.

## Decision

1. **A fresh copy per run.** `git clone --no-hardlinks --dissociate`, so the copy shares no object file with its source.
2. **The git dir is outside the agent's folder.** It holds git's settings and history, and no credentials. The container mounts it read-only: the agent can `log`, `show`, `blame`, `status` and `diff`, but cannot stage, commit or change settings.
   - Host git always passes `--git-dir` and `--work-tree`, and reads no global or system config (`GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`).
   - Nothing that looks for a repository by itself (plain `git`, `gh`) is started from inside the folder.
3. **Any `.git` in the folder fails the run.** The check runs after every container that could write the folder (the agent's, and each project command's) has stopped, and before the next host git command. It covers every depth, every kind (folder, file, symlink) and every letter case. It reads names as bytes, and fails on a folder it cannot list.
4. **Project commands (tests, scripts) run only in a container.**
5. **Compare with the remote branch before saying there is nothing to push.**

## Alternatives

- Export a patch from the container and apply it in a clean checkout, so host git never reads the folder. Not needed while rules 2 and 3 hold, and it adds a step.
- Mount the git dir over `.git` in the folder. Git would work in the container without variables. But the mount leaves an empty `.git` on the host, which rule 3 would then have to allow.

## Consequences

- `tests/integration/agent-folder.int.test.ts` proves rules 1 to 3 with real git and a real container. Rules 4 and 5 have no test: there is no runner or push code yet.
- The check is in `tests/integration/find-dot-git.ts`. It moves to the `runner` module with the real runner.
- Rule 3 does not replace rule 2. With no `.git` at all, files in the folder can still run on the host. `HEAD`, `objects`, `refs` and `config` at its root make a repository that plain git finds. A global config can let `.gitattributes` pick a filter, or run hook files from the folder.
- The container gets `GIT_DIR` and `GIT_WORK_TREE`. Confirmed live 2026-12-28: `git init` in another folder then tries to rewrite the read-only git dir and fails, so a project test that makes its own repository must unset them.
- The container needs `HOME` outside the folder. Confirmed live 2026-12-28 (podman 5.7.0, `--userns=keep-id`): with no `HOME` set it was the working folder, and `git config --global` wrote `.gitconfig` into the repository.
- A tool that leaves a `.git` behind, such as a script that clones into the folder, fails the run.
- With no global config, the host hands git the push credential on each command.
- A failed push must be retried from the same copy. A new copy does not have the commit.

Not solved:

- The agent can still read the model key and send it out ([ADR 0012](0012-model-key-by-env-var.md)).
- The changed files are still untrusted. Pushed code, workflow files included, can run in CI with the repository's secrets.
- Host code that reads files in the folder can be led outside it by a symlink. Git stores only the target path.
- The agent can make host git hang or fill the disk: a named pipe called `.gitignore` makes `git status` wait forever. Host git calls need a time limit.
- The agent can read everything that was ever committed.
