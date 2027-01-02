# Steward

Steward is a tool that turns tracker tickets into draft pull requests. It runs on one Linux machine, for one person.

A ticket arrives from a tracker (Linear). Steward makes a **job** for it. A coding agent works on the job inside a sandbox. Steward checks the result, pushes it, and opens a draft pull request. A person reviews the pull request.

The control code is plain TypeScript. No language model decides anything in the control loop. A model runs only inside the agent, doing the coding work.

## Status

Steward is being rebuilt, one module at a time, so that every part is understood. Today four modules exist: **jobs**, which stores jobs and moves them through their states, **claim**, which marks a ticket as taken on GitHub with a draft pull request (off by default) and holds the GitHub read that intake shares, **runner**, which so far holds the agent container's arguments and the arguments of its network guard, a podman client, the containers of a run with their network guard, its installs and checks (nothing calls them yet), the check for a `.git` left in the agent's folder, host git for that folder, the fetch of a run's two model logins, the rules that read Pi's headless events into an outcome, the DeepSeek sub-agent files and a fake runner, and **intake**, which turns the tickets you move to In Progress into jobs when you turn it on (it is off by default). A **worker** runs jobs in a loop, with intake beside it. You can list, cancel and retry jobs from the [command line](working-on-steward.md#cancel-retry-and-list-jobs). Nothing runs a real agent yet. See [Status and roadmap](status.md).

## How to read this book

| If you want to know                      | Read                                        |
| ---------------------------------------- | ------------------------------------------- |
| What happens to a ticket, start to end   | [How it works](how-it-works.md)             |
| What a job, a work item and an event are | [Concepts](concepts.md)                     |
| What the code does today                 | [The jobs module](jobs-module.md)           |
| Which tickets intake takes               | [The intake module](intake-module.md)       |
| How a ticket is marked as taken          | [The claim module](claim-module.md)         |
| Why the code is laid out this way        | [Architecture](architecture.md)             |
| What the code looks like, as diagrams    | [Code shape](code-shape.md)                 |
| How to run the tests and ship a change   | [Working on steward](working-on-steward.md) |
| What is built and what is next           | [Status and roadmap](status.md)             |
| What a word means                        | [Glossary](glossary.md)                     |
| Why a decision was made                  | [Decision records](../adr/README.md)        |

This book is kept current. A change that alters behavior, a module or a decision updates the matching page in the same pull request.
