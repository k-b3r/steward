import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readGhToken } from './gh-token'

const PATH_BEFORE = process.env.PATH
let dir: string

/** Puts a `gh` that runs `script` first on PATH. */
function fakeGh(script: string) {
  writeFileSync(path.join(dir, 'gh'), `#!/bin/sh\n${script}\n`)
  chmodSync(path.join(dir, 'gh'), 0o755)
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'fake-gh-'))
  process.env.PATH = `${dir}:${PATH_BEFORE}`
})
afterEach(() => {
  process.env.PATH = PATH_BEFORE
  rmSync(dir, { recursive: true, force: true })
})

describe('readGhToken', () => {
  it('readGhToken asks gh for the token of the named account on github.com and trims it', async () => {
    // Prints the arguments joined by "|", so the token shows exactly what gh was given.
    fakeGh(`IFS='|'; printf '%s\\n' "$*"`)

    await expect(readGhToken('fake-account')).resolves.toEqual({
      ok: true,
      token: 'auth|token|--hostname|github.com|--user|fake-account',
    })
  })

  it('readGhToken passes the account as one argument, through no shell', async () => {
    fakeGh(`printf '%s\\n' "$6"`)

    await expect(readGhToken('a$(id);b')).resolves.toEqual({ ok: true, token: 'a$(id);b' })
  })

  it('readGhToken reports the exit code, never the account or what gh printed', async () => {
    fakeGh(`echo "no oauth token found for account $6" >&2; echo leaked-output; exit 1`)

    const result = await readGhToken('fake-account')

    expect(result).toEqual({ ok: false, error: 'gh auth token failed (exit 1)' })
  })

  it('readGhToken reports a gh that is not installed', async () => {
    process.env.PATH = dir

    await expect(readGhToken('fake-account')).resolves.toEqual({ ok: false, error: 'gh auth token failed (ENOENT)' })
  })

  it('readGhToken takes empty output, or output with spaces, as no token', async () => {
    for (const script of ['true', 'echo', 'echo two words']) {
      fakeGh(script)

      await expect(readGhToken('fake-account'), script).resolves.toEqual({
        ok: false,
        error: 'gh auth token printed no token',
      })
    }
  })

  it('readGhToken ends a gh that hangs once its signal aborts', async () => {
    fakeGh('exec sleep 30')
    const stop = new AbortController()
    const read = readGhToken('fake-account', stop.signal)
    stop.abort()

    await expect(read).resolves.toEqual({ ok: false, error: 'gh auth token failed (ABORT_ERR)' })
  })
})
