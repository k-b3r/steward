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

/** `work`'s outcome, or a rejection when it has not settled after `ms`. The work itself is not stopped. */
export function withTimeout<T>(work: Promise<T>, ms: number, wait: Delay): Promise<T> {
  const expired = wait(ms).then((): never => {
    throw new Error(`timed out after ${ms} ms`)
  })
  return Promise.race([work, expired])
}
