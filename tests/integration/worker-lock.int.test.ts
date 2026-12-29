import net from 'node:net'
import { testDatabaseUrl } from '@k-b3r/agent-config/test-db'
import { sql } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { createDb, takeLock } from '../../src/platform/db'
import { waitForLock } from '../../src/workers/worker/run'
import { delay } from '../../src/platform/delay'

// Not the worker's key, so a worker running against this database is not disturbed.
const KEY = 4242

/** A PostgreSQL ErrorResponse for a fatal startup error, as the server sends before closing. */
function fatalError(message: string): Buffer {
  const fields = Buffer.concat([
    Buffer.from([0x53]), // severity
    Buffer.from('FATAL\0'),
    Buffer.from([0x4d]), // message
    Buffer.from(`${message}\0`),
    Buffer.from([0x00]),
  ])
  const length = Buffer.alloc(4)
  length.writeInt32BE(fields.length + 4)
  return Buffer.concat([Buffer.from([0x45]), length, fields])
}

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

  it('takeLock closes a connection the server rejects without waiting for the server to close it', async () => {
    const sockets = new Set<net.Socket>()
    const server = net.createServer((socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
      // Read what the client sends, so its FIN is seen and this socket closes too.
      socket.resume()
      socket.write(fatalError('go away'))
      // The socket stays open on purpose: the rejection must not leave it to the server.
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as net.AddressInfo).port
    const stderr = vi.spyOn(process.stderr, 'write')
    try {
      await expect(takeLock(`postgres://user:secret@127.0.0.1:${port}/steward_test`, KEY)).rejects.toThrow('go away')
      await vi.waitFor(() => expect(sockets.size).toBe(0))
      expect(stderr).not.toHaveBeenCalled()
    } finally {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      stderr.mockRestore()
    }
  })

  it('takeLock ends a hanging connect when its signal aborts, without waiting for the timeout', async () => {
    const sockets = new Set<net.Socket>()
    let connected = () => {}
    const connection = new Promise<void>((resolve) => {
      connected = resolve
    })
    const server = net.createServer((socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
      socket.resume()
      connected()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as net.AddressInfo).port
    const stop = new AbortController()
    try {
      const attempt = takeLock(`postgres://user:secret@127.0.0.1:${port}/steward_test`, KEY, stop.signal)
      await connection
      stop.abort()
      await expect(attempt).rejects.toThrow()
      await vi.waitFor(() => expect(sockets.size).toBe(0))
    } finally {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('waitForLock treats a missing database and a malformed URL as fatal without retrying', async () => {
    const url = new URL(testDatabaseUrl())
    url.pathname = '/no_such_database_test'
    for (const bad of [url.href, 'postgres://user:secret@127.0.0.1:notaport/steward_test']) {
      const delay = vi.fn(() => Promise.resolve())
      const log = vi.fn()
      const result = await waitForLock(() => takeLock(bad, KEY), { delay, log }, new AbortController().signal)

      expect(result.status).toBe('fatal')
      if (result.status === 'fatal') expect(result.reason).not.toContain('secret')
      expect(delay).not.toHaveBeenCalled()
      expect(log).not.toHaveBeenCalled()
    }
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
