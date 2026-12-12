import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { BillingInvoice, OwnerBilling } from '@/lib/api/owner-billing'
import { useIssueInvoice } from '@/lib/hooks/use-time'
import { OwnerBillingPanel } from './OwnerBillingPanel'

const projectId = 'test/project'
const base = '/api/time/projects/test%2Fproject'
const path = `${base}/owner-billing`
const invoice: BillingInvoice = {
  id: 'sample',
  number: 'TEST-7',
  issued_on: '2025-12-24',
  total_cents: 340000,
  status: 'unknown',
  paid_on: null,
}

function Issue() {
  const issue = useIssueInvoice(projectId)
  return (
    <button
      type="button"
      onClick={() =>
        issue.mutate({
          range_start: '2028-01-01',
          range_end: '2028-01-31',
        })
      }
    >
      Issue
    </button>
  )
}

function setup(ownerToday?: string, now = new Date(2028, 2, 1)) {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
  const data: OwnerBilling = {
    year: 2028,
    today: '2028-03-01',
    invoices: [invoice],
    costs: [],
    totals: {
      service_cents: 300000,
      subscription_cents: 40000,
      reimbursement_cents: 2900,
      discount_cents: 2000,
      received_cents: 340925,
      cost_cents: 900,
      cost_count: 1,
      net_cents: 340025,
      reserve_cents: 102008,
      reserve_percent: 30,
      unknown_payments: 2,
      unsupported_invoices: 1,
      unclassified_cents: 25,
    },
  }
  const load = vi.fn((_url: string) => Response.json(data))
  const write = vi.fn((_url: string, _body: unknown) =>
    Response.json({ updated: 1 }),
  )
  vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
    if (url === `${base}/invoices` && options?.method === 'POST')
      return Response.json({ invoice })
    if (options?.method === 'POST')
      return write(url, JSON.parse(String(options.body)))
    return load(url)
  })
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 30000 } },
  })
  render(
    <QueryClientProvider client={client}>
      <OwnerBillingPanel projectId={projectId} ownerToday={ownerToday} />
      <Issue />
    </QueryClientProvider>,
  )
  return { data, load, write }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const click = (text: string) => fireEvent.click(screen.getByText(text))
const change = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } })

it('loads privately on opening, follows the real issue hook and refetches on reopening', async () => {
  const { data, load } = setup()
  data.invoices = []
  expect(
    screen.getByText('Owner billing').closest('[data-no-print]'),
  ).toHaveAttribute('data-no-print', 'true')
  expect(load).not.toHaveBeenCalled()
  click('Owner billing')
  expect(await screen.findByText('No issued invoices.')).toBeVisible()
  expect(screen.getByText('No costs recorded.')).toBeVisible()
  expect(load).toHaveBeenCalledWith(`${path}?year=2028`)
  data.invoices = [invoice]
  click('Issue')
  expect(await screen.findByText(invoice.number)).toBeVisible()
  click('Owner billing')
  await waitFor(() => expect(screen.queryByText(invoice.number)).toBeNull())
  data.invoices = [{ ...invoice, status: 'unpaid' }]
  click('Owner billing')
  expect(await screen.findByText(/Unpaid/)).toBeVisible()
  expect(load).toHaveBeenCalledTimes(3)
})

it('separates annual totals and gaps from the project, including historical CSV scope', async () => {
  const { data, load } = setup()
  click('Owner billing')
  expect(await screen.findByText('$3,409.25')).toBeVisible()
  expect(screen.getByText('Year to date')).toBeVisible()
  expect(screen.getByText('$1,020.08')).toBeVisible()
  expect(screen.getByText(/Services/)).toHaveTextContent(
    'Services $3,000.00 · Subscriptions $400.00 · Reimbursements $29.00 · Less discounts $20.00',
  )
  expect(screen.getByText('Incomplete').parentElement).toHaveTextContent(
    'Unknown payments across all years (2) · Unsupported invoices excluded (1) · Unclassified receipts $0.25',
  )
  expect(screen.getByText(/Only costs you enter/)).toBeVisible()
  change('Year', '2029')
  expect(screen.queryByRole('link')).toBeNull()
  expect(load).toHaveBeenCalledTimes(1)
  data.year = 2013
  data.totals.reserve_cents = 0
  change('Year', '2013')
  expect(await screen.findByText('$0.00')).toBeVisible()
  expect(load).toHaveBeenLastCalledWith(`${path}?year=2013`)
  expect(screen.getByText('Full year')).toBeVisible()
  expect(screen.getByText(/This project · 2013/)).toBeVisible()
  expect(screen.getByText(/This project · All years/)).toBeVisible()
  expect(screen.getByText(invoice.number)).toBeVisible()
  const csv = screen.getByRole('link', { name: 'Download 2013 CSV' })
  expect(csv).toHaveAttribute('download')
  expect(csv).toHaveAttribute('href', `${path}/csv?year=2013`)
  click('Add cost')
  expect(await screen.findByLabelText('Date paid')).toHaveValue('')
  expect(screen.getByLabelText('Date paid')).toBeInvalid()
})

