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
import { resetAuthSessionForTest } from '@/lib/hooks/use-auth-session'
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
    if (url === '/api/auth/session')
      return Response.json({ enabled: true, role: 'owner' })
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
  resetAuthSessionForTest()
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
    (await screen.findByText('Owner billing')).closest('[data-no-print]'),
  ).toHaveAttribute('data-no-print', 'true')
  expect(load).not.toHaveBeenCalled()
  fireEvent.click(await screen.findByText('Owner billing'))
  expect(await screen.findByText('No issued invoices.')).toBeVisible()
  expect(screen.getByText('No costs recorded.')).toBeVisible()
  expect(load).toHaveBeenCalledWith(`${path}?year=2028`)
  data.invoices = [invoice]
  click('Issue')
  expect(await screen.findByText(invoice.number)).toBeVisible()
  fireEvent.click(await screen.findByText('Owner billing'))
  await waitFor(() => expect(screen.queryByText(invoice.number)).toBeNull())
  data.invoices = [{ ...invoice, status: 'unpaid' }]
  fireEvent.click(await screen.findByText('Owner billing'))
  expect(await screen.findByText(/Unpaid/)).toBeVisible()
  expect(load).toHaveBeenCalledTimes(3)
})

it('keeps project payments and historical costs on Time and links to the annual report', async () => {
  const { data, load } = setup()
  fireEvent.click(await screen.findByText('Owner billing'))
  expect(await screen.findByText(invoice.number)).toBeVisible()
  expect(
    screen.getByRole('link', { name: 'Billing across projects' }),
  ).toHaveAttribute('href', '/billing')
  expect(screen.queryByText('$3,409.25')).toBeNull()
  expect(screen.queryByText('Reserve target')).toBeNull()
  expect(document.querySelector('[download]')).toBeNull()
  change('Year', '2029')
  expect(screen.getByRole('alert')).toHaveTextContent('through 2028')
  expect(load).toHaveBeenCalledTimes(1)
  data.year = 2013
  change('Year', '2013')
  expect(await screen.findByText(/This project · 2013/)).toBeVisible()
  expect(load).toHaveBeenLastCalledWith(`${path}?year=2013`)
  expect(screen.getByText(/This project · All years/)).toBeVisible()
  expect(screen.getByText(invoice.number)).toBeVisible()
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
  fireEvent.click(await screen.findByText('Owner billing'))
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
  fireEvent.click(await screen.findByText('Owner billing'))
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
  fireEvent.click(await screen.findByText('Owner billing'))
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

it('records an expense payment once across a failed retry and shows its unused credit', async () => {
  const { data, write } = setup()
  data.expense_credit_cents = 3000
  fireEvent.click(await screen.findByText('Owner billing'))
  fireEvent.click(await screen.findByText('Record expense payment'))
  await screen.findByLabelText('Amount received ($)')
  change('Amount received ($)', '30.00')
  change('Date received', '2028-02-29')
  write.mockReturnValueOnce(
    Response.json({ detail: 'Try again.' }, { status: 503 }),
  )
  click('Save')
  expect(await screen.findByRole('alert')).toHaveTextContent('Try again.')
  const first = write.mock.calls[0][1] as {
    id: string
    amount_cents: number
    received_on: string
  }
  expect(first).toMatchObject({ amount_cents: 3000, received_on: '2028-02-29' })
  data.expense_receipts = [{ ...first, project_id: projectId }]
  click('Save')
  expect(await screen.findByText('2028-02-29 · $30.00')).toBeVisible()
  expect(write).toHaveBeenLastCalledWith(`${path}/expense-receipt`, first)
  expect(screen.getByText(/Unused expense credit · \$30.00/)).toBeVisible()
})

it('recovers from a failed project load', async () => {
  const { load } = setup()
  load.mockReturnValueOnce(
    Response.json({ detail: 'Billing unavailable.' }, { status: 503 }),
  )
  fireEvent.click(await screen.findByText('Owner billing'))
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Billing unavailable.',
  )
  expect(screen.queryByText('No costs recorded.')).toBeNull()
  click('Try again')
  expect(await screen.findByText(invoice.number)).toBeVisible()
})
