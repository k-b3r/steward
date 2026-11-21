import type { NodePgDatabase } from 'drizzle-orm/node-postgres'

/** The Postgres handle every store function takes as its first parameter. */
export type Db = NodePgDatabase
