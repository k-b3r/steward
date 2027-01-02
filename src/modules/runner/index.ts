export { fakeKiller, fakeRunner, parseFakeRunSeconds, slowRunner } from './fake'
/** @public No caller outside the module yet: `run-job.ts` maps the outcome to the job move and worker pause. */
export { readAgentOutcome } from './agent-result'
export type { AgentOutcome, AgentPause, AgentRunReport, SubagentFailure } from './agent-result'
export { findDotGit } from './find-dot-git'
/** @public No caller outside the module yet: `run-job.ts` gets the logins of a run. */
export { fetchLogins } from './login'
/** @public */
export type { AgentLogins, LoginDeps, LoginResult } from './login'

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

/** @public No caller outside the module yet: `run-job.ts` wires the install and checks with the real runner. */
export { checkHead, installCopy } from './checks'
/** @public */
export type { CommandFailure, ProjectCommands, ProjectDeps, ProjectResult, ProjectStep } from './checks'
