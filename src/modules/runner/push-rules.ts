/**
 * Does the text hold any login value? Steward refuses to push such a diff. Exact value, letter case included;
 * an empty login value is ignored, so an unset login never refuses every diff. Stops accidents only.
 */
export function diffHoldsLogin(diffText: string, logins: readonly string[]): boolean {
  return logins.some((login) => login !== '' && diffText.includes(login))
}
