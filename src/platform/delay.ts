/** Waits `ms` milliseconds. Injected into loops, so tests pass a no-op. */
export type Delay = (ms: number) => Promise<void>

export const delay: Delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
