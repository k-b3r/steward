import type { Job } from './types'

/** A `jobs` row joined to its `work_items` row, flat, as the driver returns it: loosely typed text for state and source. */
export type JobRow = {
  id: string
  source: string
  externalId: string
  identifier: string
  title: string
  body: string
  url: string
  state: string
  attempt: number
  maxAttempts: number
  nextRunAt: Date | null
}

/**
 * Turns a table row into a `Job`. Pure.
 *
 * Throws, naming the value, when `row.state` is not a `JobState` or `row.source` is not a
 * `Source`. The error is a plain `Error` whose message contains the bad value; `state` is checked
 * before `source`. `nextRunAt` is passed through as the same value. A bad value in the database is never passed on as a typed one.
 */
export function toJob(_row: JobRow): Job {
  throw new Error('not implemented')
}
