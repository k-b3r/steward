import { testDatabaseUrl } from '@k-b3r/agent-config/test-db'
import { sql } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { createDb, takeLock } from '../../src/platform/db'
import { delay } from '../../src/platform/delay'

// Not the worker's key, so a worker running against this database is not disturbed.
const KEY = 4242

describe('takeLock', () => {
  it('takeLock refuses a second holder and gives the lock again after a release', async () => {
    const first = await takeLock(testDatabaseUrl(), KEY)

    expect(await takeLock(testDatabaseUrl(), KEY)).toBeNull()

    await first!.release()
    expect(first!.lost.aborted).toBe(false)
    const next = await takeLock(testDatabaseUrl(), KEY)
    expect(next).not.toBeNull()
    await next!.release()
  })

  it('takeLock rejects for a database it cannot open, without also reporting a lost lock', async () => {
    const url = new URL(testDatabaseUrl())
    url.pathname = '/no_such_database_test'
    const stderr = vi.spyOn(process.stderr, 'write')

    await expect(takeLock(url.href, KEY)).rejects.toThrow('does not exist')
    // The socket closes a moment after the rejection.
    await delay(200)

    expect(stderr).not.toHaveBeenCalled()
    stderr.mockRestore()
  })

  it('takeLock reports the lock lost when the server ends its session, and frees it', async () => {
    const held = (await takeLock(testDatabaseUrl(), KEY))!
    const lost = new Promise<void>((resolve) => held.lost.addEventListener('abort', () => resolve()))
    const { db, close } = createDb(testDatabaseUrl())

    await db.execute(sql`
      select pg_terminate_backend(pid) from pg_locks
      where locktype = 'advisory' and classid = 0 and objid = ${KEY}
        and database = (select oid from pg_database where datname = current_database())`)
    await lost

    // The server can report the end of the session a moment before it has freed the lock.
    await vi.waitFor(async () => {
      const next = await takeLock(testDatabaseUrl(), KEY)
      expect(next).not.toBeNull()
      await next!.release()
    })
    await held.release()
    await close()
  })
})
