# 0008: Modules start flat, no domain folder yet

Status: accepted
Date: 2026-11-21

## Context

The template defaults to `src/modules/*/domain/**` for pure code. `jobs` has three small pure files beside its store and schema.

## Decision

Keep the module flat: `index.ts`, `types.ts`, `transitions.ts`, `retry-policy.ts`, `row-mapper.ts`, `store.ts`, `schema.ts`. `pureCorePaths`, `agentConfig.mutationPaths` and `stryker.config.json` list the pure files by hand, and `CODING_STANDARDS.md` records the list. Move to a `domain/` folder with a glob at about 6 pure files or when a second kind of leaf appears. Relative imports have no `.js` extension (`moduleResolution: Bundler`).

## Alternatives

`domain/` from the start: rejected. A folder of three files hides nothing yet.

## Consequences

A new pure file must be added to the three lists in the same commit.
