import { describe, expect, it } from 'vitest'
import { diffHoldsLogin } from './push-rules'

const LOGIN = 'sk-ant-OAT01-Example-Token-Value'

describe('diffHoldsLogin', () => {
  it('diffHoldsLogin is true when any login value appears in the diff', () => {
    expect(diffHoldsLogin(`+const key = '${LOGIN}'\n`, [LOGIN])).toBe(true)
    expect(diffHoldsLogin('+OPENCODE=other-secret\n', ['first-secret', 'other-secret'])).toBe(true)
  })

  it('diffHoldsLogin matches the exact value, letter case included', () => {
    expect(diffHoldsLogin(`+${LOGIN.toLowerCase()}\n`, [LOGIN])).toBe(false)
    expect(diffHoldsLogin('+const key = process.env.API_KEY\n', [LOGIN])).toBe(false)
  })

  it('diffHoldsLogin ignores empty login values, so an unset login never refuses a diff', () => {
    expect([diffHoldsLogin('+anything\n', ['', LOGIN]), diffHoldsLogin('', [LOGIN]), diffHoldsLogin('', [])]).toEqual([
      false,
      false,
      false,
    ])
  })
})
