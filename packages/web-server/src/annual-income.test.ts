import { type BuildInvoiceInput, buildInvoiceSnapshot, type InvoiceSnapshot } from '@aico/time'
import { describe, expect, it } from 'vitest'
import { annualIncome, type BillingInvoice, type OwnerCost } from './annual-income'

const period = { year: 2026, today: '2026-06-30', reservePercent: 30, invoices: [], costs: [] }
const cost: OwnerCost & { project_id: string } = {
  id: 'private-cost-id',
  project_id: 'beta',
  incurred_on: period.today,
  description: 'Printing, "proofs"',
  amount_cents: 1_001,
}

function issue(seq: number, overrides: Partial<BuildInvoiceInput> = {}): InvoiceSnapshot {
  const result = buildInvoiceSnapshot({
    seq,
    hubId: 'sample',
    project: { id: 'alpha', name: 'Alpha' },
    client: 'Private client',
    range: { start: '2025-12-01', end: '2025-12-31' },
    now: '2025-12-31T23:59:59.999Z',
    issuerEmail: 'writer@example.invalid',
    entries: [],
    retainer: { amountCents: 2_500 },
    rates: { default: 125 },
    ...overrides,
  })
  if (!result.ok) throw new Error(result.error)
  return result.invoice
}

function paid(invoice: InvoiceSnapshot, paid_on = '2026-01-01') {
  const payment: Pick<BillingInvoice, 'status' | 'paid_on'> = { status: 'paid', paid_on }
  return { invoice, ...payment }
}

function monthlyInvoice(includedHours = 24) {
  return issue(1, {
    invoiceId: 'canonical-id',
    retainer: { amountCents: 300_000, retainerHours: includedHours },
    entries: [
      {
        id: 'time',
        project_id: 'alpha',
        user_email: 'writer@example.invalid',
        started_at: '2025-12-10T08:00:00Z',
        ended_at: '2025-12-10T17:30:00Z',
        raw_minutes: 570,
        billable_minutes: 570,
        adjustment_min: 0,
        billable: true,
        status: 'approved',
        source: 'manual',
        source_ref: null,
        note: 'Private time',
        invoice_id: null,
      },
    ],
    recurringExpenses: [
      { id: 'plan', description: 'Private plan', amountCents: 40_000, active: true },
    ],
    expenses: [
      {
        id: 'fare',
        projectId: 'alpha',
        userEmail: 'writer@example.invalid',
        incurredOn: '2025-12-15',
        description: 'Private fare',
        amountCents: 1_234,
        billable: true,
        status: 'approved',
        invoiceId: null,
        note: 'Private note',
        recurringTemplateId: 'old-template',
      },
    ],
    discounts: [{ id: 'credit', label: 'Credit', kind: 'fixed_cents', amount: 567, active: true }],
  })
}

