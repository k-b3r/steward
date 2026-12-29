import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { generateCodeShape } from './docs-shape.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const outputPath = path.join(root, 'docs/book/code-shape.md')

describe('code shape page', () => {
  it('matches the code, and names the command to regenerate it when stale', async () => {
    const expected = await generateCodeShape()
    const actual = readFileSync(outputPath, 'utf8')

    expect(actual, 'docs/book/code-shape.md is stale. Run `node scripts/docs-shape.mjs` to regenerate it.').toBe(
      expected,
    )
  }, 30_000)
})
