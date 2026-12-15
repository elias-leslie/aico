import { describe, expect, it } from 'vitest'
import { WebStore } from './db'

describe('expense receipt transaction', () => {
  it('tolerates malformed legacy invoice metadata and refuses to spend the balance twice', () => {
    const store = new WebStore(':memory:')
    try {
      store.saveOwnerBilling('expense-receipt:sample:one', {
        id: 'one',
        project_id: 'sample',
        amount_cents: 5000,
        received_on: '2026-12-01',
      })
      const invoice = {
        projectId: 'sample',
        clientJson: '{}',
        lineItemsJson: '[]',
        expensesJson: '[]',
        rangeStart: '2026-11-01',
        rangeEnd: '2026-11-30',
        subtotalCents: 0,
        totalMinutes: 0,
        issuedBy: 'owner',
        issuedAt: '2026-12-01T12:00:00Z',
      }
      store.createInvoice({ ...invoice, id: 'old', number: 'old', metaJson: '{' }, [])
      store.createInvoice(
        {
          ...invoice,
          id: 'first',
          number: 'first',
          metaJson: JSON.stringify({ expense_credit_cents: 3000 }),
          subtotalCents: 5000,
          totalCents: 2000,
          expenseCreditCents: 3000,
          expenseCreditThrough: '2026-12-01',
        },
        [],
      )
      expect(() =>
        store.createInvoice(
          {
            ...invoice,
            id: 'duplicate',
            number: 'duplicate',
            expenseCreditCents: 3000,
            expenseCreditThrough: '2026-12-01',
          },
          [],
        ),
      ).toThrow('Expense funds changed')
      expect(store.getInvoice('duplicate')).toBeNull()
    } finally {
      store.close()
    }
  })
  it('refuses to reuse funds when unreadable old metadata could hide an applied credit', () => {
    const store = new WebStore(':memory:')
    try {
      store.saveOwnerBilling('expense-receipt:sample:one', {
        id: 'one',
        project_id: 'sample',
        amount_cents: 5000,
        received_on: '2026-12-01',
      })
      const invoice = {
        projectId: 'sample',
        clientJson: '{}',
        lineItemsJson: '[]',
        expensesJson: '[]',
        rangeStart: '2026-11-01',
        rangeEnd: '2026-11-30',
        subtotalCents: 5000,
        totalMinutes: 0,
        issuedBy: 'owner',
        issuedAt: '2026-12-01T12:00:00Z',
      }
      store.createInvoice(
        { ...invoice, id: 'old', number: 'old', metaJson: '{', totalCents: 2000 },
        [],
      )
      expect(() =>
        store.createInvoice(
          {
            ...invoice,
            id: 'new',
            number: 'new',
            expenseCreditCents: 3000,
            expenseCreditThrough: '2026-12-01',
          },
          [],
        ),
      ).toThrow('unreadable payment details')
      expect(store.getInvoice('new')).toBeNull()
    } finally {
      store.close()
    }
  })
})
