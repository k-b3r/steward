# 0012: Pass the model key to the agent container as an environment variable

Status: superseded by 0019
Date: 2026-12-26

## Context

The agent in the container needs a model key to reach Claude. Nothing is built yet. The agent runs commands, so it can read any variable it is given.

## Decision

The launcher passes the key with `podman run --env NAME` (no value on the command line), from an explicit list of variables, never the whole environment.

Guards to build with the runner:

- A separate key for steward, with a spending cap where the key type allows one.
- Container network limited to the model and package sites.
- The key redacted from logs and checked for in the diff before a push.
- Steward's own `DATABASE_URL` and any real app database are never passed. Tests get a throwaway database.

## Alternatives

A proxy on the host that holds the real key and gives the container only a pass for the run: deferred. More to build, and not yet checked that Pi works with it.

## Consequences

A malicious ticket or package could read and leak the key. Revisit (move to the proxy) before steward runs on a work repository.
