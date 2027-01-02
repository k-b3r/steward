# 0019: Give the agent container the owner's model logins and open internet

Status: accepted
Date: 2026-12-31

## Context

The runner will run Pi the way the owner uses it: Claude Sonnet 5.6, with DeepSeek v4.1 flash sub-agents through OpenCode Go. Both use plans the owner already has: a Claude subscription login and an OpenCode Go key. [ADR 0012](0012-model-key-by-env-var.md) assumed one model key with its own spending cap, and a network limited to model and package sites.

## Decision

- The agent is Pi. No model helper or proxy.
- The agent container holds what it needs to use both logins. The owner accepts that the agent can read them. How they get in is in the [runner plan](../plans/runner.md).
- The agent has open internet, but cannot reach the host's own networks: router, LAN, Tailscale, services on the host.
- The agent may install packages itself. The first install runs in a container with no logins.
- Steward runs the checks again with no network and no logins.
- No spending cap in steward, and no turn or cost limit on a run.
- The Claude token keeps every scope of the login for about 8 hours. The owner chose it over a one-year, model-calls-only token (2027-01-02).
- Steward gets its own Pi login, so it can be revoked alone, and never works on a work repository. Proposed to the owner, who did not object.

Kept from ADR 0012: only listed variables enter a container, never the whole environment or steward's `DATABASE_URL`. Steward writes no login to its logs and refuses a push whose diff holds one.

## Alternatives

- **An API key in a model helper, with a monthly cap.** The agent would never hold a real key. It costs per token and is more to build.
- **A model helper that holds the subscription login.** More to build, and not checked with Pi.
- **A network limited to model and package sites.** The agent could not read documentation or add packages.

## Consequences

- A hostile ticket, package or web page can make the agent read the logins and send them anywhere. No rule here stops that.
- The scopes of the Claude login include more than running models, such as creating API keys and using the account's MCP servers (read in Pi's code). Tested 2027-01-01: the token reads the profile and the connector list, and listing API keys is refused. The owner accepts that exposure, so creating a key or using a connector will not be tested.
- Pi warns that this use of a Claude subscription draws from extra usage, billed per token. Extra usage is off on the owner's side (2027-01-01); whether such calls are then refused or billed is untested.
- The check that a diff holds no login stops accidents, not someone who encodes it first.
- Anthropic's terms may not allow unattended use of a subscription through a third-party tool (not checked for Pi).
- [ADR 0015](0015-untrusted-agent-folder.md) still holds. Where it says the agent can read the model key, read both logins.
- Revisit before steward runs on a work repository.
