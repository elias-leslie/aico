import { buildInvoiceSnapshot, type InvoiceSnapshot } from '@aico/time'
import { PDFDocument, PDFPage } from 'pdf-lib'
import { expect, it, vi } from 'vitest'
import { billingPdf, type DocumentKind } from './billing-pdf'

function snapshot(minutes = 1335, waive = false, prepaid = false) {
  const invoice = buildInvoiceSnapshot({
    hubId: 'private-hub',
    seq: 7,
    project: { id: 'private-project', name: 'Harbor' },
    client: 'J. Jones',
    issuerEmail: 'private@example.org',
    publicSeries: 'HX',
    billingProfile: {
      payee: 'Robin Doe',
      business: 'Harbor Consulting',
      instructions: 'Pay by check.',
      terms: '',
      contact: '',
      prefix: 'H',
    },
    range: { start: '2028-05-05', end: '2028-06-11' },
    now: '2028-06-12T15:00:00Z',
    entries: [
      {
        id: 'private-entry',
        project_id: 'private-project',
        user_email: 'private@example.org',
        user_name: 'Private owner',
        started_at: '2028-05-05T12:00:00Z',
        ended_at: '2028-05-06T15:00:00Z',
        raw_minutes: minutes,
        billable_minutes: minutes,
        adjustment_min: 0,
        billable: true,
        status: 'approved',
        source: 'auto',
        source_ref: 'private-source',
        note: 'Private note',
        invoice_id: null,
      },
    ],
    rates: { default: 125 },
    ...(prepaid
      ? {
          prepaid: {
            receipts: [
              { paidAt: Date.parse('2028-05-05T12:00:00Z'), cents: 300000, minutes: 1440 },
            ],
            overageRateCents: 12500,
          },
        }
      : {}),
    retainer: {
      amountCents: 300000,
      retainerHours: 24,
      overageRateCents: 12500,
      billingMonths: ['2028-05'],
    },
    billOverage: !waive,
    recurringBillingMonths: { tools: ['2028-05'] },
    expenses: [
      { kind: 'recurring', id: 'tools', amountCents: 40000, description: 'Private vendor' },
    ],
    presentation: {
      cycle: {
        ...(prepaid ? { mode: 'replenishing' as const } : {}),
        from: '2028-05-12',
        workStart: '2028-05-05',
        to: '2028-06-11',
        next: '2028-06-12',
        nextEnd: '2028-07-11',
        due: '2028-06-26',
      },
      summary: '',
      appendix: false,
      work: { 'private-entry': { title: 'Signup', description: 'Published a signup form.' } },
    },
  })
  if (!invoice.ok || !invoice.invoice.presentation) throw new Error('Expected monthly invoice')
  return {
    ...invoice.invoice,
    presentation: {
      ...invoice.invoice.presentation,
      narrative: {
        progress: [
          'We opened in time for the 7 a.m. event. Both forms worked on phones.',
          'We tested maps.',
        ],
        invoice: ['We launched the site and tested the pilot.'],
        highlight: 'As of May 12, ten people signed up.',
      },
    },
  }
}

async function render(invoice: InvoiceSnapshot, kind: DocumentKind, provisional = false) {
  const draw = vi.spyOn(PDFPage.prototype, 'drawText')
  try {
    const pdf = await billingPdf(invoice, kind, '2028-05-15', provisional)
    const text = draw.mock.calls
      .map(([s]) => s)
      .join(' ')
      .replace(/\s+/g, ' ')
    const pages = (await PDFDocument.load(pdf)).getPageCount()
    expect(text).not.toMatch(/private/i)
    return { text, pages, pdf }
  } finally {
    draw.mockRestore()
  }
}

it('shows actual prepaid use, receipts and any extras without implying a renewal', async () => {
  const invoice = snapshot(1335, false, true)
  for (const kind of ['progress', 'draft', 'invoice'] as const) {
    const doc = await render(invoice, kind)
    expect(doc.pages).toBe(1)
    expect(doc.text).toContain('22h 15m of 24 hours')
    expect(doc.text).toContain('1h 45m')
    expect(doc.text).toContain('No payment requested')
    expect(doc.text).not.toMatch(/Next retainer|invoice|paid through|Pay by check|Pay to|\$400/i)
    if (kind === 'progress') expect(doc.text).toContain('Next statement')
    else expect(doc.text).toContain('$3,000.00 received this period.')
  }
  const extra = await render(snapshot(1455, false, true), 'invoice')
  expect(extra.text).toContain('15m extra this period')
  expect(extra.text).toContain('Total due $31.25')
  expect(extra.text).toContain('Pay by check')
})

