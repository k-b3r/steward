import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { fetchLogins, ownerLoginProblem } from './login'

// A shell script stands in for `pi`. The fake login is the dir of `--agent-dir`: one shell file per `auth`
// command, which does what that command would.
const BIN = mkdtempSync(join(tmpdir(), 'fake-pi-'))
writeFileSync(
  join(BIN, 'pi'),
  `#!/bin/sh
echo "$*" >> "$2/calls"
env | cut -d= -f1 | sort > "$2/variables"
[ -f "$2/$4" ] || { echo "Error: not configured STDERR-SECRET" >&2; exit 1; }
. "$2/$4"
`,
)
chmodSync(join(BIN, 'pi'), 0o755)
afterAll(() => rmSync(BIN, { recursive: true, force: true }))
afterEach(() => vi.unstubAllEnvs())

const PATH = `${BIN}:/usr/bin:/bin`
const CLAUDE = { 'print-bearer-token': 'echo fake-claude-token' }
const BOTH = { ...CLAUDE, 'print-api-key': 'echo fake-opencode-key' }
const PAUSE = { status: 'pause', reason: 'login' }
const ABORTED = { status: 'failed', failure: { kind: 'infra', reason: 'aborted' } }

function fakeLogin(commands: Record<string, string>) {
  const piDir = mkdtempSync(join(BIN, 'login-'))
  for (const [command, script] of Object.entries(commands)) writeFileSync(join(piDir, command), script)
  return { PATH, piDir }
}

function calls(piDir: string): string[] {
  const file = join(piDir, 'calls')
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : []
}

describe('fetchLogins', () => {
  it('gives a Claude token that outlasts the run and the OpenCode Go key, both from the given Pi dir', async () => {
    const deps = fakeLogin(BOTH)

    expect(await fetchLogins(deps)).toEqual({
      ok: true,
      logins: { ANTHROPIC_OAUTH_TOKEN: 'fake-claude-token', OPENCODE_API_KEY: 'fake-opencode-key' },
    })
    expect(calls(deps.piDir)).toEqual([
      `--agent-dir ${deps.piDir} auth print-bearer-token --provider anthropic --min-expiry 70m`,
      `--agent-dir ${deps.piDir} auth print-api-key --provider opencode-go`,
    ])
  })

  it('gives pi only PATH, HOME and the Pi dir, so it cannot reach another login', async () => {
    vi.stubEnv('ANTHROPIC_OAUTH_TOKEN', 'token-of-this-process')
    const deps = fakeLogin({ ...BOTH, 'print-bearer-token': 'echo "$HOME,$PI_CODING_AGENT_DIR"' })

    const result = await fetchLogins(deps)

    expect(result).toMatchObject({ logins: { ANTHROPIC_OAUTH_TOKEN: `${deps.piDir},${deps.piDir}` } })
    const names = readFileSync(join(deps.piDir, 'variables'), 'utf8').trim().split('\n')
    // PWD, SHLVL and _ are the shell's own.
    expect(names.filter((name) => !['PWD', 'SHLVL', '_', 'OLDPWD'].includes(name))).toEqual([
      'HOME',
      'PATH',
      'PI_CODING_AGENT_DIR',
    ])
  })

  it('pauses for login when there is no Claude login, and keeps no word of what pi wrote', async () => {
    expect(await fetchLogins(fakeLogin({}))).toEqual({ ok: false, outcome: PAUSE, detail: 'anthropic: exit 1' })
  })

  it('pauses for login when there is no OpenCode Go key, and hands out no Claude token', async () => {
    expect(await fetchLogins(fakeLogin(CLAUDE))).toEqual({
      ok: false,
      outcome: PAUSE,
      detail: 'opencode-go: exit 1',
    })
  })

  it.each([
    ['nothing', 'echo'],
    ['two words', 'echo secret words'],
    ['two lines', 'echo secret; echo words'],
    ['too long a word', "head -c 20000 /dev/zero | tr '\\0' x"],
  ])('pauses without repeating it when pi prints %s instead of a login', async (_name, script) => {
    const result = await fetchLogins(fakeLogin({ ...BOTH, 'print-bearer-token': script }))

    expect(result).toEqual({ ok: false, outcome: PAUSE, detail: 'anthropic: no login in its output' })
  })

  it('pauses for login when pi cannot start', async () => {
    const result = await fetchLogins({ ...fakeLogin(BOTH), PATH: '/nowhere' })

    expect(result).toEqual({ ok: false, outcome: PAUSE, detail: 'anthropic: ENOENT' })
  })

  it('starts no pi with a time limit it cannot keep, and pauses', async () => {
    const deps = fakeLogin(BOTH)

    const result = await fetchLogins({ ...deps, timeoutMs: Number.NaN })

    expect(result).toEqual({ ok: false, outcome: PAUSE, detail: 'anthropic: failed to start' })
    expect(calls(deps.piDir)).toEqual([])
  })

  it('kills a pi that hangs at the time limit and pauses', async () => {
    const deps = fakeLogin({ ...BOTH, 'print-bearer-token': 'sleep 30; echo late' })

    const result = await fetchLogins({ ...deps, timeoutMs: 200 })

    expect(result).toEqual({ ok: false, outcome: PAUSE, detail: 'anthropic: timed out' })
  })

  it('lets pi finish on a stop, since it may be saving a new refresh token, and hands out no login', async () => {
    const deps = fakeLogin({
      ...BOTH,
      'print-bearer-token': 'sleep 0.3; touch "$2/saved"; echo fake-claude-token',
    })
    const stop = new AbortController()

    const running = fetchLogins(deps, stop.signal)
    stop.abort()

    expect(await running).toEqual({ ok: false, outcome: ABORTED, detail: 'aborted' })
    expect(existsSync(join(deps.piDir, 'saved'))).toBe(true)
    expect(calls(deps.piDir)).toHaveLength(1)
  })

  it('starts no pi when it is already stopped', async () => {
    const deps = fakeLogin(BOTH)

    const result = await fetchLogins(deps, AbortSignal.abort())

    expect(result).toEqual({ ok: false, outcome: ABORTED, detail: 'aborted' })
    expect(calls(deps.piDir)).toEqual([])
  })

  it('starts pi in its own process group, so a Ctrl-C on steward does not reach it', async () => {
    const deps = fakeLogin({ ...BOTH, 'print-bearer-token': 'echo "$$,$(ps -o pgid= -p $$ | tr -d " ")"' })

    const result = await fetchLogins(deps)

    const [pid, group] = result.ok ? result.logins.ANTHROPIC_OAUTH_TOKEN.split(',') : []
    expect(group).toBe(pid)
  })

  it.each(['', 'pi-dir', '~/.pi/agent'])('refuses the Pi dir %j, which is not an absolute path', async (piDir) => {
    await expect(fetchLogins({ PATH, piDir })).rejects.toThrow('absolute path')
  })
})

