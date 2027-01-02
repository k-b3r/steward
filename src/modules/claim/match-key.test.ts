import { describe, expect, it } from 'vitest'
import { namesKey } from './match-key'

describe('namesKey', () => {
  it.each([
    ['TST-1', 'TST-1'],
    ['feat/tst-1-fix', 'TST-1'],
    ['TST-1: add x', 'TST-1'],
    ['fix (TST-1)', 'TST-1'],
    ['tst-1', 'TST-1'],
    ['TST-1-2', 'TST-1'],
    ['AB5-123', 'AB5-123'],
    ['feat/ab5-123_x', 'AB5-123'],
    ['TST-12 and TST-1', 'TST-1'],
    ['XTST-1 then TST-1', 'TST-1'],
  ])('matches %s for key %s', (text, key) => {
    expect(namesKey(text, key)).toBe(true)
  })

  it.each([
    ['TST-12', 'TST-1'],
    ['TST-100', 'TST-1'],
    ['XTST-1', 'TST-1'],
    ['1TST-1', 'TST-1'],
    ['AB5-1234', 'AB5-123'],
    ['XAB5-123', 'AB5-123'],
    ['TST-2', 'TST-1'],
    ['', 'TST-1'],
  ])('does not match %s for key %s', (text, key) => {
    expect(namesKey(text, key)).toBe(false)
  })

  it('namesKey matches nothing for an empty key', () => {
    expect(namesKey('anything', '')).toBe(false)
    expect(namesKey('', '')).toBe(false)
  })

  it('namesKey finds a later whole-token occurrence after a partial one', () => {
    expect(namesKey('TST-10 TST-1', 'TST-1')).toBe(true)
  })

  it('namesKey does not treat the key as a regex', () => {
    expect(namesKey('TSTx1', 'TST.1')).toBe(false)
  })
})
