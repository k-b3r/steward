import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import type * as Fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { findDotGit } from './find-dot-git'

// Some NFS and FUSE mounts report DT_UNKNOWN: every is*() on the dirent is false.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>()
  return {
    ...actual,
    readdirSync: (...args: unknown[]) => {
      const entries = (actual.readdirSync as (...args: unknown[]) => unknown[])(...args)
      return entries.map((entry) => {
        if (typeof entry !== 'object' || entry === null) return entry
        return Object.assign(Object.create(Object.getPrototypeOf(entry)), entry, {
          isBlockDevice: () => false,
          isCharacterDevice: () => false,
          isDirectory: () => false,
          isFIFO: () => false,
          isFile: () => false,
          isSocket: () => false,
          isSymbolicLink: () => false,
        })
      })
    },
  }
})

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('findDotGit', () => {
  it('finds a nested .git when readdir reports unknown entry types', () => {
    const root = mkdtempSync(join(tmpdir(), 'find-dot-git-'))
    roots.push(root)
    mkdirSync(join(root, 'a/b/.git'), { recursive: true })

    expect(findDotGit(root)).toEqual(['a/b/.git'])
  })
})
