import type { WorkItem } from '../jobs'

/** The start of the last line of a claim commit message. The job id follows. This line is the proof that a branch is a job's claim. */
const TRAILER = 'steward-job: '
/** The one sentence of a pull request body. Tells the owner how to take the ticket back. */
const CLAIMED_LINE = 'Claimed by steward. To take this ticket over, push a commit to this branch.'
/** The one sentence of the failure comment. Never carries error text: it may hold secrets. */
const FAILED_LINE = "The agent run for this ticket failed. See steward's log."
/** The one sentence of the sub-agent note: the work was kept, but not all of it ran as meant. */
const SUBAGENT_LINE = 'A sub-agent failed during this run. Check the work with care.'
/** A Linear workspace name in the link path. */
const WORKSPACE = /^[A-Za-z0-9._-]+$/

/** The page hides it. The claim never rests on it, only on the commit: a body can be edited. */
function hiddenMarker(jobId: string): string {
  return `<!-- steward:job=${jobId} -->`
}

/**
 * The ticket's link up to its key, as `<origin>/<workspace>/issue/<key>`. Linear puts a slug made from the
 * ticket title after the key, and ticket text never goes to GitHub. Null for any other shape.
 */
function ticketLink(url: string, ticketKey: string): string | null {
  if (!URL.canParse(url)) return null
  const { protocol, origin, pathname } = new URL(url)
  const [, workspace = '', section, key] = pathname.split('/')
  if (protocol !== 'https:' || !WORKSPACE.test(workspace) || section !== 'issue' || key !== ticketKey) return null
  return `${origin}/${workspace}/issue/${key}`
}

/** The pull request title: the ticket key only. */
export function claimTitle(ticketKey: string): string {
  return ticketKey
}

/**
 * The claim commit message. The subject starts lowercase, as CI's `commits` check needs, and the last line is
 * `steward-job: <job id>`.
 */
export function claimCommitMessage(ticketKey: string, jobId: string): string {
  return `claim ${ticketKey}\n\n${TRAILER}${jobId}`
}

/**
 * Is the last line of `message` exactly this job's trailer? Blank lines and spaces at the end are ignored. An
 * empty `jobId` matches nothing.
 */
export function hasClaimMarker(message: string, jobId: string): boolean {
  // The last line is trimmed, so the trailer with an empty job id never matches.
  return message.trimEnd().split('\n').at(-1) === `${TRAILER}${jobId}`
}

/**
 * The pull request body: the ticket link, one fixed line and the hidden marker. The link is there only when
 * `repoIsPrivate` is `true`; `null` means it could not be told, which counts as public. The link is left out
 * when `ticket.url` is not an `https` `.../<workspace>/issue/<key>` link for this key. Ticket title and body
 * never appear.
 */
export function claimBody(
  ticket: Pick<WorkItem, 'ticketKey' | 'url'>,
  jobId: string,
  repoIsPrivate: boolean | null,
): string {
  const link = repoIsPrivate === true ? ticketLink(ticket.url, ticket.ticketKey) : null
  return [link, CLAIMED_LINE, hiddenMarker(jobId)].filter((part) => part !== null).join('\n\n')
}

/** Does `text` hold this job's hidden marker? For a comment only: nothing about who holds a ticket rests on it. */
export function hasHiddenMarker(text: string, jobId: string): boolean {
  return text.includes(hiddenMarker(jobId))
}

/** The comment steward adds when the job fails: a fixed sentence and the hidden marker. */
export function failureComment(jobId: string): string {
  return `${FAILED_LINE}\n\n${hiddenMarker(jobId)}`
}

/** Its own marker, so this note never stands in for the failure comment, or the other way round. */
const subagentMarker = (jobId: string) => `<!-- steward:job=${jobId} note=subagent -->`

/** Does `text` hold this job's sub-agent note marker? */
export function hasSubagentMarker(text: string, jobId: string): boolean {
  return text.includes(subagentMarker(jobId))
}

/** The comment steward adds when a sub-agent of a kept run failed: a fixed sentence and a hidden marker. */
export function subagentComment(jobId: string): string {
  return `${SUBAGENT_LINE}\n\n${subagentMarker(jobId)}`
}
