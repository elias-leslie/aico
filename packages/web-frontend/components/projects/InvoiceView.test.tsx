import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { InvoiceSnapshot } from '@/lib/api/time'
import { InvoiceView } from './InvoiceView'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const allowance = {
  label: 'Monthly retainer',
  amount_cents: 300_000,
  includes_hours: true,
  rollover: false,
  included_minutes: 1440,
  carryover_minutes: 0,
  available_minutes: 1440,
  used_minutes: 570,
  remaining_minutes: 870,
  expired_minutes: 870,
  overage_minutes: 0,
  overage_rate_cents: 12_500,
  overage_cents: 0,
  overage_waived: false,
  waived_overage_cents: 0,
}

const presentation = {
  summary: 'Customers can now book and pay from a phone.',
  appendix: false,
  deliverables: [
    {
      title: 'Booking calendar',
      description: 'Added live availability.',
      minutes: 270,
      amount_cents: 0,
      details: [
        {
          date: '2026-11-03',
          description: 'Added a date picker.',
          minutes: 135,
        },
        {
          date: '2026-11-04',
          work_range: { from: '2026-11-02', to: '2026-11-04' },
          description: 'Blocked reserved dates.',
          minutes: 135,
        },
      ],
    },
    {
      title: 'Payments',
      description: 'Added card payments.',
      minutes: 210,
      amount_cents: 0,
      details: [
        { date: '2026-11-05', description: 'Tested checkout.', minutes: 210 },
      ],
    },
    {
      title: 'Receipts',
      description: 'Added booking confirmations.',
      minutes: 90,
      amount_cents: 0,
      details: [
        {
          date: '2026-11-06',
          description: 'Updated receipt layout.',
          minutes: 90,
        },
      ],
    },
  ],
}

const profile = {
  payee: 'Jamie Smith',
  business: 'Harbor Design',
  contact: 'billing@harbor.test',
  instructions: 'Use the invoice number as the payment reference.',
  terms: 'Net 30',
  prefix: 'HD',
}

const invoice: InvoiceSnapshot = {
  schema_version: 1,
  id: 'private/invoice',
  number: 'PRIVATE-HUB-2026-014',
  hub_id: 'private-hub',
  project_id: 'private-code',
  project_name: 'Private project',
  issued_by: 'Private issuer',
  issued_at: '2026-12-01T01:00:00Z',
  range_start: '2026-11-01',
  range_end: '2026-11-30T23:59:59Z',
  client: {
    name: 'Cedar Lodge',
    email: 'client@example.test',
    address: 'Private address',
    notes: 'Private client note',
  },
  role_title: 'Product engineer',
  presentation,
  by_person: [
    {
      user_name: 'Private contributor',
      user_email: 'person@example.test',
      rate_cents: 12_500,
      entry_count: 1,
      minutes: 570,
      subtotal_cents: 0,
    },
  ],
  line_items: [
    {
      entry_id: 'private-entry',
      date: '2026-11-03',
      started_at: '2026-11-03T09:00:00Z',
      ended_at: '2026-11-03T18:30:00Z',
      user_email: 'person@example.test',
      user_name: 'Private contributor',
      source: 'agent',
      note: 'Private work log',
      raw_minutes: 570,
      billable_minutes: 570,
      adjustment_min: 0,
      minutes: 570,
      rate_cents: 12_500,
      amount_cents: 0,
      included_in_retainer: true,
    },
  ],
  watermarks_checked: { 'peer@example.test': '2026-12-01T00:00:00Z' },
  retainer_line: allowance,
  retainer_summary: allowance,
  expense_lines: [
    {
      id: 'private-expense',
      kind: 'recurring',
      date: null,
      description: 'Hosting subscription',
      category: 'Private category',
      note: 'Private expense note',
      amount_cents: 40_000,
      expense_id: null,
      recurring_template_id: 'private-template',
      user_email: 'person@example.test',
      user_name: 'Private contributor',
    },
  ],
  total_minutes: 570,
  retainer_cents: 300_000,
  expenses_cents: 40_000,
  labor_cents: 0,
  subtotal_cents: 340_000,
  total_cents: 340_000,
  currency: 'USD',
}

