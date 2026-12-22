import type { InvoiceSnapshot } from '@aico/time'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ownerLocalTime } from './billing-cycle'
import { WebStore } from './db'
import {
  closedReceiptTime,
  confirmRefreshDelivery,
  latestRefresh,
  paymentKey,
  refreshKey,
} from './retainer-refresh'

describe('verified refresh delivery', () => {
  const project = 'orchard'
  const id = 'original'
  const key = refreshKey(project, id)
  const at = Date.parse('2026-12-17T17:00:00Z')
  const recipient = { to: 'contact@example.org', approver: 'contact@example.org' }
  const request = {
    id,
    through: '2027-01-11',
    refresh: { cents: 300000, minutes: 1440 },
    requestedCents: 300000,
    rateCents: 12500,
    includedMinutes: 1440,
    usedMinutes: 75,
    remainingMinutes: 1365,
  }
  const sent = {
    ...recipient,
    project,
    at: at - 1000,
    status: 'unconfirmed',
    approvalRevision: 'unchanged',
    request,
    coverage: { first: 75 },
  }
  const invoice = {
    project_id: project,
    presentation: {
      cycle: { from: '2026-12-12', to: request.through, refresh: request.refresh },
    },
    retainer_summary: {
      prepaid: {},
      overage_rate_cents: 12500,
      available_minutes: 1440,
      used_minutes: 90,
      remaining_minutes: 1410,
      gift: { minutes: 60 },
    },
    line_items: [
      { entry_id: 'first', minutes: 60 },
      { entry_id: 'second', minutes: 30 },
    ],
  } as unknown as InvoiceSnapshot

  it('replaces coverage with the corrected gross time and preserves the approval and original work', () => {
    const store = new WebStore(':memory:', { hostName: 'test' })
    try {
      store.saveOwnerBilling('delivery:' + project, recipient)
      store.saveOwnerBilling(key, sent)
      const confirm = () => confirmRefreshDelivery(store, invoice, id, at)
      const confirmed = confirm()
      expect(confirmed).toEqual({
        ...request.refresh,
        id,
        at: sent.at,
        status: 'requested',
        remainingMinutes: 1410,
      })
      expect(latestRefresh(store, project)).toEqual(confirmed)
      const corrected = store.ownerBilling(key)!
      expect(JSON.parse(corrected)).toEqual({
        ...sent,
        status: 'sent',
        coverage: { first: 60, second: 30 },
        request: { ...request, usedMinutes: 90, remainingMinutes: 1410 },
        deliveryConfirmed: {
          at,
          previous: { usedMinutes: 75, remainingMinutes: 1365, coverage: sent.coverage },
        },
      })
      expect(confirm).toThrow()
      expect(store.ownerBilling(key)).toBe(corrected)
      expect(store.listOwnerBilling('sent:' + project + ':refresh')).toHaveLength(1)
      expect(store.ownerBilling(paymentKey(project, id))).toBeNull()
    } finally {
      store.close()
    }
  })

  it.each([0, 300000])('keeps the exact response if the contact already decided %i', (cents) => {
    const store = new WebStore(':memory:', { hostName: 'test' })
    try {
      store.saveOwnerBilling('delivery:' + project, recipient)
      const answered = { ...request, decision: { at: at - 1, cents } }
      store.saveOwnerBilling(key, { ...sent, request: answered })
      expect(confirmRefreshDelivery(store, invoice, id, at).status).toBe(
        cents ? 'approved' : 'declined',
      )
      expect(JSON.parse(store.ownerBilling(key)!)).toMatchObject({
        request: answered,
        coverage: { first: 60, second: 30 },
        status: 'sent',
      })
      expect(store.ownerBilling(paymentKey(project, id))).toBeNull()
    } finally {
      store.close()
    }
  })
  it('refuses changed terms or recipients, in-flight sends, receipts and stale requests', () => {
    const store = new WebStore(':memory:', { hostName: 'test' })
    try {
      const refuse = () => {
        const original = store.ownerBilling(key)
        expect(() => confirmRefreshDelivery(store, invoice, id, at)).toThrow()
        expect(store.ownerBilling(key)).toBe(original)
      }
      store.saveOwnerBilling(key, sent)
      store.saveOwnerBilling('delivery:' + project, { ...recipient, approver: 'other@example.org' })
      refuse()
      store.saveOwnerBilling('delivery:' + project, recipient)
      for (const change of [
        { status: 'sending' },
        { request: { ...request, through: '2027-02-11' } },
        { request: { ...request, refresh: { ...request.refresh, minutes: 1200 } } },
        { at: at + 1 },
      ]) {
        store.saveOwnerBilling(key, { ...sent, ...change })
        refuse()
      }
      store.saveOwnerBilling(key, sent)
      store.saveOwnerBilling(paymentKey(project, id), { paidAt: at })
      refuse()
      store.saveOwnerBilling(paymentKey(project, id), null)
      store.saveOwnerBilling(refreshKey(project, 'new'), {
        ...sent,
        at,
        request: { ...request, id: 'new' },
      })
      refuse()
    } finally {
      store.close()
    }
  })
})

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
