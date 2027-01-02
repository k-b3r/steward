const ALNUM = /[a-z0-9]/
const DIGIT = /[0-9]/

/**
 * Does `text` (a branch name or PR title) name the ticket `key` (e.g. `TST-1`)?
 * Whole token, case-insensitive: the character before the key is not a letter or digit,
 * and the character after it is not a digit. So `TST-1` matches `feat/tst-1-fix` and
 * `TST-1: add x`, not `TST-12`, `TST-100` or `XTST-1`. `TST-1-2` counts as `TST-1`:
 * a false skip is safe, a false take is not. An empty key matches nothing.
 */
export function namesKey(text: string, key: string): boolean {
  if (key === '') return false
  const haystack = text.toLowerCase()
  const needle = key.toLowerCase()
  let from = 0
  for (;;) {
    const at = haystack.indexOf(needle, from)
    if (at === -1) return false
    const before = at === 0 ? '' : haystack.charAt(at - 1)
    const after = haystack.charAt(at + needle.length)
    if (!ALNUM.test(before) && !DIGIT.test(after)) return true
    from = at + 1
  }
}