describe('ownerLoginProblem', () => {
  // A made-up owner home: no test looks at a real login.
  const home = mkdtempSync(join(BIN, 'home-'))
  const owner = join(home, '.pi', 'agent')
  mkdirSync(owner, { recursive: true })
  writeFileSync(join(owner, 'auth.json'), 'fake')
  const own = (name: string) => {
    const dir = join(home, name)
    mkdirSync(dir)
    return dir
  }
  const REFUSED = 'STEWARD_PI_DIR is your own Pi login: give steward its own (docs/book/working-on-steward.md)'

  it('takes a folder of its own, also one inside the owner Pi dir', () => {
    expect(ownerLoginProblem(own('steward'), [owner, ''])).toBeNull()
    expect(ownerLoginProblem(own('steward-2'), [join(home, 'no-such-dir')])).toBeNull()
    mkdirSync(join(owner, 'steward'))
    expect(ownerLoginProblem(join(owner, 'steward'), [owner])).toBeNull()
  })

  it('refuses the owner Pi dir itself, however it is written', () => {
    expect(ownerLoginProblem(owner, [owner])).toBe(REFUSED)
    expect(ownerLoginProblem(`${home}/.pi/../.pi/agent/`, [owner])).toBe(REFUSED)
  })

  it('refuses a symlink to the owner Pi dir, and one that shares only its auth.json', () => {
    symlinkSync(owner, join(home, 'link'))
    expect(ownerLoginProblem(join(home, 'link'), [owner])).toBe(REFUSED)
    const shared = own('shared')
    symlinkSync(join(owner, 'auth.json'), join(shared, 'auth.json'))
    expect(ownerLoginProblem(shared, [owner])).toBe(REFUSED)
    const hard = own('hard')
    linkSync(join(owner, 'auth.json'), join(hard, 'auth.json'))
    expect(ownerLoginProblem(hard, [owner])).toBe(REFUSED)
  })

  it('refuses any of several owner dirs, such as the one PI_CODING_AGENT_DIR names', () => {
    const elsewhere = own('elsewhere')
    expect(ownerLoginProblem(elsewhere, [owner, elsewhere])).toBe(REFUSED)
  })

  it('refuses a folder that is not there, or is a file', () => {
    expect(ownerLoginProblem(join(home, 'nope'), [owner])).toBe('STEWARD_PI_DIR is not a folder')
    expect(ownerLoginProblem(join(owner, 'auth.json'), [owner])).toBe('STEWARD_PI_DIR is not a folder')
  })
})
