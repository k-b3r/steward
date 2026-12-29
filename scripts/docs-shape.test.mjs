import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { codeShapePath, generateCodeShape } from './docs-shape.mjs'

describe('code shape page', () => {
  it('matches the code, and names the command to regenerate it when stale', async () => {
    const expected = await generateCodeShape()
    const actual = readFileSync(codeShapePath, 'utf8')

    expect(actual, 'docs/book/code-shape.md is stale. Run `node scripts/docs-shape.mjs` to regenerate it.').toBe(
      expected,
    )
  }, 30_000)
})
