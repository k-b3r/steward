import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import prettier from 'prettier'
import { codeShapeGraph, renderCodeShape } from './code-shape.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
export const codeShapePath = path.join(root, 'docs/book/code-shape.md')
const depcruiseBin = path.join(root, 'node_modules/dependency-cruiser/bin/dependency-cruiser.mjs')

function readModules() {
  const json = execFileSync(
    process.execPath,
    [
      depcruiseBin,
      'src',
      '--config',
      '.dependency-cruiser.cjs',
      '--output-type',
      'json',
      '--ts-pre-compilation-deps',
      '--exclude',
      '\\.test\\.ts$',
    ],
    { cwd: root, encoding: 'utf8' },
  )
  return JSON.parse(json).modules
}

export async function generateCodeShape() {
  const markdown = renderCodeShape(codeShapeGraph(readModules()))
  const config = await prettier.resolveConfig(codeShapePath)
  return prettier.format(markdown, { ...config, filepath: codeShapePath })
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  writeFileSync(codeShapePath, await generateCodeShape())
}