function clientDocument() {
  const article = screen.getByRole('article')
  // Check attributes as well as visible text, including any appendix.
  expect(article.outerHTML).not.toMatch(
    /private|@example|agent|sync|watermark|records checked|snapshot/i,
  )
  expect(article.querySelector('a,button,details')).toBeNull()
  return article
}

describe('InvoiceView', () => {
  it('shows full-period outcomes, complimentary time, receipts and credit separately from charges', () => {
    const cycle = {
      from: '2026-11-12',
      to: '2026-12-11',
      next: '2026-12-12',
      nextEnd: '2027-01-11',
      due: '2026-12-26',
      payments: [
        { date: '2026-11-12', opening: true, cents: 300000, minutes: 1440 },
        { date: '2026-11-28', cents: 300000, minutes: 1440 },
      ],
      expensePayments: [{ date: '2026-12-03', cents: 39901 }],
      expenseCreditBefore: 100,
      includedWorkspace: '29 project sessions on 11 days.',
    }
    render(
      <InvoiceView
        invoice={{
          ...invoice,
          presentation: {
            ...presentation,
            cycle,
            narrative: {
              progress: ['Progress only'],
              invoice: ['Prior narrative'],
            },
            outcomes: [
              {
                title: 'Bookings',
                description: 'Simplified checkout.',
                minutes: 570,
              },
            ],
            update: {
              minutes: 90,
              work: [
                { title: 'Refresh only', description: 'Update', minutes: 90 },
              ],
            },
          },
          retainer_line: null,
          retainer_cents: 0,
          retainer_summary: {
            ...allowance,
            prepaid: {
              paid_cents: 600000,
              received_cents: 600000,
              purchased_minutes: 2880,
              consumed_minutes: 450,
            },
            available_minutes: 2880,
            remaining_minutes: 2430,
            gift: {
              label: 'Holiday gift',
              minutes: 120,
              value_cents: 25000,
              before_overage_minutes: 90,
            },
          },
          expense_credit_cents: 40000,
          subtotal_cents: 40000,
          total_cents: 0,
        }}
      />,
    )
    const doc = clientDocument()
    expect(doc).toHaveTextContent(
      /Aico managed workspace · Included.*29 project sessions on 11 days\..*\$0\.00/,
    )
    expect(doc).toHaveTextContent(/Bookings.*Simplified checkout.*9h 30m/)
    expect(doc).not.toHaveTextContent(
      /Refresh only|Progress only|Prior narrative|Additional labor|Retainer due|Booking calendar/,
    )
    expect(doc).toHaveTextContent(
      /Initial payment.*\+ 24h.*Nov 28, 2026.*Refresh paid.*\+ 24h/,
    )
    expect(doc).toHaveTextContent(
      /Holiday gift · 2h.*\$250.00.*no charge.*\$0.00/,
    )
    expect(doc).toHaveTextContent(
      /Prepaid time used.*7h 30m.*Carrying forward.*40h 30m/,
    )
    expect(doc).toHaveTextContent(
      /Expense payment received.*−\$399.01.*Expense credit carrying forward.*\$0.01.*Total.*\$0.00/,
    )
    expect(doc).toHaveTextContent('No payment due.')
  })
  it('shows an expense payment separately from discounts on issued and draft invoices', () => {
    const credited = {
      ...invoice,
      expense_credit_cents: 12_500,
      total_cents: 327_500,
    }
    const view = render(<InvoiceView invoice={credited} />)
    expect(clientDocument()).toHaveTextContent(
      /Subtotal.*\$3,400.00.*Expense payment received.*−\$125.00.*Total.*\$3,275.00/,
    )
    view.rerender(
      <InvoiceView
        invoice={{ ...credited, total_cents: undefined }}
        isPreview
      />,
    )
    expect(clientDocument()).toHaveTextContent(
      /Expense payment received.*−\$125.00.*\$3,275.00/,
    )
  })
  it.each([0, 14500])(
    'shows payments received separately from %i cents currently due, without a renewal',
    (expenses) => {
      const cycle = {
        from: '2026-11-12',
        to: '2026-12-11',
        next: '2026-12-12',
        nextEnd: '2027-01-11',
        due: '2026-12-26',
      }
      render(
        <InvoiceView
          invoice={{
            ...invoice,
            presentation: { ...presentation, cycle },
            billing_profile: profile,
            retainer_line: null,
            retainer_cents: 0,
            retainer_summary: {
              ...allowance,
              prepaid: {
                paid_cents: 600000,
                received_cents: 300000,
                purchased_minutes: 2880,
                consumed_minutes: 2010,
              },
              amount_cents: 0,
            },
            expense_lines: [],
            expenses_cents: expenses,
            subtotal_cents: expenses,
            total_cents: expenses,
          }}
          isPreview
        />,
      )
      const doc = clientDocument()
      expect(doc).toHaveAccessibleName('Draft statement')
      expect(doc).toHaveTextContent(
        /9h 30m worked this period.*14h 30m prepaid time remaining.*\$3,000.00 received this period for 24h/,
      )
      expect(doc).not.toHaveTextContent(/Next retainer|Retainer due|3,400/)
      if (expenses) {
        expect(doc).toHaveTextContent(
          /Total \(USD\).*\$145.00.*Charges due Dec 26, 2026/,
        )
      } else {
        expect(doc).toHaveTextContent('No payment due.')
        expect(doc).not.toHaveTextContent(/Pay to|Net 30/)
      }
    },
  )
  it('shows one work period, the remaining hours and only the charges due in the print preview', () => {
    const cycle = {
      from: '2026-11-12',
      to: '2026-12-11',
      next: '2026-12-12',
      nextEnd: '2027-01-11',
      due: '2026-12-26',
      workStart: '2026-11-07',
    }
    render(
      <InvoiceView
        invoice={{ ...invoice, presentation: { ...presentation, cycle } }}
        isPreview
      />,
    )
    const doc = clientDocument()
    expect(doc).not.toHaveTextContent(
      /Opening retainer|before the first|6h 45m|Nov 12, 2026/,
    )
    expect(doc).toHaveTextContent(/Work period.*Nov 7, 2026.*Dec 11, 2026/)
    expect(doc).toHaveTextContent(
      /9h 30m recorded.*24h included.*14h 30m remaining/,
    )
    expect(doc).toHaveTextContent(/Additional labor.*\$0.00/)
    expect(doc).toHaveTextContent(/Next retainer.*Dec 12, 2026.*Jan 11, 2027/)
    expect(doc).toHaveTextContent(/Project tools and expenses.*\$400.00/)
    expect(doc).toHaveTextContent(/Total \(USD\).*\$3,400.00/)
    expect(doc).not.toHaveTextContent('Hosting subscription')
    expect(within(doc).getByRole('table')).not.toHaveTextContent('4h 30m')
  })

  it('prints reviewed invoice paragraphs instead of legacy groups or private progress text', () => {
    render(
      <InvoiceView
        invoice={{
          ...invoice,
          presentation: {
            ...presentation,
            cycle: {
              from: '2026-11-12',
              to: '2026-12-11',
              next: '2026-12-12',
              nextEnd: '2027-01-11',
              due: '2026-12-26',
            },
            narrative: {
              progress: ['Progress only'],
              invoice: [
                'Viewers can book from a phone.',
                'We tested card payments.',
              ],
            },
          },
        }}
        isPreview
      />,
    )
    const doc = clientDocument()
    expect(doc).toHaveTextContent('Viewers can book from a phone.')
    expect(doc).toHaveTextContent('We tested card payments.')
    expect(doc).not.toHaveTextContent(
      /Progress only|Booking calendar|Customers can now/,
    )
    expect(doc).toHaveTextContent('9h 30m recorded')
  })

  it('prints every monthly description including monitoring and shows extra hours', () => {
    const cycle = {
      from: '2026-11-12',
      to: '2026-12-11',
      next: '2026-12-12',
      nextEnd: '2027-01-11',
      due: '2026-12-26',
    }
    const deliverables = Array.from({ length: 8 }, (_, i) => ({
      title: i === 7 ? 'Website monitoring' : 'Work ' + i,
      description:
        i === 7 ? 'Checked traffic and backups.' : 'Checked the directory.',
      minutes: i === 7 ? 195 : 180,
      amount_cents: 0,
      details: [],
    }))
    render(
      <InvoiceView
        isPreview
        invoice={{
          ...invoice,
          total_minutes: 1455,
          retainer_summary: {
            ...allowance,
            remaining_minutes: 0,
            overage_minutes: 15,
            used_minutes: 1440,
          },
          presentation: { ...presentation, deliverables, cycle },
        }}
      />,
    )
    const doc = clientDocument()
    const table = within(doc).getByRole('table', { name: 'Work summary' })
    expect(table).toHaveTextContent('Checked traffic and backups.')
    expect(within(table).getAllByRole('row')).toHaveLength(9)
    expect(doc).toHaveTextContent(/24h 15m recorded.*24h included.*15m extra/)
  })

  it('prints the frozen billing details and public number, including the number on the appendix', () => {
    const issued = {
      ...invoice,
      presentation: { ...presentation, appendix: true },
      billing_profile: { ...profile, private_note: 'Private accounting note' },
      display_number: 'HD-AB12-2026-014',
      project_name: 'Cedar Lodge',
      client_name_confirmed: true,
      payment_status: 'Paid in full',
      reserve_cents: 12345,
      cost_cents: 6789,
    }
    render(<InvoiceView invoice={issued} />)
    const doc = clientDocument()
    expect(doc).toHaveAccessibleName('Invoice HD-AB12-2026-014')
    expect(doc).toHaveTextContent(/Bill to Cedar Lodge/)
    expect(doc).toHaveTextContent(profile.business)
    expect(doc).toHaveTextContent(profile.contact)
    expect(doc).toHaveTextContent('Product engineer')
    expect(doc).toHaveTextContent(/Total \(USD\).*\$3,400.00/)
    expect(doc).toHaveTextContent(/Pay to Jamie Smith/)
    expect(doc).toHaveTextContent(profile.terms)
    expect(doc).toHaveTextContent(profile.instructions)
    expect(doc.outerHTML).not.toMatch(/Paid in full|12345|123\.45|6789|67\.89/)
    const appendix = within(doc).getByRole('region', { name: /appendix/i })
    expect(appendix).toHaveTextContent('Invoice HD-AB12-2026-014 · Cedar Lodge')
    expect(appendix).not.toHaveTextContent(profile.instructions)
  })

  it('previews the public payment details without a provisional number on either page', () => {
    render(
      <InvoiceView
        invoice={{
          ...invoice,
          presentation: { ...presentation, appendix: true },
          billing_profile: { ...profile, business: '', contact: '', terms: '' },
          display_number: 'HD-AB12-2026-014',
        }}
        isPreview
      />,
    )
    const doc = clientDocument()
    expect(doc).toHaveAccessibleName('Draft invoice')
    expect(doc).toHaveTextContent(profile.payee)
    expect(doc).toHaveTextContent(profile.instructions)
    expect(doc.outerHTML).not.toMatch(/HD-AB12|2026-014|Contact|Terms|From/)
  })

  it('omits blank profile fields and never prints a canonical number as a public label', () => {
    render(
      <InvoiceView
        invoice={{
          ...invoice,
          display_number: invoice.number,
          billing_profile: {
            payee: '',
            business: '',
            contact: '',
            terms: '',
            instructions: '',
            prefix: '',
          },
        }}
      />,
    )
    const doc = clientDocument()
    expect(doc).toHaveAccessibleName('Invoice 2026-014')
    expect(doc).not.toHaveTextContent(
      /Pay to|From|Contact|Terms|Payment instructions/,
    )
  })

  it('prints the draft directly, with the reviewed work and no invoice number or appendix', () => {
    const print = vi.fn()
    vi.stubGlobal('print', print)
    const { container } = render(
      <InvoiceView invoice={invoice} isPreview showStandaloneLink />,
    )
    const doc = clientDocument()
    expect(doc).toHaveTextContent(/Draft date\s*Dec 1, 2026/)
    expect(doc).toHaveTextContent(/Nov 1, 2026.*Nov 30, 2026/)
    expect(container.innerHTML).not.toContain('2026-014')
    expect(screen.queryByRole('link')).toBeNull()
    expect(doc).toHaveTextContent('Cedar Lodge')
    expect(doc).toHaveTextContent('Product engineer')
    expect(doc).toHaveTextContent(presentation.summary)
    expect(doc).toHaveTextContent(/Booking calendar.*live availability.*4h 30m/)
    expect(doc).toHaveTextContent(/Payments.*3h 30m.*Receipts.*1h 30m/)
    expect(doc).not.toHaveTextContent(/appendix|date picker/i)
    expect(doc).toHaveTextContent(
      /9h 30m of 24h used.*14h 30m remaining.*No rollover/,
    )
    expect(doc).toHaveTextContent(
      /Monthly retainer.*\$3,000.00.*Hosting subscription.*\$400.00/,
    )
    expect(doc).toHaveTextContent(/Total \(USD\).*\$3,400.00/)
    fireEvent.click(
      screen.getByRole('button', { name: 'Print draft / Save PDF' }),
    )
    expect(print).toHaveBeenCalledTimes(1)
  })

  it('uses the public suffix and only the reviewed details on the optional appendix', () => {
    render(
      <InvoiceView
        invoice={{
          ...invoice,
          presentation: { ...presentation, appendix: true },
        }}
        showStandaloneLink
      />,
    )
    const doc = clientDocument()
    expect(doc).toHaveTextContent('2026-014')
    expect(doc).toHaveTextContent(/Issued\s*Dec 1, 2026/)
    const appendix = within(doc).getByRole('region', { name: /appendix/i })
    expect(appendix).toHaveTextContent(
      /Booking calendar.*Nov 3, 2026.*Added a date picker.*2h 15m/,
    )
    expect(appendix).toHaveTextContent(/Nov 2–4, 2026.*Blocked reserved dates/)
    expect(appendix).toHaveTextContent('Updated receipt layout.')
    expect(
      screen.getByRole('link', { name: 'Printable page' }),
    ).toHaveAttribute('href', '/invoices?id=private%2Finvoice')
  })

  it('omits unreviewed legacy text while preserving hours, charges and discounts', () => {
    render(
      <InvoiceView
        invoice={{
          ...invoice,
          number: 'private-unknown',
          presentation: undefined,
          client: { name: invoice.project_name },
          role_title: 'Private role',
          retainer_line: { ...allowance, label: 'Private plan' },
          retainer_summary: { ...allowance, label: 'Private plan' },
          expense_lines: [
            {
              ...invoice.expense_lines![0],
              description: 'Private subscription',
            },
          ],
          discount_lines: [
            {
              id: 'private-id',
              label: 'Private deal',
              kind: 'percent',
              amount: 10,
              discount_cents: 34_000,
            },
          ],
          discount_cents: 34_000,
          total_cents: undefined,
        }}
      />,
    )
    const doc = clientDocument()
    expect(doc).toHaveTextContent(
      /9h 30m.*Retainer.*\$3,000.00.*Subscription.*\$400.00/,
    )
    expect(doc).toHaveTextContent(/Discount.*10%.*−\$340.00.*\$3,060.00/)
  })

  it('omits a project name used as a client fallback on both pages', () => {
    render(
      <InvoiceView
        invoice={{
          ...invoice,
          client: { name: invoice.project_name.toUpperCase() },
          presentation: { ...presentation, appendix: true },
        }}
      />,
    )
    expect(clientDocument()).not.toHaveTextContent('Bill to')
  })

  it('keeps the internal project ID off the invoice even with a confirmed client', () => {
    render(
      <InvoiceView
        invoice={{
          ...invoice,
          client: { name: invoice.project_id },
          client_name_confirmed: true,
        }}
      />,
    )
    expect(clientDocument()).not.toHaveTextContent('Bill to')
  })

  it('keeps carried hours and the remaining balance distinct', () => {
    render(
      <InvoiceView
        invoice={{
          ...invoice,
          retainer_summary: {
            ...allowance,
            rollover: true,
            carryover_minutes: 120,
            available_minutes: 1560,
            remaining_minutes: 990,
            expired_minutes: 0,
          },
        }}
      />,
    )
    const doc = clientDocument()
    expect(doc).toHaveTextContent('9h 30m of 26h used')
    expect(doc).toHaveTextContent('2h carried over')
    expect(doc).toHaveTextContent(/16h 30m remaining.*roll over/i)
  })

  it('fits extra groups into the overview without losing time, cents or appendix rows', () => {
    const deliverables = [
      'Bookings',
      'Cart',
      'Payments',
      'Receipts',
      'Search',
      'Maps',
      'Directions',
    ].map((title) => ({
      title,
      description: '',
      minutes: 44,
      amount_cents: 7338,
      details: [
        { date: '2026-11-03', description: 'Checked on mobile.', minutes: 22 },
        { date: '2026-11-03', description: 'Checked on mobile.', minutes: 22 },
      ],
    }))
    render(
      <InvoiceView
        invoice={{
          ...invoice,
          presentation: {
            summary: 'Improved the mobile store.',
            appendix: true,
            deliverables,
          },
          retainer_line: null,
          retainer_summary: null,
          retainer_cents: 0,
          expense_lines: [],
          expenses_cents: 0,
          total_minutes: 308,
          labor_cents: 51_366,
          subtotal_cents: 51_366,
          total_cents: 51_366,
        }}
        isPreview
      />,
    )
    const doc = clientDocument()
    const work = within(doc).getByRole('table', { name: 'Work completed' })
    expect(work.querySelectorAll('tbody tr')).toHaveLength(6)
    expect(work).toHaveTextContent(/Maps · Directions.*1h 28m.*\$146.76/)
    expect(doc).toHaveTextContent(/Hourly work.*5h 08m.*\$513.66/)
    const appendix = within(doc).getByRole('region', { name: /appendix/i })
    expect(appendix).toHaveTextContent('Draft invoice')
    expect(appendix).not.toHaveTextContent('2026-014')
    expect(within(appendix).getAllByText('Checked on mobile.')).toHaveLength(14)
  })

  it('keeps hourly discounts separate from credits on the invoice', () => {
    render(
      <InvoiceView
        invoice={{
          ...invoice,
          rate_breakdown: {
            role_title: 'Private old role',
            base_rate_cents: 15_000,
            effective_rate_cents: 12_500,
            rate_discounts: [
              {
                id: 'private-rate',
                label: 'Partner rate',
                amount_cents: 2_500,
              },
            ],
          },
          discount_lines: [
            {
              id: 'private-credit',
              label: 'Service credit',
              kind: 'fixed_cents',
              amount: 7500,
              discount_cents: 7500,
            },
          ],
          discount_cents: 7500,
          total_cents: 332_500,
        }}
      />,
    )
    const doc = clientDocument()
    expect(doc).toHaveTextContent(
      /Partner rate −\$25.00\/h.*After discounts \$125.00\/h/,
    )
    expect(doc).toHaveTextContent(
      /Subtotal.*\$3,400.00.*Service credit.*−\$75.00.*\$3,325.00/,
    )
  })

  it.each([false, true])(
    'shows overage once, including when waived (%s)',
    (waived) => {
      const charge = waived ? 0 : 18_750
      render(
        <InvoiceView
          invoice={{
            ...invoice,
            retainer_summary: {
              ...allowance,
              included_minutes: 480,
              available_minutes: 480,
              remaining_minutes: 0,
              expired_minutes: 0,
              overage_minutes: 90,
              overage_waived: waived,
              overage_cents: charge,
              waived_overage_cents: waived ? 18_750 : 0,
            },
            labor_cents: charge,
            subtotal_cents: 340_000 + charge,
            total_cents: 340_000 + charge,
          }}
        />,
      )
      const doc = clientDocument()
      expect(doc).toHaveTextContent(/Overage.*1h 30m.*\$125.00\/h/)
      expect(doc.textContent?.match(/\$187\.50/g)).toHaveLength(1)
      expect(doc).toHaveTextContent(
        waived ? /waived.*\$0.00.*\$3,400.00/i : /\$3,587.50/,
      )
    },
  )

  it('uses the rounded charge on each work group, including with an add-on retainer', () => {
    render(
      <InvoiceView
        invoice={{
          ...invoice,
          presentation: {
            summary: '',
            appendix: true,
            deliverables: [
              {
                title: 'Receipts',
                description: 'Improved layout.',
                minutes: 44,
                amount_cents: 7338,
                details: [],
              },
            ],
          },
          retainer_line: { ...allowance, includes_hours: false },
          retainer_summary: null,
          expense_lines: [],
          expenses_cents: 0,
          total_minutes: 44,
          labor_cents: 7338,
          subtotal_cents: 307_338,
          total_cents: 307_338,
        }}
      />,
    )
    const doc = clientDocument()
    expect(doc).toHaveTextContent(/Receipts.*44m.*\$73.38/)
    expect(doc).toHaveTextContent(/billed separately.*\$3,073.38/i)
    expect(doc).not.toHaveTextContent(/rollover|remaining|appendix/i)
  })
})
