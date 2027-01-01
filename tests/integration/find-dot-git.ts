import { lstatSync, readdirSync } from 'node:fs'

/**
 * ADR 0015 rule 3: every `.git` in the folder an agent could write, whatever its kind (folder, file, symlink)
 * and letter case. Any result fails the run before the host runs git. Symlinks are not followed.
 *
 * Names are read as bytes: decoded as text, a name that is not UTF-8 can open a look-alike folder instead of
 * itself. Entry kinds come from lstat, so a dirent whose type is unknown (DT_UNKNOWN, common on NFS and FUSE)
 * is still walked. A path that cannot be stat'ed or listed throws, because git can still open a `.git` inside
 * it.
 *
 * The paths returned are for the message only: bytes that are not UTF-8 show as U+FFFD there.
 *
 * It lives beside its test until the runner module, its only caller, exists.
 */
export function findDotGit(folder: string): string[] {
  const walk = (dir: Buffer, prefix: string): string[] =>
    readdirSync(dir, { encoding: 'buffer', withFileTypes: true }).flatMap((entry) => {
      const name = entry.name.toString()
      if (name.toLowerCase() === '.git') return [prefix + name]
      const path = Buffer.concat([dir, Buffer.from('/'), entry.name])
      if (!lstatSync(path).isDirectory()) return []
      return walk(path, `${prefix}${name}/`)
    })
  return walk(Buffer.from(folder), '')
}
