export { fakeKiller, fakeRunner, parseFakeRunSeconds, slowRunner } from './fake'
export { findDotGit } from './find-dot-git'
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
