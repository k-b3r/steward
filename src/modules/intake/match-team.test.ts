import { describe, expect, it } from 'vitest'
import { isTeamTicket } from './match-team'

describe('isTeamTicket', () => {
  it('isTeamTicket matches the whole prefix before the dash, ignoring case', () => {
    expect(isTeamTicket('TST-12', 'TST')).toBe(true)
    expect(isTeamTicket('TST-12', 'tst')).toBe(true)
    expect(isTeamTicket('tst-12', 'TST')).toBe(true)
  })

  it('isTeamTicket never matches a part of the prefix', () => {
    for (const ticketKey of ['TSTX-1', 'XTST-1', 'TS-1', 'ST-1', 'TST2-1']) {
      expect(isTeamTicket(ticketKey, 'TST'), ticketKey).toBe(false)
    }
  })

  it('isTeamTicket matches nothing for a key with no dash or for an empty team key', () => {
    expect(isTeamTicket('TST', 'TST')).toBe(false)
    expect(isTeamTicket('-1', '')).toBe(false)
    expect(isTeamTicket('TST-1', '')).toBe(false)
  })
})
