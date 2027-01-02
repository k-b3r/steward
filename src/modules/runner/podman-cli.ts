import { spawn } from 'node:child_process'

/** The most characters kept of each output stream: the end, where a run reports how it ended. */
const MAX_OUTPUT_CHARS = 16 * 1024 * 1024

/**
 * The only variables the podman client gets. `HOME` and `XDG_RUNTIME_DIR` decide which containers podman
 * sees, so every call uses the same ones: else a removal could look in the wrong place and find nothing.
 */
export type PodmanEnv = { PATH: string; HOME: string; XDG_RUNTIME_DIR?: string }

/** @public `env`: more variables for this call only; it cannot change those of `PodmanEnv`. `input`: stdin. The client is killed at `timeoutMs` or on `signal`. */
export type PodmanCall = {
  env?: Partial<Record<string, string>>
  input?: string
  timeoutMs: number
  signal?: AbortSignal
}

/**
 * @public `code` is null when the client was killed or did not start. `timedOut`: killed at `timeoutMs`.
 * `stdout` and `stderr` hold only the end of a longer output (`maxChars` of `podmanCli`).
 */
export type PodmanResult = { code: number | null; stdout: string; stderr: string; timedOut: boolean }

/** Runs `podman` with these arguments. It never rejects. */
export type Podman = (args: string[], call: PodmanCall) => Promise<PodmanResult>

/**
 * The real `Podman`. Each output stream keeps only its last `maxChars` characters (a positive number,
 * 16 Mi by default). The client leads its own process group, and the whole group is killed, so no re-executed
 * child of it goes on. Killing it does not stop a container it started: the caller removes that.
 */
export function podmanCli(base: PodmanEnv, maxChars: number = MAX_OUTPUT_CHARS): Podman {
  const client: Podman = (args, call) =>
    new Promise((resolve) => {
      const expired = AbortSignal.timeout(call.timeoutMs)
      const stop = call.signal ? AbortSignal.any([call.signal, expired]) : expired
      if (stop.aborted) return resolve({ code: null, stdout: '', stderr: 'not started', timedOut: expired.aborted })
      const child = spawn('podman', args, { env: { ...call.env, ...base }, cwd: '/', detached: true })
      const output = { stdout: '', stderr: '' }
      for (const name of ['stdout', 'stderr'] as const) {
        child[name].setEncoding('utf8')
        child[name].on('data', (chunk: string) => {
          output[name] += chunk
          // Cut only at twice the cap, so a long output is not copied again for every chunk.
          if (output[name].length > 2 * maxChars) output[name] = output[name].slice(-maxChars)
        })
      }
      const kill = () => {
        try {
          if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
        } catch {
          // The group has already ended.
        }
        // A process outside the group may still hold a pipe open: do not wait for it.
        child.stdout.destroy()
        child.stderr.destroy()
      }
      stop.addEventListener('abort', kill, { once: true })
      const end = (code: number | null, failure?: string) => {
        stop.removeEventListener('abort', kill)
        const stdout = output.stdout.slice(-maxChars)
        const stderr = failure ?? output.stderr.slice(-maxChars)
        resolve({ code, stdout, stderr, timedOut: expired.aborted })
      }
      child.on('error', (error: NodeJS.ErrnoException) => end(null, error.code ?? 'failed to start'))
      child.on('close', (code) => end(code))
      // A client that exits without reading its input is reported by its exit code.
      child.stdin.on('error', () => undefined)
      child.stdin.end(call.input ?? '')
    })
  // A bad time limit or variable throws before a client starts.
  return (args, call) =>
    client(args, call).catch((error: unknown) => ({ code: null, stdout: '', stderr: String(error), timedOut: false }))
}
