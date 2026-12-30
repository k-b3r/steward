import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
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

  it('runs as a script when reached through a symlink', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'docs-shape-'))
    try {
      symlinkSync(root, path.join(dir, 'link'))
      const script = path.join(dir, 'link/scripts/docs-shape.mjs')
      const probe = `
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
fs.writeFileSync = () => process.stdout.write('wrote')
syncBuiltinESMExports()
process.argv[1] = ${JSON.stringify(script)}
await import('./scripts/docs-shape.mjs')
`
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', probe], { cwd: root })
      expect(out.toString()).toBe('wrote')
    } finally {
      rmSync(path.join(dir, 'link'))
    }
  }, 30_000)
})
