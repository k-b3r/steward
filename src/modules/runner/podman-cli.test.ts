import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { podmanCli } from './podman-cli'

// A shell script stands in for podman: it runs its first argument as a script.
const BIN = mkdtempSync(join(tmpdir(), 'fake-podman-'))
writeFileSync(join(BIN, 'podman'), '#!/bin/sh\neval "$1"\n')
chmodSync(join(BIN, 'podman'), 0o755)
afterAll(() => rmSync(BIN, { recursive: true, force: true }))

const podman = podmanCli({ PATH: `${BIN}:/usr/bin:/bin`, HOME: BIN, XDG_RUNTIME_DIR: BIN })

describe('podmanCli', () => {
  it('returns the exit code and both outputs, and passes stdin and the extra variables', async () => {
    const result = await podman(['cat; echo "$LOGIN"; echo bad >&2; exit 3'], {
      input: 'rules\n',
      env: { LOGIN: 'fake-login' },
      timeoutMs: 10_000,
    })

    expect(result).toEqual({ code: 3, stdout: 'rules\nfake-login\n', stderr: 'bad\n', timedOut: false })
  })

  it('gives the client no variable of this process but the ones listed', async () => {
    const result = await podman(['env'], { timeoutMs: 10_000 })

    const names = result.stdout
      .trim()
      .split('\n')
      .map((line) => line.split('=')[0])
    // PWD, SHLVL and _ are the shell's own.
    expect(names.filter((name) => !['PWD', 'SHLVL', '_', 'OLDPWD'].includes(name)).sort()).toEqual([
      'HOME',
      'PATH',
      'XDG_RUNTIME_DIR',
    ])
  })

  it('lets no call change where podman looks for its containers', async () => {
    const result = await podman(['echo "$HOME $PATH"'], { env: { HOME: '/elsewhere', PATH: '/x' }, timeoutMs: 10_000 })

    expect(result.stdout).toBe(`${BIN} ${BIN}:/usr/bin:/bin\n`)
  })

  it('kills the client and its children at the time limit', async () => {
    const result = await podman(['echo started; sleep 30; echo late'], { timeoutMs: 200 })

    expect(result).toMatchObject({ code: null, timedOut: true })
    expect(result.stdout).not.toContain('late')
  })

  it('kills the client on abort, and does not start one when already aborted', async () => {
    const stop = new AbortController()
    const running = podman(['sleep 30'], { timeoutMs: 20_000, signal: stop.signal })
    stop.abort()

    expect(await running).toMatchObject({ code: null, timedOut: false })
    expect(await podman(['echo ran'], { timeoutMs: 10_000, signal: stop.signal })).toMatchObject({
      code: null,
      stdout: '',
    })
  })

  it('keeps the end of a long output', async () => {
    const small = podmanCli({ PATH: `${BIN}:/usr/bin:/bin`, HOME: BIN }, 4)

    expect((await small(['printf 0123456789'], { timeoutMs: 10_000 })).stdout).toBe('6789')
  })

  it('reports a podman that cannot start, and never rejects', async () => {
    const missing = podmanCli({ PATH: '/nowhere', HOME: BIN })

    expect(await missing(['x'], { timeoutMs: 10_000 })).toMatchObject({ code: null, stderr: 'ENOENT' })
    expect(await podman(['x'], { timeoutMs: Number.NaN })).toMatchObject({ code: null, timedOut: false })
    expect(await podman(['x'], { timeoutMs: 10_000, env: { BAD: 'a\0' } })).toMatchObject({ code: null })
  })
})
