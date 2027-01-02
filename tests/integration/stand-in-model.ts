import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

// Local stand-in for the model APIs Pi talks to: Anthropic Messages for the main agent and
// OpenAI-compatible Chat Completions for OpenCode Go sub-agents. Loopback only, the two fake keys only, and
// no outbound calls. Tests point Pi's models.json here, so no real model, login or env file is touched.

export const FAKE_ANTHROPIC_TOKEN = 'fake-anthropic-token-for-tests'
export const FAKE_OPENCODE_KEY = 'fake-opencode-key-for-tests'

type StandInApi = 'anthropic' | 'openai'

export type StandInRequest = {
  api: StandInApi
  /** Model id from the request body, e.g. `claude-sonnet-5-6` or `deepseek-v4.1-flash`. */
  model: string
  /** Parsed JSON body, untrusted shape from Pi. */
  body: Record<string, unknown>
}

export type StandInReply =
  | { kind: 'text'; text: string }
  | { kind: 'tool'; name: string; args: Record<string, unknown> }
  | { kind: 'error'; status: number; body: unknown }

export type StandInModel = {
  /** Base URL for each provider's `baseUrl`, e.g. `http://127.0.0.1:34567`. */
  url: string
  /** Every request the server saw, in order. */
  requests: StandInRequest[]
  close: () => Promise<void>
}

const frame = (type: string, rest: Record<string, unknown>) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...rest })}\n\n`

function sse(res: ServerResponse, events: string[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  for (const event of events) res.write(event)
  res.end()
}

function anthropicSse(model: string, reply: StandInReply): string[] {
  const tool = reply.kind === 'tool' ? reply : undefined
  const message = {
    id: 'msg_stand_in',
    type: 'message',
    role: 'assistant',
    model,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 12, output_tokens: 1 },
  }
  const start = tool
    ? { index: 0, content_block: { type: 'tool_use', id: 'toolu_stand_in', name: tool.name, input: {} } }
    : { index: 0, content_block: { type: 'text', text: '' } }
  const delta = tool
    ? { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(tool.args) } }
    : { index: 0, delta: { type: 'text_delta', text: reply.kind === 'text' ? reply.text : '' } }
  return [
    frame('message_start', { message }),
    frame('content_block_start', start),
    frame('content_block_delta', delta),
    frame('content_block_stop', { index: 0 }),
    frame('message_delta', {
      delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage: { output_tokens: 2 },
    }),
    frame('message_stop', {}),
  ]
}

function openaiSse(model: string, reply: StandInReply): string[] {
  const text = reply.kind === 'text' ? reply.text : JSON.stringify(reply.kind === 'tool' ? reply.args : '')
  const chunk = (delta: Record<string, unknown>, finish: string | null, usage?: unknown) =>
    `data: ${JSON.stringify({
      id: 'chatcmpl_stand_in',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(usage ? { usage } : {}),
    })}\n\n`
  return [
    chunk({ role: 'assistant', content: text }, null),
    chunk({}, 'stop', { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 }),
    'data: [DONE]\n\n',
  ]
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (part) => (body += part))
    req.on('end', () => resolve(body))
    req.on('error', reject)
  })
}

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

function authed(req: IncomingMessage, api: StandInApi): boolean {
  if (api === 'anthropic') {
    return (
      req.headers['x-api-key'] === FAKE_ANTHROPIC_TOKEN ||
      req.headers.authorization === `Bearer ${FAKE_ANTHROPIC_TOKEN}`
    )
  }
  return req.headers.authorization === `Bearer ${FAKE_OPENCODE_KEY}`
}

/**
 * Starts the stand-in on a free loopback port. `respond` picks the reply for each request after the fake key
 * and path are accepted. Other paths get 404, and a wrong key gets 401 so a real credential is never used.
 */
export async function startStandInModel(respond: (request: StandInRequest) => StandInReply): Promise<StandInModel> {
  const requests: StandInRequest[] = []
  const server = createServer((req, res) => {
    void (async () => {
      const raw = await readBody(req)
      const url = req.url ?? ''
      const api: StandInApi | null = url.startsWith('/v1/messages')
        ? 'anthropic'
        : url.startsWith('/chat/completions') || url.startsWith('/v1/chat/completions')
          ? 'openai'
          : null
      if (!api) return res.writeHead(404).end()
      if (!authed(req, api)) {
        return json(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'bad key' } })
      }
      let body: Record<string, unknown>
      try {
        body = asRecord(JSON.parse(raw))
      } catch {
        return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'bad JSON' } })
      }
      const model = typeof body.model === 'string' ? body.model : ''
      const request: StandInRequest = { api, model, body }
      requests.push(request)
      const reply = respond(request)
      if (reply.kind === 'error') return json(res, reply.status, reply.body)
      sse(res, api === 'anthropic' ? anthropicSse(model, reply) : openaiSse(model, reply))
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${String(port)}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  }
}
