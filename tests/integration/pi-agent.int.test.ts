import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readAgentOutcome, type AgentOutcome } from '../../src/modules/runner'
import { FAKE_ANTHROPIC_TOKEN, FAKE_OPENCODE_KEY, startStandInModel, type StandInReply } from './stand-in-model'

// Real Pi 1.12.0 from the dev dependency against the local stand-in model server: no real model is called,
// both keys are fake, and Pi's HOME and config folder are fresh temp dirs (no auth or env file is read).

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const PI = join(ROOT, 'node_modules/.bin/pi')
const EXTENSION = join(ROOT, 'node_modules/@earendil-works/pi-coding-agent/examples/extensions/subagent/index.ts')
const PI_AGENT = join(ROOT, 'deploy/pi-agent')
const WORK = mkdtempSync(join(tmpdir(), 'pi-agent-test-'))

afterAll(() => rmSync(WORK, { recursive: true, force: true }))
beforeAll(() => {
  if (!existsSync(PI)) throw new Error(`real Pi not found at ${PI}: run pnpm install`)
  if (!existsSync(EXTENSION)) throw new Error(`Pi sub-agent extension not found at ${EXTENSION}`)
})

type PiRun = { events: string; stderr: string; exitCode: number | null }

function runPi(name: string, modelUrl: string, options: { prompt: string; keys?: boolean }): Promise<PiRun> {
  const base = join(WORK, name)
  const agentDir = join(base, 'agent')
  const workDir = join(base, 'work')
  mkdirSync(workDir, { recursive: true })
  cpSync(PI_AGENT, agentDir, { recursive: true })
  const providers = { anthropic: { baseUrl: modelUrl }, 'opencode-go': { baseUrl: modelUrl } }
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers }))
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: join(base, 'home'),
    PI_CODING_AGENT_DIR: agentDir,
    PI_OFFLINE: '1',
  }
  if (options.keys !== false) {
    env.ANTHROPIC_OAUTH_TOKEN = FAKE_ANTHROPIC_TOKEN
    env.OPENCODE_API_KEY = FAKE_OPENCODE_KEY
  }
  const args = ['--mode', 'json', '-p', '--no-approve', '--model', 'anthropic/claude-sonnet-5-6', '-e', EXTENSION, '--']
  return new Promise((resolve, reject) => {
    const child = spawn(PI, [...args, options.prompt], { cwd: workDir, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let events = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (events += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('Pi did not finish in time'))
    }, 30_000)
    child.on('error', reject)
    child.on('close', (exitCode) => {
      clearTimeout(timer)
      resolve({ events, stderr, exitCode })
    })
  })
}

/** Runs one real Pi run against a fresh stand-in, closes the server, and returns the run and its outcome. */
async function withModel(
  name: string,
  respond: Parameters<typeof startStandInModel>[0],
  options: { prompt: string; keys?: boolean },
): Promise<{ run: PiRun; outcome: AgentOutcome; requests: Awaited<ReturnType<typeof startStandInModel>>['requests'] }> {
  const model = await startStandInModel(respond)
  try {
    const run = await runPi(name, model.url, options)
    return { run, outcome: readAgentOutcome(run), requests: model.requests }
  } finally {
    await model.close()
  }
}

const toolNames = (body: Record<string, unknown>): string[] => {
  const tools = Array.isArray(body.tools) ? body.tools : []
  return tools
    .map((tool) => {
      const record = typeof tool === 'object' && tool !== null ? (tool as Record<string, unknown>) : {}
      if (typeof record.name === 'string') return record.name
      const fn = record.function as Record<string, unknown> | undefined
      return typeof fn?.name === 'string' ? fn.name : ''
    })
    .filter((name) => name !== '')
}

/** Anthropic first calls get a `subagent` tool call, later ones a final text; OpenAI calls get `child`. */
function delegate(child: StandInReply): Parameters<typeof startStandInModel>[0] {
  let parentCalls = 0
  return (request) => {
    if (request.api === 'openai') return child
    parentCalls += 1
    return parentCalls === 1
      ? { kind: 'tool', name: 'subagent', args: { agent: 'worker', task: 'inspect the repository' } }
      : { kind: 'text', text: 'parent finished' }
  }
}

describe('real Pi against the stand-in model server', () => {
  it('ends done when the main agent answers normally', async () => {
    const { run, outcome, requests } = await withModel('normal', () => ({ kind: 'text', text: 'all good' }), {
      prompt: 'say hi',
    })
    expect(run.exitCode).toBe(0)
    expect(outcome).toEqual({ status: 'done', subagentFailures: [], pause: null })
    expect(requests.map((request) => [request.api, request.model])).toEqual([['anthropic', 'claude-sonnet-5-6']])
  }, 40_000)

  it('runs the deploy worker on DeepSeek without a sub-agent tool in the child', async () => {
    const { run, outcome, requests } = await withModel(
      'delegate',
      delegate({ kind: 'text', text: 'child found the answer' }),
      { prompt: 'delegate' },
    )
    expect(run.exitCode).toBe(0)
    expect(outcome).toEqual({ status: 'done', subagentFailures: [], pause: null })
    expect(requests.map((request) => request.api)).toEqual(['anthropic', 'openai', 'anthropic'])
    expect(requests[0].model).toBe('claude-sonnet-5-6')
    expect(toolNames(requests[0].body)).toContain('subagent')
    expect(requests[1].model).toBe('deepseek-v4.1-flash')
    expect(toolNames(requests[1].body)).not.toContain('subagent')
  }, 40_000)

  it('keeps the parent work and notes a sub-agent usage limit, pausing the worker', async () => {
    const limit: StandInReply = {
      kind: 'error',
      status: 429,
      body: { error: { type: 'GoUsageLimitError', message: 'Go plan usage limit reached' } },
    }
    const { run, outcome } = await withModel('limit', delegate(limit), { prompt: 'delegate' })
    expect(run.exitCode).toBe(0)
    expect(outcome).toEqual({ status: 'done', subagentFailures: ['usage-limit'], pause: 'usage-limit' })
  }, 45_000)

  it('pauses with login when Claude rejects the token with 401', async () => {
    const reply: StandInReply = {
      kind: 'error',
      status: 401,
      body: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } },
    }
    const { run, outcome } = await withModel('rejected', () => reply, { prompt: 'say hi' })
    expect(run.exitCode).toBe(0)
    expect(outcome).toEqual({ status: 'pause', reason: 'login' })
  }, 40_000)

  it('exits 1 with no run events and pauses with login when there is no login at all', async () => {
    const { run, outcome } = await withModel('no-login', () => ({ kind: 'text', text: 'unused' }), {
      prompt: 'say hi',
      keys: false,
    })
    expect(run.exitCode).toBe(1)
    expect(run.stderr).toContain('No API key found')
    expect(run.events).not.toContain('"type":"agent_start"')
    expect(outcome).toEqual({ status: 'pause', reason: 'login' })
  }, 40_000)
})
