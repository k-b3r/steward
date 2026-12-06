import { check, index, integer, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'

/** The ticket as the tracker reports it. The tracker changes these rows, the worker never does. */
export const workItems = pgTable(
  'work_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    source: text('source').notNull(),
    externalId: text('external_id').notNull(),
    identifier: text('identifier').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    url: text('url').notNull(),
  },
  (t) => [unique().on(t.source, t.externalId)],
)

/** Our effort on one work item. The worker changes these rows. */
export const jobs = pgTable(
  'jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workItemId: uuid('work_item_id')
      .notNull()
      .unique()
      .references(() => workItems.id),
    state: text('state').notNull(),
    attempt: integer('attempt').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull(),
    nextRunAt: timestamp('next_run_at', { withTimezone: true }),
  },
  (t) => [index().on(t.state)],
)

/** Append-only state log. Runs are derived from it (docs/adr/0007). */
export const jobEvents = pgTable(
  'job_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    jobId: uuid('job_id')
      .notNull()
      .references(() => jobs.id),
    fromState: text('from_state'),
    toState: text('to_state').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull(),
    failureKind: text('failure_kind'),
    failureReason: text('failure_reason'),
  },
  (t) => [check('job_events_failure_both_or_neither', sql`(${t.failureKind} is null) = (${t.failureReason} is null)`)],
)
