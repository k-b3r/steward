/** Waits `ms` milliseconds. Injected into loops, so tests pass a no-op. */
export type Delay = (ms: number) => Promise<void>

export const delay: Delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** `work`'s outcome, or a rejection when it has not settled after `ms`. The work itself is not stopped. */
export function withTimeout<T>(work: Promise<T>, ms: number, wait: Delay): Promise<T> {
  const expired = wait(ms).then((): never => {
    throw new Error(`timed out after ${ms} ms`)
  })
  return Promise.race([work, expired])
}
