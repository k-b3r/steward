import net from 'node:net'
import { testDatabaseUrl } from '@k-b3r/agent-config/test-db'
import { sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { createDb } from '../../src/platform/db'

const TIMEOUT_MS = 300
/** A wider bound for the query after a timed out one, which must not flake on a loaded runner. */
const SLOW_QUERY_TIMEOUT_MS = 1_000

describe('createDb with a timeout', () => {
  it('createDb with a timeout gives up on a server that accepts and never answers', async () => {
    const sockets = new Set<net.Socket>()
    const server = net.createServer((socket) => {
      sockets.add(socket)
      socket.resume()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as net.AddressInfo).port
    const { db, close } = createDb(`postgres://user@127.0.0.1:${port}/steward_test`, { timeoutMs: TIMEOUT_MS })
    try {
      await expect(db.execute(sql`select 1`)).rejects.toThrow()
    } finally {
      await close()
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('createDb with a timeout gives up on a query that takes too long', async () => {
    const { db, close } = createDb(testDatabaseUrl(), { timeoutMs: SLOW_QUERY_TIMEOUT_MS })
    try {
      await expect(db.execute(sql`select pg_sleep(3)`)).rejects.toThrow()
      await expect(db.execute(sql`select 1`)).resolves.toBeDefined()
    } finally {
      await close()
    }
  })
})
