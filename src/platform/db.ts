import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import pg from 'pg'

/** The Postgres handle every store function takes as its first parameter. */
export type Db = NodePgDatabase

/**
 * Opens a connection pool to `url`. Only entry points and test setup call this; a module
 * receives the returned `db` as a parameter. `close` ends the pool and must be called once.
 */
export function createDb(url: string): { db: Db; close: () => Promise<void> } {
  const pool = new pg.Pool({ connectionString: url })
  return { db: drizzle(pool), close: () => pool.end() }
}
