import { readdirSync } from 'node:fs'

/**
 * ADR 0015 rule 3: every `.git` in the folder an agent could write, whatever its kind (folder, file, symlink)
 * and letter case. Any result fails the run before the host runs git. Symlinks are not followed.
 *
 * Names are read as bytes: decoded as text, a name that is not UTF-8 can open a look-alike folder instead of
 * itself. A folder that cannot be listed throws, because git can still open a `.git` inside it.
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
      if (!entry.isDirectory()) return []
      return walk(Buffer.concat([dir, Buffer.from('/'), entry.name]), `${prefix}${name}/`)
    })
  return walk(Buffer.from(folder), '')
}