it('uses the owner’s December 31 in New York even when the browser has moved into January', async () => {
  const ownerToday = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date('2028-01-01T02:00:00Z'))
  const { data, load } = setup(ownerToday, new Date(2028, 0, 1))
  data.year = 2027
  data.today = '2027-12-31'
  click('Owner billing')
  fireEvent.click(await screen.findByText('Add cost'))
  expect(load).toHaveBeenCalledWith(`${path}?year=2027`)
  expect(screen.getByLabelText('Year')).toHaveValue(2027)
  expect(await screen.findByLabelText('Date paid')).toHaveValue('2027-12-31')
  change('Date paid', '2028-01-01')
  expect(screen.getByLabelText('Date paid')).toBeInvalid()
  click(invoice.number)
  await screen.findByLabelText('Payment status')
  change('Payment status', 'paid')
  expect(screen.getByLabelText('Paid on')).toHaveValue('2027-12-31')
})

it('uses the fresh report date for full payments, then clears it for unpaid and unknown', async () => {
  const { data, write } = setup('2028-02-29')
  click('Owner billing')
  fireEvent.click(await screen.findByText(invoice.number))
  expect(await screen.findByLabelText('Payment status')).toHaveValue('unknown')
  change('Payment status', 'paid')
  expect(screen.getByLabelText('Paid on')).toHaveValue('2028-03-01')
  change('Paid on', '')
  expect(screen.getByLabelText('Paid on')).toBeInvalid()
  click('Save')
  expect(write).not.toHaveBeenCalled()
  change('Paid on', '2028-02-29')
  data.invoices = [{ ...invoice, status: 'paid', paid_on: '2028-02-29' }]
  click('Save')
  await waitFor(() => expect(screen.queryByText('Save')).toBeNull())
  expect(write).toHaveBeenCalledWith(`${path}/payment`, {
    invoice_id: invoice.id,
    status: 'paid',
    paid_on: '2028-02-29',
  })
  expect(screen.getByText(/Paid in full 2028-02-29/)).toBeVisible()
  for (const status of ['unpaid', 'unknown'] as const) {
    click(invoice.number)
    await screen.findByLabelText('Payment status')
    change('Payment status', status)
    expect(screen.queryByLabelText('Paid on')).toBeNull()
    data.invoices = [{ ...invoice, status }]
    click('Save')
    await waitFor(() => expect(screen.queryByText('Save')).toBeNull())
    expect(write).toHaveBeenLastCalledWith(`${path}/payment`, {
      invoice_id: invoice.id,
      status,
      paid_on: null,
    })
  }
})

it('adds exact paid costs, keeps failed edits and voids only the chosen cost', async () => {
  const { data, write } = setup()
  click('Owner billing')
  fireEvent.click(await screen.findByText('Add cost'))
  expect(await screen.findByLabelText('Description')).toHaveAttribute(
    'maxlength',
    '120',
  )
  change('Description', '  ')
  expect(screen.getByLabelText('Description')).toBeInvalid()
  change('Description', '  Storage  ')
  change('Date paid', '2028-02-20')
  change('Amount ($)', '0')
  expect(screen.getByLabelText('Amount ($)')).toBeInvalid()
  change('Amount ($)', '19.99')
  const cost = {
    description: 'Storage',
    incurred_on: '2028-02-20',
    amount_cents: 1999,
  }
  data.costs = [{ id: 'cost', ...cost }]
  click('Save')
  fireEvent.click(await screen.findByText('Storage'))
  expect(write).toHaveBeenCalledWith(`${path}/cost`, cost)
  expect(await screen.findByLabelText('Amount ($)')).toHaveValue(19.99)
  change('Amount ($)', '0.29')
  write.mockReturnValueOnce(
    Response.json({ detail: 'Check the cost.' }, { status: 422 }),
  )
  click('Save')
  expect(await screen.findByRole('alert')).toHaveTextContent('Check the cost.')
  expect(screen.getByLabelText('Amount ($)')).toHaveValue(0.29)
  data.costs = [{ ...cost, id: 'cost', amount_cents: 29 }]
  click('Save')
  await waitFor(() => expect(screen.queryByText('Save')).toBeNull())
  expect(write).toHaveBeenLastCalledWith(`${path}/cost`, {
    ...cost,
    id: 'cost',
    amount_cents: 29,
  })
  click('Storage')
  vi.stubGlobal(
    'confirm',
    vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true),
  )
  fireEvent.click(await screen.findByText('Void cost'))
  expect(write).toHaveBeenCalledTimes(3)
  data.costs = []
  click('Void cost')
  expect(await screen.findByText('No costs recorded.')).toBeVisible()
  expect(write).toHaveBeenLastCalledWith(`${path}/cost`, {
    id: 'cost',
    void: true,
  })
})

it('recovers from a failed load and refreshes the global reserve after a valid edit', async () => {
  const { load, data, write } = setup()
  load.mockReturnValueOnce(
    Response.json({ detail: 'Billing unavailable.' }, { status: 503 }),
  )
  click('Owner billing')
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Billing unavailable.',
  )
  expect(screen.queryByText('No costs recorded.')).toBeNull()
  click('Try again')
  fireEvent.click(await screen.findByText('Reserve target'))
  expect(await screen.findByLabelText('Reserve target (%)')).toHaveValue(30)
  for (const value of ['-1', '100.01', '30.001']) {
    change('Reserve target (%)', value)
    expect(screen.getByLabelText('Reserve target (%)')).toBeInvalid()
  }
  change('Reserve target (%)', '12.25')
  data.totals.reserve_percent = 12.25
  data.totals.reserve_cents = 41653
  click('Save')
  expect(await screen.findByText('$416.53')).toBeVisible()
  expect(write).toHaveBeenCalledWith(`${path}/reserve`, {
    reserve_percent: 12.25,
  })
})
