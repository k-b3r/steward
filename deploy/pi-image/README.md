# Pi agent image

The image every steward container runs: the network guard, the installs, the agent and the checks ([runner plan](../../docs/plans/runner.md)). `src/modules/runner/container-args.ts` builds the `podman run` arguments that use it. It is one image on the machine, built by hand and never during a run: the run arguments pin the tag and pass `--pull=never`.

Build:

    podman build -t localhost/steward-pi:1.12.0 deploy/pi-image

It holds Debian bookworm-slim with Node 22.24.0 (`docker.io/library/node:22-bookworm-slim`, pinned by its multi-arch digest `sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e`), `git`, `ripgrep`, `ca-certificates`, pnpm 10.33.3 and Pi 1.12.0, both installed globally from npm with `--ignore-scripts`. Nothing else: no GitHub or tracker client, no SSH keys, no credentials. The login tokens arrive at run time by name (`--env=ANTHROPIC_OAUTH_TOKEN`), read by podman from its own environment, so the image holds no secret and no token is in the argument list.

`PI_OFFLINE=1` is set, so Pi makes no calls of its own at start, such as its update check.

Pi's own sub-agent example is copied to `/opt/pi/subagent`. A run passes `-e /opt/pi/subagent/index.ts`. Each sub-agent is its own `pi` process, and agent definitions come from `$HOME/.pi/agent/agents`, which the run builds fresh from `deploy/pi-agent/` (settings and the DeepSeek `scout` and `worker` agents). Pi also loads everything in `$HOME/.pi/agent/extensions/`, so do not put a second copy of an extension there: Pi then stops with a tool name conflict.

There is no `ENTRYPOINT` and no `USER`: the run arguments name the program and the user (`container-args.ts`).

Rebuild the image when the digest or a version pin changes, and change the tag with it.

Verified locally with podman 5.7.0 on 2027-01-02 (no CI job builds it):

```text
$ podman build -t localhost/steward-pi:1.12.0 deploy/pi-image
... 7 steps, 40 s, EXIT 0
$ podman run --rm --pull=never --network=none localhost/steward-pi:1.12.0 sh -c 'ls /opt/pi/subagent; pi --version; pnpm --version; git --version; rg --version | head -1'
README.md
agents
agents.ts
index.ts
prompts
1.12.0
10.33.3
git version 2.39.5
ripgrep 13.0.0
```

The run arguments built for one run were checked live the same day: the agent container joined a guard's network and user namespace, ran as the host user, wrote in the copy, read the read-only git dir, saw no host variable but the ones listed (not even a host `http_proxy`) and loaded the extension from `/opt/pi/subagent`.
