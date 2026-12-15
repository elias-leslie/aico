import type { InvoiceSnapshot } from '@aico/time'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ownerLocalTime } from './billing-cycle'
import { closedReceiptTime } from './retainer-refresh'

describe('owner receipt time', () => {
  afterEach(() => vi.unstubAllEnvs())
  it('interprets owner-local time on a UTC server and rejects skipped and repeated minutes', () => {
    vi.stubEnv('TZ', 'America/New_York')
    expect(ownerLocalTime('2026-12-17T09:00')).toBe(Date.parse('2026-12-17T14:00:00Z'))
    expect(() => ownerLocalTime('2026-03-08T02:30')).toThrow()
    expect(() => ownerLocalTime('2026-11-01T01:30')).toThrow()
    expect(() => ownerLocalTime('2026-02-30T09:00')).toThrow()
  })
  it('protects the entire last local day of a closed period', () => {
    vi.stubEnv('TZ', 'America/New_York')
    const invoice = { range_end: '2026-12-14' } as InvoiceSnapshot
    expect(closedReceiptTime(invoice, Date.parse('2026-12-14T20:00:00Z'))).toBe(true)
    expect(closedReceiptTime(invoice, Date.parse('2026-12-15T05:00:00Z'))).toBe(false)
  })
})
