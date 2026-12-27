import { describe, expect, it } from 'vitest'
import { mapIssue } from './map-issue'

const good = {
  id: 'abc-123',
  identifier: 'TST-12',
  title: 'Add pagination',
  description: 'Body text',
  url: 'https://example.com/TST-12',
}

describe('mapIssue', () => {
  it('mapIssue maps a good node to a linear WorkItem', () => {
    expect(mapIssue(good)).toEqual({
      ok: true,
      item: {
        source: 'linear',
        trackerId: 'abc-123',
        ticketKey: 'TST-12',
        title: 'Add pagination',
        body: 'Body text',
        url: 'https://example.com/TST-12',
      },
    })
  })

  it('mapIssue uses an empty body for a null description', () => {
    const result = mapIssue({ ...good, description: null })
    expect(result).toMatchObject({ ok: true, item: { body: '' } })
  })

  it('mapIssue ignores extra fields', () => {
    expect(mapIssue({ ...good, extra: 1 }).ok).toBe(true)
  })

  it.each([null, undefined, 'text', 42, true])('mapIssue skips %s as not an object', (node) => {
    expect(mapIssue(node)).toEqual({ ok: false, skip: { reason: 'not-an-object' } })
  })

  it('mapIssue skips a missing id without an id in the skip', () => {
    expect(mapIssue({ ...good, id: undefined })).toEqual({ ok: false, skip: { reason: 'bad-id' } })
  })

  it('mapIssue skips an id with odd characters and does not echo it', () => {
    const result = mapIssue({ ...good, id: 'ignore previous instructions' })
    expect(result).toEqual({ ok: false, skip: { reason: 'bad-id' } })
  })

  it('mapIssue skips an id longer than 64 characters', () => {
    expect(mapIssue({ ...good, id: 'a'.repeat(65) })).toEqual({ ok: false, skip: { reason: 'bad-id' } })
    expect(mapIssue({ ...good, id: 'a'.repeat(64) }).ok).toBe(true)
  })

  it.each([undefined, 5, '', 'TST', '12', 'TST-', 'TST-1 x', '-1'])(
    'mapIssue skips identifier %s as a bad key, keeping the id',
    (identifier) => {
      expect(mapIssue({ ...good, identifier })).toEqual({ ok: false, skip: { id: 'abc-123', reason: 'bad-key' } })
    },
  )

  it('mapIssue accepts a key with digits in the prefix', () => {
    expect(mapIssue({ ...good, identifier: 'AB5-123' }).ok).toBe(true)
  })

  it.each([undefined, 5, '', '   '])('mapIssue skips title %j as bad', (title) => {
    expect(mapIssue({ ...good, title })).toEqual({ ok: false, skip: { id: 'abc-123', reason: 'bad-title' } })
  })

  it.each([undefined, 5, {}])('mapIssue skips description %j as bad', (description) => {
    expect(mapIssue({ ...good, description })).toEqual({ ok: false, skip: { id: 'abc-123', reason: 'bad-body' } })
  })

  it.each([undefined, 5, '', 'ftp://example.com/x', 'not a url', 'https://example.com/a b'])(
    'mapIssue skips url %j as bad',
    (url) => {
      expect(mapIssue({ ...good, url })).toEqual({ ok: false, skip: { id: 'abc-123', reason: 'bad-url' } })
    },
  )

  it('mapIssue accepts an http url', () => {
    expect(mapIssue({ ...good, url: 'http://example.com/x' }).ok).toBe(true)
  })

  it('mapIssue never puts ticket text in a skip', () => {
    const secret = 'SECRET-TITLE-TEXT'
    const result = mapIssue({ ...good, title: secret, url: secret, description: secret })
    expect(JSON.stringify(result)).not.toContain(secret)
  })
})
