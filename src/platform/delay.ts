/** Waits `ms` milliseconds. Injected into loops, so tests pass a no-op. An aborted signal ends the wait. */
export type Delay = (ms: number, signal?: AbortSignal) => Promise<void>

export const delay: Delay = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