describe('annualIncome', () => {
  it('reports an opening retainer and each refresh once on their actual receipt dates', () => {
    const advances = [
      { project_id: 'alpha', amount: 300000, date: '2026-01-12' },
      { project_id: 'alpha', amount: 300000, date: '2026-06-30', description: 'Retainer refresh' },
      { project_id: 'alpha', amount: 300000, date: '2026-07-01', description: 'Retainer refresh' },
    ]
    const { totals, csv } = annualIncome({ ...period, advances })
    expect(totals).toMatchObject({ service_cents: 600000, received_cents: 600000 })
    expect(csv).toContain('Opening retainer')
    expect(csv.match(/Retainer refresh/g)).toHaveLength(1)
    expect(csv).toContain('2026-06-30')
    expect(csv).not.toContain('2026-07-01')
  })

  it('keeps frozen charges before invoice discounts separate from actual costs', () => {
    const invoice = monthlyInvoice()
    expect(invoice.retainer_summary).toMatchObject({ used_minutes: 570, included_minutes: 1440 })
    const { totals, csv } = annualIncome({ ...period, invoices: [paid(invoice)], costs: [cost] })
    expect(totals).toEqual({
      service_cents: 300_000,
      subscription_cents: 40_000,
      reimbursement_cents: 1_234,
      discount_cents: 567,
      unclassified_cents: 0,
      received_cents: 340_667,
      cost_count: 1,
      cost_cents: 1_001,
      net_cents: 339_666,
      reserve_percent: 30,
      reserve_cents: 101_900,
      unknown_payments: 0,
      unsupported_invoices: 0,
    })
    expect(csv.split('\r\n').slice(0, 3)).toEqual([
      'type,project_id,invoice_number,display_number,invoice_id,issued_on,paid_on,incurred_on,services_usd,subscriptions_usd,reimbursements_usd,unclassified_usd,discount_usd,received_usd,cost_usd,description,note,tax_year,tax_payment_usd,reported_1099_usd',
      '"payment","alpha","SAMPLE-2025-001","2025-001","canonical-id","2025-12-31","2026-01-01",,3000.00,400.00,12.34,0.00,5.67,3406.67,,,,,,',
      '"cost","beta",,,,,,"2026-06-30",,,,,,,10.01,"Printing, ""proofs""",,,,',
    ])
    expect(csv).not.toMatch(/private|example\.invalid|reserve/i)
    expect(csv).toContain('Other costs may be missing')
    expect(csv).toContain('No deductions are assumed')
  })

  it('lists the stable number, visible number and canonical ID together without profile details', () => {
    const billingProfile = {
      prefix: 'PAPER',
      payee: 'Private payee',
      business: 'Private business',
      contact: 'Private contact',
      instructions: 'Private instructions',
      terms: 'Private terms',
    }
    const invoice = issue(7, { billingProfile, invoiceId: 'invoice-A' })
    const excluded = issue(8, { billingProfile, invoiceId: 'invoice-B', currency: 'EUR' })
    const { csv } = annualIncome({ ...period, invoices: [paid(invoice), paid(excluded)] })
    expect(csv).toContain('"payment","alpha","SAMPLE-2025-007","PAPER-2025-007","invoice-A"')
    expect(csv).toContain('"excluded","alpha","SAMPLE-2025-008","PAPER-2025-008","invoice-B"')
    expect(csv).not.toContain('Private')
  })

  it('includes billed overage once and never treats charges as costs', () => {
    const { totals } = annualIncome({ ...period, invoices: [paid(monthlyInvoice(9))] })
    expect(totals).toMatchObject({
      service_cents: 306_250,
      received_cents: 346_917,
      net_cents: 346_917,
      cost_cents: 0,
      cost_count: 0,
    })
  })

  it('uses payment and cost dates through today, counting unknown statuses across all years', () => {
    const data: Parameters<typeof annualIncome>[0] = {
      ...period,
      invoices: [
        paid(issue(1), '2025-12-31'),
        paid(issue(2)),
        paid(issue(3, { project: { id: 'beta', name: 'Beta' } }), period.today),
        paid(issue(4), '2026-07-01'),
        paid(issue(5), '2027-01-01'),
        { invoice: issue(6), status: 'unpaid', paid_on: null },
        { invoice: issue(7), status: 'unknown', paid_on: null },
        { invoice: issue(8, { now: '2026-06-01' }), status: 'unknown', paid_on: null },
      ],
      costs: [
        { ...cost, id: 'past', incurred_on: '2025-12-31', amount_cents: 3_000 },
        { ...cost, id: 'start', incurred_on: '2026-01-01', amount_cents: 1 },
        cost,
        { ...cost, id: 'future', incurred_on: '2026-07-01' },
      ],
    }
    const current = annualIncome(data)
    expect(current.totals).toMatchObject({
      received_cents: 5_000,
      cost_cents: 1_002,
      cost_count: 2,
      unknown_payments: 2,
    })
    expect(current.csv).toContain('"beta","SAMPLE-2025-003"')
    expect(current.csv).not.toMatch(/SAMPLE-2025-00[14-8]/)
    expect(current.csv).toContain('unknown payment status across all years (2)')
    const past = annualIncome({ ...data, year: 2025 })
    expect(past.totals).toMatchObject({
      received_cents: 2_500,
      cost_cents: 3_000,
      net_cents: -500,
      cost_count: 1,
      unknown_payments: 2,
      reserve_cents: 0,
    })
    expect(past.csv).toContain('2025-01-01 through 2025-12-31')
  })

  it('keeps missing, partial or contradictory expense detail unclassified', () => {
    const invoice = monthlyInvoice()
    const [subscription, oneOff] = invoice.expense_lines
    for (const [expense_lines, subscription_cents, reimbursement_cents, unclassified_cents] of [
      [[], 0, 0, 41_234],
      [[subscription], 40_000, 0, 1_234],
      [[oneOff], 0, 1_234, 40_000],
      [[subscription, oneOff, oneOff], 0, 0, 41_234],
    ] as const) {
      const { totals, csv } = annualIncome({
        ...period,
        invoices: [paid({ ...invoice, expense_lines })],
      })
      expect(csv).toContain('The invoice details do not explain all charges.')
      expect(totals).toMatchObject({
        service_cents: 300_000,
        discount_cents: 567,
        received_cents: 340_667,
        subscription_cents,
        reimbursement_cents,
        unclassified_cents,
      })
    }
  })

  it('preserves receipts when the gross split or the discount cannot be reconciled', () => {
    const invoice = monthlyInvoice()
    for (const [change, gross, discount] of [
      [{ labor_cents: 1 }, 341_234, 567],
      [{ discount_cents: -1 }, 340_667, 0],
      [{ subtotal_cents: 0 }, 340_667, 0],
    ] as const) {
      const { totals } = annualIncome({ ...period, invoices: [paid({ ...invoice, ...change })] })
      expect(totals).toMatchObject({
        received_cents: 340_667,
        service_cents: 0,
        subscription_cents: 0,
        reimbursement_cents: 0,
        unclassified_cents: gross,
        discount_cents: discount,
      })
    }
  })

  it('discloses unsupported receipts in the period without mixing them into USD', () => {
    const { totals, csv } = annualIncome({
      ...period,
      invoices: [
        paid(issue(1, { currency: 'EUR' })),
        paid({ ...issue(2), total_cents: 10.5 }),
        paid(issue(3, { currency: 'EUR' }), '2025-12-31'),
        paid(issue(4)),
      ],
    })
    expect(totals).toMatchObject({
      unsupported_invoices: 2,
      received_cents: 2_500,
      service_cents: 2_500,
    })
    expect(csv).toContain('"excluded","alpha","SAMPLE-2025-001"')
    expect(csv).toContain('Unsupported or missing currency')
    expect(csv).toContain('Invalid invoice total')
    expect(csv).toContain('unsupported invoices for this period (2)')
    expect(csv).not.toContain('SAMPLE-2025-003')
  })

  it('rounds the reserve once on total positive net and keeps exact decimal cents', () => {
    const data = { ...period, invoices: [paid(issue(1)), paid(issue(2))] }
    expect(annualIncome({ ...data, reservePercent: 0.29 }).totals.reserve_cents).toBe(15)
    const penny = { ...cost, amount_cents: 1 }
    const { totals, csv } = annualIncome({ ...data, costs: [penny], reservePercent: 100 })
    expect(totals.reserve_cents).toBe(4_999)
    expect(csv).toContain(',0.01,')
    expect(annualIncome({ ...data, reservePercent: 0 }).totals.reserve_cents).toBe(0)
  })

  it('exports the last safe cent exactly and refuses an imprecise aggregate', () => {
    const large = issue(1, { retainer: { amountCents: Number.MAX_SAFE_INTEGER } })
    const { totals, csv } = annualIncome({
      ...period,
      invoices: [paid(large)],
      reservePercent: 33.33,
    })
    expect(totals.reserve_cents).toBe(3_002_099_511_605_172)
    expect(csv).toContain(',90071992547409.91,')
    expect(() => annualIncome({ ...period, invoices: [paid(large), paid(issue(2))] })).toThrow(
      RangeError,
    )
  })

  it('guards every text column against formulas and keeps quotes and newlines in one cell', () => {
    const invoice = {
      ...issue(1),
      number: '+1',
      project_id: ' -1',
      display_number: '＝1',
      id: '\uFEFF@id',
    }
    const { csv } = annualIncome({
      ...period,
      invoices: [paid(invoice)],
      costs: [{ ...cost, project_id: '\u200b@beta', description: '\t="one",\r\n"two"' }],
    })
    expect(csv).toContain('"payment","\' -1","\'+1","\'＝1","\'\uFEFF@id"')
    expect(csv).toContain('"cost","\'\u200b@beta"')
    expect(csv).toContain('"\' =""one"", ""two"""')
    expect(csv).not.toMatch(/Private|\t/)
    expect(csv.trimEnd().split(/\r\n|\r|\n/)).toHaveLength(6)
  })
})
