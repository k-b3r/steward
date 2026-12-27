import type { IssueSkip, MapResult, SkipReason } from './types'

const LINEAR_ID = /^[A-Za-z0-9-]{1,64}$/
const TICKET_KEY = /^[A-Za-z][A-Za-z0-9]*-[0-9]+$/

function skip(reason: SkipReason, id?: string): MapResult {
  const result: IssueSkip = id === undefined ? { reason } : { id, reason }
  return { ok: false, skip: result }
}

/**
 * Turn one untrusted Linear issue node into a WorkItem, or a typed skip.
 * Expected shape: `{ id, identifier, title, description, url }`. Extra fields are ignored.
 * Input rules, checked in this order:
 * - the node is an object and not null;
 * - `id` is a string of 1 to 64 characters, each in `[A-Za-z0-9-]`;
 * - `identifier` is a string matching `^[A-Za-z][A-Za-z0-9]*-[0-9]+$` (for example `TST-12`);
 * - `title` is a string that is not empty and not whitespace only;
 * - `description` is a string or null;
 * - `url` is a string that starts with `http://` or `https://`, followed by at least one
 *   character, and contains no whitespace.
 * A skip carries a fixed reason, and the id only when it matches the id rule. Ticket text
 * never goes into a skip.
 */
export function mapIssue(node: unknown): MapResult {
  if (typeof node !== 'object' || node === null) return skip('not-an-object')
  const { id, identifier, title, description, url } = node as Record<string, unknown>
  if (typeof id !== 'string' || !LINEAR_ID.test(id)) return skip('bad-id')
  if (typeof identifier !== 'string' || !TICKET_KEY.test(identifier)) return skip('bad-key', id)
  if (typeof title !== 'string' || title.trim() === '') return skip('bad-title', id)
  if (description !== null && typeof description !== 'string') return skip('bad-body', id)
  if (typeof url !== 'string' || !/^https?:\/\/\S+$/.test(url)) return skip('bad-url', id)
  return {
    ok: true,
    item: {
      source: 'linear',
      trackerId: id,
      ticketKey: identifier,
      title,
      body: description ?? '',
      url,
    },
  }
}
