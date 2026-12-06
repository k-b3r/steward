import { testDatabaseUrl } from '@k-b3r/agent-config/test-db'
import { sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { createDb, type Db } from '../../src/platform/db'

/**
 * Opens the disposable test database from TEST_DATABASE_URL (refused unless its name contains
 * "test") and rebuilds it from the migrations in `drizzle/`, so every file starts empty.
 */
export async function openCleanTestDb(): Promise<{ db: Db; close: () => Promise<void> }> {
  const handle = createDb(testDatabaseUrl())
  await handle.db.execute(sql`drop schema if exists public cascade`)
  await handle.db.execute(sql`drop schema if exists drizzle cascade`)
  await handle.db.execute(sql`create schema public`)
  await migrate(handle.db, { migrationsFolder: './drizzle' })
  return handle
}
