import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import pg from 'pg'

/** How long opening the lock connection may take. */
const CONNECT_TIMEOUT_MS = 10_000
/** How long the lock connection is quiet before TCP keepalive probes it, to notice a silent drop. */
const KEEPALIVE_DELAY_MS = 10_000

/** The Postgres handle every store function takes as its first parameter. */
export type Db = NodePgDatabase

/**
 * Opens a connection pool to `url`. Only entry points and test setup call this; a module
 * receives the returned `db` as a parameter. `close` ends the pool and must be called once.
 */
export function createDb(url: string): { db: Db; close: () => Promise<void> } {
  const pool = new pg.Pool({ connectionString: url })
  // An idle connection the server drops is emitted here; unhandled, it would end the process.
  pool.on('error', (error) => process.stderr.write(`database connection lost: ${error.message}\n`))
  return { db: drizzle(pool), close: () => pool.end() }
}

/** A held lock. `lost` aborts when its connection ends before `release`, which frees the lock. */
export type Lock = { lost: AbortSignal; release: () => Promise<void> }

/**
 * Takes the Postgres advisory lock `key` on a connection of its own, so no pool can close or reuse
 * it. Resolves null, without waiting, when another session holds it. The lock is per database.
 */
export async function takeLock(url: string, key: number): Promise<Lock | null> {
  const client = new pg.Client({
    connectionString: url,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    keepAlive: true,
    keepAliveInitialDelayMillis: KEEPALIVE_DELAY_MS,
  })
  const lost = new AbortController()
  let released = false
  const release = () => {
    released = true
    return client.end()
  }
  // A dropped connection can report both an error and an end: only the first counts.
  const dropped = (reason: string) => {
    if (released || lost.signal.aborted) return
    process.stderr.write(`lock connection lost: ${reason}\n`)
    lost.abort()
  }
  client.on('error', (error) => dropped(error.message))
  client.on('end', () => dropped('connection ended'))
  // Releasing on a failed connect too keeps its late `end` from being reported as a lost lock.
  try {
    await client.connect()
    // A server set to end idle sessions would end this one, and the lock with it.
    await client.query('set idle_session_timeout = 0')
    const { rows } = await client.query<{ taken: boolean }>('select pg_try_advisory_lock($1) as taken', [key])
    if (rows[0]?.taken) return { lost: lost.signal, release }
  } catch (error) {
    await release()
    throw error
  }
  await release()
  return null
}
