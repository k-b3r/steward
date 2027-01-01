/**
 * Is `ticketKey` (e.g. `TST-12`) a ticket of the team `teamKey`? True when the whole prefix before
 * the dash equals `teamKey`, ignoring case: `TST` takes neither `TSTX-1` nor `XTST-1`. A key with no
 * dash, and an empty `teamKey`, match nothing.
 */
export function isTeamTicket(ticketKey: string, teamKey: string): boolean {
  const dash = ticketKey.indexOf('-')
  return dash > 0 && ticketKey.slice(0, dash).toLowerCase() === teamKey.toLowerCase()
}
