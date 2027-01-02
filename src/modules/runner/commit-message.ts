/** The start of the last line of a commit steward pushes. The job id follows. */
const TRAILER = 'steward-job: '
/** The line above the marker when the checks still failed after the fix round. */
const CHECKS_FAILED_LINE = 'steward-checks: failed'
/** The line above the marker when a sub-agent failed while the main agent finished. */
const SUBAGENT_FAILED_LINE = 'steward-subagent: failed'
/** The subject when the caller gives none. Fixed words only: ticket text never goes to the remote. */
const DEFAULT_SUBJECT = 'run agent'

/** The subject starts lowercase, as the commits check wants; only the first letter changes case. */
function normalizeSubject(subject: string): string {
  const trimmed = subject.trim()
  return trimmed === '' ? DEFAULT_SUBJECT : trimmed.charAt(0).toLowerCase() + trimmed.slice(1)
}

/**
 * The commit message of the work the agent did: the subject, `steward-checks: failed` when `checksFailed` is
 * true, `steward-subagent: failed` when `subagentFailed` is true, and the job marker as the last line. Every commit steward pushes ends with `steward-job: <job id>`, so
 * the branch tip stays this job's claim ([ADR 0020](../../../docs/adr/0020-claim-with-a-draft-pr.md)). An empty
 * subject falls back to fixed words, so the last line is always the marker.
 */
export function agentCommitMessage(
  subject: string,
  jobId: string,
  checksFailed: boolean,
  subagentFailed = false,
): string {
  const notes = `${checksFailed ? `${CHECKS_FAILED_LINE}\n` : ''}${subagentFailed ? `${SUBAGENT_FAILED_LINE}\n` : ''}`
  return `${normalizeSubject(subject)}\n\n${notes}${TRAILER}${jobId}`
}

/** Does a commit message say its checks failed? */
export const saysChecksFailed = (message: string): boolean => message.split('\n').includes(CHECKS_FAILED_LINE)

/**
 * Is the last line of `message` exactly this job's trailer? Blank lines and spaces at the end are ignored. An
 * empty `jobId` matches nothing. Same rule as the claim's marker.
 */
export function hasJobMarker(message: string, jobId: string): boolean {
  // The last line is trimmed, so the trailer with an empty job id never matches.
  return message.trimEnd().split('\n').at(-1) === `${TRAILER}${jobId}`
}
