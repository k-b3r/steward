import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { codeShapePath, generateCodeShape } from './docs-shape.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))

describe('code shape page', () => {
  it('matches the code, and names the command to regenerate it when stale', async () => {
    const expected = await generateCodeShape()
    const actual = readFileSync(codeShapePath, 'utf8')

    expect(actual, 'docs/book/code-shape.md is stale. Run `node scripts/docs-shape.mjs` to regenerate it.').toBe(
      expected,
    )
  }, 30_000)

  it('does not write the page when imported', () => {
    const script = `
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
fs.writeFileSync = () => {
  throw new Error('importing scripts/docs-shape.mjs wrote the page')
}
syncBuiltinESMExports()
await import('./scripts/docs-shape.mjs')
`

    expect(() => execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root })).not.toThrow()
  })
})
