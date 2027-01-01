import { check, index, integer, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'

/** The ticket as the tracker reports it. The tracker changes these rows, the worker never does. */
export const workItems = pgTable(
  'work_items',
  {
    // Our own key. `jobs.work_item_id` points here.
    id: uuid('id').primaryKey().defaultRandom(),
    source: text('source').notNull(),
    // The tracker's permanent id for the ticket (Linear's uuid). Unique with `source`.
    trackerId: text('tracker_id').notNull(),
    // The human label (`TST-12`). It can change, so it never identifies a ticket; a person may name a job
    // by it (ADR 0021).
    ticketKey: text('ticket_key').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    url: text('url').notNull(),
  },
  (t) => [unique().on(t.source, t.trackerId)],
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
    // The latest run while it may still be alive (docs/adr/0021). A write from another run is refused.
    runId: uuid('run_id'),
    // When the job was created. It sets the order jobs are picked up in, and is never changed.
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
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
