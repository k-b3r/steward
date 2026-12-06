import { describe, it, expect } from 'vitest'
import { canTransition } from './transitions'
import type { JobState } from './types'

const STATES: JobState[] = ['queued', 'running', 'done', 'failed', 'cancelled']
const LEGAL: Record<JobState, JobState[]> = {
  queued: ['running', 'cancelled'],
  running: ['done', 'queued', 'failed', 'cancelled'],
  failed: ['queued'],
  cancelled: ['queued'],
  done: [],
}

describe('canTransition', () => {
  for (const from of STATES) {
    for (const to of STATES) {
      const legal = LEGAL[from].includes(to)
      it(`canTransition returns ${legal} for ${from} -> ${to}`, () => {
        expect(canTransition(from, to)).toBe(legal)
      })
    }
  }

  it('canTransition never allows a move to the same state', () => {
    for (const s of STATES) expect(canTransition(s, s)).toBe(false)
  })

  it('canTransition treats done as final: no move leaves it', () => {
    for (const to of STATES) expect(canTransition('done', to)).toBe(false)
  })
})