it('shows expense payments as credits in the draft and issued charge table', async () => {
  const base = snapshot()
  const invoice = { ...base, expense_credit_cents: 12500, total_cents: base.total_cents - 12500 }
  for (const kind of ['draft', 'invoice'] as const) {
    const doc = await render(invoice, kind)
    expect(doc.text).toContain('Expense payment received')
    expect(doc.text).toContain('-$125.00')
    expect(doc.text).toContain('$3,275.00')
  }
})

it('uses the reviewed progress narrative and actual work dates, keeping all time and excluding charges', async () => {
  const doc = await render(snapshot(), 'progress', true)
  expect(doc.pages).toBe(1)
  for (const phrase of [
    'Work summary',
    'May 5, 2028',
    'May 15, 2028',
    '22h 15m',
    '1h 45m',
    'preliminary',
    'No payment requested',
    'ten people signed up',
    'We opened',
    'We tested maps.',
  ])
    expect(doc.text).toContain(phrase)
  expect(doc.text).not.toMatch(/Published a signup|We launched|3,400|Pay by check|is paid/)
})

it('shows the exact draft amount, both due dates and the shorter invoice copy', async () => {
  const invoice = snapshot(1455)
  const doc = await render(invoice, 'draft')
  expect(doc.pages).toBe(1)
  for (const phrase of [
    'Draft invoice',
    'Projected total',
    '$31.25',
    '$3,431.25',
    'Jun 12, 2028',
    'Jun 26, 2028',
    'We launched',
    'No payment requested',
  ])
    expect(doc.text).toContain(phrase)
  expect(doc.text).not.toMatch(/ten people signed up|We opened|Pay by check|Total due/)
  expect((await render(invoice, 'draft')).pdf).toEqual(doc.pdf)
})

it('keeps issued payment details and waived labor with older frozen deliverables', async () => {
  const invoice = snapshot(1455, true)
  const doc = await render(
    { ...invoice, presentation: { ...invoice.presentation, narrative: undefined } },
    'invoice',
  )
  for (const phrase of [
    'Published a signup form.',
    'Total due',
    'waived',
    'Pay by check.',
    '$3,400.00',
    'Jun 12, 2028',
  ])
    expect(doc.text).toContain(phrase)
  expect(doc.text).not.toMatch(/No payment requested|preliminary|Projected total|We opened/)
})

it('paginates long paragraphs and unbroken words without dropping final charges or client text', async () => {
  const invoice = snapshot()
  const narrative = {
    progress: [],
    invoice: [
      'Very long. ' + 'Work continued. '.repeat(500) + 'x'.repeat(150) + ' Last milestone.',
    ],
  }
  const doc = await render(
    { ...invoice, presentation: { ...invoice.presentation, narrative } },
    'invoice',
  )
  expect(doc.pages).toBeGreaterThan(1)
  expect(doc.text).toContain('Last milestone.')
  expect(doc.text).toContain('Total due')
  expect(doc.text).toContain('$3,400.00')
})

it('keeps two substantial progress paragraphs on one page without losing the closing outcome', async () => {
  const invoice = snapshot()
  const copy = invoice.presentation.narrative
  copy.highlight =
    'By noon on launch day, ten visitors and three community groups had signed up. All thirteen records were backed up.'
  copy.progress = [
    'We launched the new site ahead of the Sunday event. ' +
      'We tested the sign-up forms on phones and desktops, reviewed the results and improved the design. '.repeat(
        7,
      ),
    'We checked traffic, backups and service availability. ' +
      'We verified the listings, handled questions from the team and planned what to test next. '.repeat(
        10,
      ) +
      'The pilot is ready for team review.',
  ]
  const doc = await render(invoice, 'progress', true)
  expect(doc.text).toContain('The pilot is ready for team review.')
  expect(doc.pages).toBe(1)
})
