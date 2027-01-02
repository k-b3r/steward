export { fakeKiller, fakeRunner, parseFakeRunSeconds, slowRunner } from './fake'
export { findDotGit } from './find-dot-git'

/** @public No caller outside the module yet: `run-job.ts` wires the containers with the real runner. */
export { agentRunArgs, containerName } from './container-args'
/** @public */
export { makeContainers } from './containers'
/** @public */
export { podmanCli } from './podman-cli'
/** @public */
export type { ContainerDeps, ContainerResult, Containers, RunOptions, RunRef } from './containers'
export type { AgentKiller, AgentRunner, RunResult } from './types'

/** @public No caller outside the module yet: `run-job.ts` wires host git with the real runner. */
export { cloneFresh, commitChanges, pushBranch } from './host-git'
/**
 * @public No caller outside the module yet: `run-job.ts` wires host git with the real runner.
 */
export type {
  CloneOptions,
  CloneResult,
  CommitAuthor,
  CommitOptions,
  CommitResult,
  HostGitDeps,
  HostGitError,
  PushOptions,
  PushResult,
  RunCopy,
} from './host-git'
