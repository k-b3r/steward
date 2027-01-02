# Pi run configuration

What each run's fresh Pi config folder is built from ([runner plan](../../docs/plans/runner.md), test a). `container-args.ts` mounts `homeDir` at `/home/pi` with `HOME=/home/pi`, so Pi reads `$HOME/.pi/agent` as `/home/pi/.pi/agent`. `run-job.ts` (step 8) will copy `settings.json` and `agents/` from `deploy/pi-agent/` into `homeDir/.pi/agent/`, never a host `~/.pi/agent`.

The sub-agent extension is Pi 1.12.0's own `examples/extensions/subagent`, copied to `/opt/pi/subagent` by `deploy/pi-image/Containerfile`; the run passes `-e /opt/pi/subagent/index.ts`. Each child is its own `pi --mode json -p --no-session` process. This replaces `pi-herdr-subagents`, which outside Herdr gives only a setup hint.

- `settings.json`: `defaultProjectTrust: never`, so a repository's `.pi/` loads nothing.
- `agents/scout.md` and `agents/worker.md`: both on `opencode-go/deepseek-v4.1-flash`, with `subagent` left out of `tools` so a child cannot delegate again. A child also gets no `-e`.

Verified 2027-01-02 with real Pi 1.12.0 and a local stand-in model server (fake keys): the parent delegated to `worker`, the child called the server as `opencode-go/deepseek-v4.1-flash` with no `subagent` tool, and the parent got its answer.
