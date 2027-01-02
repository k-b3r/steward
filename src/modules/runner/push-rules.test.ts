import { describe, expect, it } from 'vitest'
import { diffHoldsLogin, refuseDiff } from './push-rules'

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

describe('refuseDiff', () => {
  const refuse = (paths: string[], patch = '', changed = paths.length > 0) =>
    refuseDiff({ paths, changed, patch }, [LOGIN])

  it('refuseDiff allows ordinary files, also ones whose names only look protected', () => {
    const paths = ['src/app.ts', 'docs/.github/x.md', '.githubx/y', 'my_node_modules.md', 'node_modules.ts']

    expect(refuse(paths)).toBeNull()
  })

  it('refuseDiff refuses a diff that changes no file', () => {
    expect(refuse([])).toEqual({ code: 'no-change' })
    expect(refuse(['a.ts'], '', false)).toEqual({ code: 'no-change' })
  })

  it('refuseDiff refuses a protected path a later commit removed, before it says nothing changed', () => {
    expect(refuse(['.github/x.yml'], '', false)).toEqual({ code: 'protected-path', paths: ['.github/x.yml'] })
  })

  it.each([
    '.github/workflows/ci.yml',
    '.GitHub/workflows/ci.yml',
    '.github',
    'node_modules/a/index.js',
    'packages/app/node_modules/b',
    'Node_Modules',
  ])('refuseDiff refuses %s', (path) => {
    expect(refuse(['src/app.ts', path])).toEqual({ code: 'protected-path', paths: [path] })
  })

  it('refuseDiff reports only the first refused paths, so a committed node_modules stays readable', () => {
    const paths = Array.from({ length: 30 }, (_, index) => `node_modules/p${index}`)

    expect(refuse(paths)).toEqual({ code: 'protected-path', paths: paths.slice(0, 20) })
  })

  it('refuseDiff refuses a login in the patch or a path name, first and without repeating it', () => {
    expect(refuse(['a.ts'], `+key=${LOGIN}`)).toEqual({ code: 'login-in-diff' })
    expect(refuse([], `+key=${LOGIN}`)).toEqual({ code: 'login-in-diff' })
    const named = refuse([`node_modules/${LOGIN}`])
    expect(named).toEqual({ code: 'login-in-diff' })
    expect(JSON.stringify(named)).not.toContain(LOGIN)
  })
})
