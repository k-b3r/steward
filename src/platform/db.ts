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
 * With `timeoutMs`, opening a connection or running a query that takes longer fails, so a command does
 * not hang on a database that does not answer. Without it, both wait without limit.
 */
export function createDb(
  url: string,
  { timeoutMs }: { timeoutMs?: number } = {},
): { db: Db; close: () => Promise<void> } {
  const pool = new pg.Pool({
    connectionString: url,
    connectionTimeoutMillis: timeoutMs,
    query_timeout: timeoutMs,
    statement_timeout: timeoutMs,
  })
  // An idle connection the server drops is emitted here; unhandled, it would end the process.
  pool.on('error', (error) => process.stderr.write(`database connection lost: ${error.message}\n`))
  return { db: drizzle(pool), close: () => pool.end() }
}

/** A held lock. `lost` aborts when its connection ends before `release`, which frees the lock. */
export type Lock = { lost: AbortSignal; release: () => Promise<void> }

/** Ends a connection that may have opened only partly, without waiting for the server to close it. */
async function closeNow(client: pg.Client): Promise<void> {
  const stream = client.connection?.stream
  if (stream && !stream.destroyed) {
    await new Promise<void>((resolve) => {
      stream.once('close', resolve)
      stream.destroy()
    })
  }
  try {
    await client.end()
  } catch {
    // The socket is already gone, so there is nothing left to close.
  }
}

/**
 * Takes the Postgres advisory lock `key` on a connection of its own, so no pool can close or reuse
 * it. Resolves null, without waiting, when another session holds it. The lock is per database.
 * It lasts only as long as that connection. An already aborted `signal` rejects before connecting;
 * one that aborts during the attempt destroys the socket, so it rejects without waiting.
 */
export async function takeLock(url: string, key: number, signal?: AbortSignal): Promise<Lock | null> {
  if (signal?.aborted) throw new Error('the lock attempt was aborted')
  const client = new pg.Client({
    connectionString: url,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    keepAlive: true,
    keepAliveInitialDelayMillis: KEEPALIVE_DELAY_MS,
  })
  const lost = new AbortController()
  let released = false
  const release = async () => {
    released = true
    try {
      await client.end()
    } catch {
      // A connection that is already broken may reject end; the lock is gone either way.
    }
  }
  // A dropped connection can report both an error and an end: only the first counts.
  const dropped = (reason: string) => {
    if (released || lost.signal.aborted) return
    process.stderr.write(`lock connection lost: ${reason}\n`)
    lost.abort()
  }
  client.on('error', (error) => dropped(error.message))
  client.on('end', () => dropped('connection ended'))
  // A stop while connecting destroys the socket, so the attempt ends without waiting for the timeout.
  const onAbort = () => {
    released = true
    client.connection?.stream?.destroy()
  }
  const stopListening = () => signal?.removeEventListener('abort', onAbort)
  signal?.addEventListener('abort', onAbort, { once: true })
  // Marking released before discarding a failed connect keeps its late `end` from being reported as a lost lock.
  try {
    await client.connect()
    // A server set to end idle sessions would end this one, and the lock with it.
    await client.query('set idle_session_timeout = 0')
    const { rows } = await client.query<{ taken: boolean }>('select pg_try_advisory_lock($1) as taken', [key])
    if (rows[0]?.taken) {
      if (signal?.aborted) throw new Error('the lock attempt was aborted')
      stopListening()
      return { lost: lost.signal, release }
    }
    stopListening()
  } catch (error) {
    stopListening()
    released = true
    await closeNow(client)
    throw error
  }
  await release()
  return null
}
