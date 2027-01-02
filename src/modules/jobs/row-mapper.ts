import type { Job, JobState, Source } from './types'

// Record<...> makes the compiler reject a new state or source that is missing here.
const JOB_STATES: Record<JobState, true> = { queued: true, running: true, done: true, failed: true, cancelled: true }
const SOURCES: Record<Source, true> = { linear: true }

function isJobState(value: string): value is JobState {
  return Object.hasOwn(JOB_STATES, value)
}

function isSource(value: string): value is Source {
  return Object.hasOwn(SOURCES, value)
}

/** A `jobs` row joined to its `work_items` row, flat, as the driver returns it: loosely typed text for state and source. */
export type JobRow = {
  id: string
  source: string
  trackerId: string
  ticketKey: string
  title: string
  body: string
  url: string
  state: string
  attempt: number
  maxAttempts: number
  nextRunAt: Date | null
  runId?: string | null
}

/**
 * Turns a table row into a `Job`. Pure.
 *
 * Throws, naming the value, when `row.state` is not a `JobState` or `row.source` is not a
 * `Source`. The error is a plain `Error` whose message contains the bad value; `state` is checked
 * before `source`. `nextRunAt` is passed through as the same value, as is `runId`. A bad value in the
 * database is never passed on as a typed one.
 */
export function toJob(row: JobRow): Job {
  if (!isJobState(row.state)) throw new Error(`unknown job state: ${row.state}`)
  if (!isSource(row.source)) throw new Error(`unknown source: ${row.source}`)
  return {
    id: row.id,
    workItem: {
      source: row.source,
      trackerId: row.trackerId,
      ticketKey: row.ticketKey,
      title: row.title,
      body: row.body,
      url: row.url,
    },
    state: row.state,
    attempt: row.attempt,
    maxAttempts: row.maxAttempts,
    nextRunAt: row.nextRunAt,
    runId: row.runId,
  }
}
