import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import BillingPage from '@/app/billing/page'
import type { Overview } from '@/lib/api/billing-overview'
import { resetAuthSessionForTest } from '@/lib/hooks/use-auth-session'
import { OwnerBillingPanel } from './OwnerBillingPanel'

function report(): Overview {
  const totals = {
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
  }
  const blank = {
    ...totals,
    service_cents: 0,
    subscription_cents: 0,
    reimbursement_cents: 0,
    discount_cents: 0,
    received_cents: 0,
    cost_cents: 0,
    cost_count: 0,
    net_cents: 0,
    reserve_cents: 0,
    unknown_payments: 0,
    unsupported_invoices: 0,
    unclassified_cents: 0,
  }
  return {
    year: 2028,
    today: '2028-01-17',
    totals,
    projects: [
      { id: 'demo/a', name: 'Demo A', client: 'Cedar', payer_id: 'alpha' },
      { id: 'b', name: 'Demo B', client: 'Cedar', payer_id: 'beta' },
      { id: 'c', name: 'Demo C', client: null, payer_id: null },
    ],
    payers: [
      {
        id: 'alpha',
        name: 'Cedar',
        projects: ['Demo A'],
        totals,
        form: {
          expected: true,
          received_on: '2028-01-08',
          amount_cents: 340924,
          reviewed_on: null,
        },
      },
      {
        id: 'beta',
        name: 'Cedar',
        projects: ['Demo B'],
        totals: blank,
        form: null,
      },
      {
        id: null,
        name: 'Unlinked',
        projects: ['Demo C'],
        totals: blank,
        form: null,
      },
    ],
    invoices: [
      {
        project_id: 'b',
        id: 'old',
        number: 'DEMO-1',
        issued_on: '2026-12-18',
        status: 'unknown',
        paid_on: null,
        total_cents: 8205,
      },
    ],
    costs: [
      {
        project_id: 'demo/a',
        id: 'one',
        incurred_on: '2028-01-09',
        description: 'Storage',
        amount_cents: 900,
      },
    ],
    periods: [
      { quarter: 1, start: '2028-01-01', end: '2028-03-31', due: '2028-04-18' },
      { quarter: 2, start: '2028-04-01', end: '2028-05-31', due: '2028-06-15' },
      { quarter: 3, start: '2028-06-01', end: '2028-08-31', due: '2028-09-15' },
      { quarter: 4, start: '2028-09-01', end: '2028-12-31', due: '2029-01-16' },
    ],
    tax_payments: [],
    tax_paid_cents: 0,
    remaining_cents: 102008,
    checklist: { receipts: null, expenses: null, filed: null },
    links: {
      w9: 'https://www.irs.gov/example-w9',
      direct_pay: 'https://www.irs.gov/example-payment',
      guidance: 'https://www.irs.gov/example-calendar',
    },
  }
}

function setup(
  auth = vi.fn(() => Response.json({ enabled: true, role: 'owner' })),
  data = report(),
) {
  const load = vi.fn((_url: string, _options?: RequestInit) =>
    Response.json(data),
  )
  const write = vi.fn((_url: string, _body: unknown) =>
    Response.json({ updated: 1 }),
  )
  vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
    if (url === '/api/auth/session') return auth()
    if (options?.method === 'POST')
      return write(url, JSON.parse(String(options.body)))
    return load(url, options)
  })
  const client = new QueryClient()
  render(
    <QueryClientProvider client={client}>
      <BillingPage />
    </QueryClientProvider>,
  )
  return { data, load, write }
}

afterEach(() => {
  cleanup()
  resetAuthSessionForTest()
  vi.unstubAllGlobals()
})

const click = (text: string) => fireEvent.click(screen.getByText(text))
const change = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
const saved = () =>
  waitFor(() => expect(screen.queryByText('Cancel')).toBeNull())

it('keeps checking, failed identity and collaborators away from all billing data and requests', async () => {
  const auth = vi
    .fn(() => Response.json({ enabled: true, role: 'collaborator' }))
    .mockReturnValueOnce(new Response(null, { status: 503 }))
  const { load, write } = setup(auth)
  render(<OwnerBillingPanel projectId="demo/a" />)
  expect(screen.getByText('Checking access…')).toBeVisible()
  expect(screen.queryByText('Owner billing')).toBeNull()
  expect(screen.queryByLabelText('Year')).toBeNull()
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Couldn’t check access.',
  )
  expect(screen.queryByRole('link')).toBeNull()
  expect(screen.queryByText('Owner billing')).toBeNull()
  click('Try again')
  expect(
    await screen.findByText('Only the owner can view billing.'),
  ).toBeVisible()
  expect(auth).toHaveBeenCalledTimes(2)
  expect(screen.queryByText('Owner billing')).toBeNull()
  expect(screen.queryByRole('link')).toBeNull()
  expect(screen.queryByText('Add tax payment')).toBeNull()
  expect(screen.queryByText('DEMO-1')).toBeNull()
  expect(load).not.toHaveBeenCalled()
  expect(write).not.toHaveBeenCalled()
})

it('distinguishes a refused report from no billing projects, without exposing totals, editors or CSV', async () => {
  const { load, data } = setup()
  load.mockReturnValueOnce(
    Response.json({ detail: 'Access denied.' }, { status: 403 }),
  )
  expect(await screen.findByRole('alert')).toHaveTextContent('Access denied.')
  expect(screen.queryByRole('link')).toBeNull()
  data.projects = []
  click('Try again')
  expect(
    await screen.findByText('No projects have billing enabled.'),
  ).toBeVisible()
  expect(screen.queryByRole('link')).toBeNull()
  expect(screen.queryByText('Reserve target')).toBeNull()
  expect(screen.queryByText('Received')).toBeNull()
})

it('loads the owner year, explains gaps, follows the API calendar and exports only a valid selected year', async () => {
  const { load, data } = setup()
  expect(await screen.findByLabelText('Year')).toHaveValue(2028)
  expect(load).toHaveBeenCalledWith(
    '/api/billing',
    expect.objectContaining({ cache: 'no-store' }),
  )
  expect(screen.getByRole('main')).toHaveAttribute('data-no-print', 'true')
  expect(screen.getByText(/All billing-enabled projects/)).toBeVisible()
  expect(screen.getByText('Year to date')).toBeVisible()
  expect(screen.getByLabelText('Annual totals')).toHaveTextContent(
    'Received$3,409.25Recorded costs (1)$9.00Net$3,400.25Reserve estimate$1,020.08Tax payments$0.00Remaining target$1,020.08',
  )
  expect(screen.getAllByText('Incomplete')[0].parentElement).toHaveTextContent(
    'Unknown payments across all years (2) · Unsupported invoices excluded (1) · Unclassified receipts $0.25',
  )
  expect(screen.getAllByText(/Services/)[0]).toHaveTextContent(
    'Services $3,000.00 · Subscriptions $400.00 · Reimbursements $29.00 · Less discounts $20.00',
  )
  expect(screen.getByText(/Only costs you enter/)).toBeVisible()
  expect(screen.getByText(/No payer linked. Choose/)).toBeVisible()
  expect(screen.getByText('Apr 18, 2028')).toBeVisible()
  expect(screen.getByText('Jun 15, 2028')).toBeVisible()
  expect(screen.getByText('Sep 15, 2028')).toBeVisible()
  expect(screen.getByText('Jan 16, 2029')).toBeVisible()
  for (const href of Object.values(data.links))
    expect(document.querySelector(`a[href="${href}"]`)).toHaveAttribute(
      'rel',
      'noreferrer',
    )
  change('Year', '2029')
  expect(screen.queryByRole('link')).toBeNull()
  expect(screen.getByRole('alert')).toHaveTextContent('through 2028')
  expect(load).toHaveBeenCalledTimes(1)
  data.year = 2027
  data.periods.pop()
  change('Year', '2027')
  expect(await screen.findByText('Full year')).toBeVisible()
  expect(load).toHaveBeenLastCalledWith(
    '/api/billing?year=2027',
    expect.anything(),
  )
  const csv = screen.getByRole('link', {
    name: 'Download 2027 CPA CSV · All projects',
  })
  expect(csv).toHaveAttribute('download')
  expect(csv).toHaveAttribute('href', '/api/billing/csv?year=2027')
  expect(screen.getByText('Date unavailable')).toBeVisible()
})

it('updates the global reserve through the first project, then refreshes the overview', async () => {
  const { data, write, load } = setup()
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
  expect(write).toHaveBeenCalledWith(
    '/api/time/projects/demo%2Fa/owner-billing/reserve',
    { reserve_percent: 12.25 },
  )
  expect(load).toHaveBeenCalledTimes(2)
})

it('uses the correct project when updating a payment and cost from the combined report', async () => {
  const { write, load } = setup()
  fireEvent.click(await screen.findByText('Demo B · Cedar'))
  click('DEMO-1')
  await screen.findByLabelText('Payment status')
  change('Payment status', 'paid')
  click('Save')
  await saved()
  expect(write).toHaveBeenLastCalledWith(
    '/api/time/projects/b/owner-billing/payment',
    { invoice_id: 'old', paid_on: '2028-01-17', status: 'paid' },
  )
  click('Demo A · Cedar')
  click('Storage')
  await screen.findByLabelText('Amount ($)')
  change('Amount ($)', '0.29')
  click('Save')
  await saved()
  expect(write).toHaveBeenLastCalledWith(
    '/api/time/projects/demo%2Fa/owner-billing/cost',
    {
      id: 'one',
      description: 'Storage',
      incurred_on: '2028-01-09',
      amount_cents: 29,
    },
  )
  expect(load).toHaveBeenCalledTimes(3)
})

it('omits repeated project and payer labels and links straight to the project’s Time tab', async () => {
  const data = report()
  data.projects[0].client = 'Demo A'
  data.payers[0].name = 'Demo A'
  setup(undefined, data)
  const link = await screen.findByRole('link', { name: 'Time for Demo A' })
  expect(link).toHaveAttribute('href', '/projects?id=demo%2Fa&tab=time')
  expect(screen.getByRole('heading', { name: 'Demo A' })).toBeVisible()
  expect(screen.getByText('Demo A', { selector: 'summary' })).toBeVisible()
  expect(screen.getByRole('heading', { name: 'Cedar · Demo B' })).toBeVisible()
})

it('records January against the prior tax year, edits the quarter and undoes the selected payment', async () => {
  const { data, load, write } = setup()
  await screen.findByLabelText('Year')
  data.year = 2027
  change('Year', '2027')
  fireEvent.click(await screen.findByText('Add tax payment'))
  expect(await screen.findByLabelText('Tax year')).toHaveValue(2027)
  expect(screen.getByLabelText('Paid on')).toHaveValue('2028-01-17')
  change('Paid on', '2028-01-18')
  expect(screen.getByLabelText('Paid on')).toBeInvalid()
  change('Paid on', '2028-01-12')
  change('Quarter', '4')
  change('Amount ($)', '0')
  expect(screen.getByLabelText('Amount ($)')).toBeInvalid()
  change('Amount ($)', '300.29')
  const record = {
    tax_year: 2027,
    paid_on: '2028-01-12',
    amount_cents: 30029,
    quarter: 4,
  }
  data.tax_payments = [{ id: 'one', ...record }]
  data.tax_paid_cents = 30029
  data.remaining_cents = 71979
  click('Save')
  await saved()
  expect(write).toHaveBeenLastCalledWith('/api/billing/tax-payment', record)
  expect(screen.getByLabelText('Annual totals')).toHaveTextContent(
    'Tax payments$300.29Remaining target$719.79',
  )
  fireEvent.click(screen.getByText(/Paid 2028-01-12 · 2027 Q4/))
  expect(await screen.findByLabelText('Quarter')).toHaveValue('4')
  change('Quarter', '')
  change('Amount ($)', '0.29')
  data.tax_payments[0] = {
    ...data.tax_payments[0],
    quarter: null,
    amount_cents: 29,
  }
  click('Save')
  await saved()
  expect(write).toHaveBeenLastCalledWith('/api/billing/tax-payment', {
    ...record,
    id: 'one',
    amount_cents: 29,
    quarter: null,
  })
  vi.stubGlobal(
    'confirm',
    vi.fn(() => true),
  )
  fireEvent.click(screen.getByText(/Paid 2028-01-12 · 2027 · No quarter/))
  data.tax_payments = []
  fireEvent.click(await screen.findByText('Undo payment'))
  expect(
    await screen.findByText('No payments recorded for tax year 2027.'),
  ).toBeVisible()
  expect(write).toHaveBeenLastCalledWith('/api/billing/tax-payment', {
    id: 'one',
    void: true,
  })
  expect(load).toHaveBeenLastCalledWith(
    '/api/billing?year=2027',
    expect.anything(),
  )
})

it('dates and clears checklist steps and retains a failed edit', async () => {
  const { data, write } = setup()
  fireEvent.click(await screen.findByText('Receipts reconciled'))
  expect(await screen.findByLabelText('Completed on')).toHaveValue(data.today)
  change('Completed on', '2028-01-08')
  write.mockReturnValueOnce(
    Response.json({ detail: 'Try saving again.' }, { status: 503 }),
  )
  click('Save')
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Try saving again.',
  )
  expect(screen.getByLabelText('Completed on')).toHaveValue('2028-01-08')
  data.checklist.receipts = '2028-01-08'
  click('Save')
  await saved()
  expect(write).toHaveBeenLastCalledWith('/api/billing/checklist', {
    year: 2028,
    item: 'receipts',
    date: '2028-01-08',
  })
  click('Receipts reconciled')
  data.checklist.receipts = null
  fireEvent.click(await screen.findByText('Undo'))
  await saved()
  expect(write).toHaveBeenLastCalledWith('/api/billing/checklist', {
    year: 2028,
    item: 'receipts',
    date: null,
  })
  expect(screen.getByText('Expenses reviewed')).toBeVisible()
  expect(screen.getByText('Return filed')).toBeVisible()
})

it('keeps same-name payers separate, compares exact 1099 cents and supports undo without losing a recorded zero', async () => {
  const { data, write } = setup()
  const forms = await screen.findAllByText('1099')
  expect(forms).toHaveLength(2)
  expect(screen.getByText('$0.01 below recorded payments')).toBeVisible()
  fireEvent.click(forms[1])
  expect(await screen.findByLabelText('1099 expected')).toHaveValue('')
  expect(screen.getByLabelText('1099 amount ($)')).toHaveValue(null)
  change('1099 expected', 'yes')
  change('1099 amount ($)', '0.29')
  expect(screen.getByLabelText('Received on')).toBeInvalid()
  expect(screen.getByText('$0.29 above recorded payments')).toBeVisible()
  change('Received on', '2028-01-09')
  change('Reviewed on', '2028-01-18')
  expect(screen.getByLabelText('Reviewed on')).toBeInvalid()
  change('Reviewed on', '')
  const form = {
    expected: true,
    received_on: '2028-01-09',
    amount_cents: 29,
    reviewed_on: '2028-01-17',
  }
  data.payers[1].form = form
  click('Mark reviewed')
  await saved()
  expect(write).toHaveBeenLastCalledWith('/api/billing/form', {
    year: 2028,
    payer_id: 'beta',
    ...form,
  })
  expect(screen.getByText('$0.29 above recorded payments')).toBeVisible()
  fireEvent.click(forms[1])
  expect(await screen.findByLabelText('Reviewed on')).toHaveValue('2028-01-17')
  change('1099 amount ($)', '0.00')
  data.payers[1].form = { ...form, amount_cents: 0, reviewed_on: null }
  click('Undo review')
  await saved()
  expect(write).toHaveBeenLastCalledWith('/api/billing/form', {
    year: 2028,
    payer_id: 'beta',
    ...form,
    amount_cents: 0,
    reviewed_on: null,
  })
  expect(screen.getByText('Matches recorded payments')).toBeVisible()
  fireEvent.click(forms[1])
  await screen.findByLabelText('1099 expected')
  change('1099 expected', 'no')
  change('1099 amount ($)', '')
  change('Received on', '')
  change('Reviewed on', '2028-01-10')
  click('Save')
  await saved()
  expect(write).toHaveBeenLastCalledWith('/api/billing/form', {
    year: 2028,
    payer_id: 'beta',
    expected: false,
    received_on: null,
    amount_cents: null,
    reviewed_on: '2028-01-10',
  })
})

it('filters only payer and project rows by identity and leaves all-project figures and exports in place', async () => {
  const { load, write } = setup()
  const payer = await screen.findByLabelText('Payer')
  expect(payer).toHaveValue('')
  expect(screen.getByRole('option', { name: 'Cedar · Demo A' })).toBeVisible()
  expect(screen.getByRole('option', { name: 'Cedar · Demo B' })).toBeVisible()
  const initialUrl = window.location.href
  change('Payer', 'beta')
  expect(screen.queryByRole('heading', { name: 'Cedar · Demo A' })).toBeNull()
  expect(screen.getByRole('heading', { name: 'Cedar · Demo B' })).toBeVisible()
  expect(screen.getByText('1099')).toBeVisible()
  expect(screen.queryByText('Storage')).toBeNull()
  expect(screen.getByText('DEMO-1')).toBeInTheDocument()
  expect(screen.getAllByRole('link', { name: /Time for/ })).toHaveLength(1)
  expect(screen.getByRole('link', { name: 'Time for Demo B' })).toBeVisible()
  expect(screen.getByLabelText('Annual totals')).toHaveTextContent(
    'Received$3,409.25',
  )
  expect(screen.getByText('Reserve target').parentElement).toHaveTextContent(
    'All projects and years',
  )
  expect(
    screen.getByRole('heading', {
      name: 'Estimated tax payments · All projects',
    }),
  ).toBeVisible()
  expect(
    screen.getByRole('link', { name: 'Download 2028 CPA CSV · All projects' }),
  ).toHaveAttribute('href', '/api/billing/csv?year=2028')
  change('Payer', 'unlinked')
  expect(screen.queryByText('1099')).toBeNull()
  expect(screen.getByRole('link', { name: 'Time for Demo C' })).toBeVisible()
  change('Payer', '')
  expect(screen.getAllByRole('link', { name: /Time for/ })).toHaveLength(3)
  expect(window.location.href).toBe(initialUrl)
  expect(load).toHaveBeenCalledTimes(1)
  expect(write).not.toHaveBeenCalled()
})

it('offers the API review year without automatically changing the year or recording anything', async () => {
  const data = report()
  data.review_year = 2027
  const { load, write } = setup(undefined, data)
  const shortcut = await screen.findByRole('button', {
    name: 'Review 2027 taxes',
  })
  expect(screen.getByLabelText('Year')).toHaveValue(2028)
  expect(load).toHaveBeenCalledTimes(1)
  data.year = 2027
  fireEvent.click(shortcut)
  expect(await screen.findByText('Full year')).toBeVisible()
  expect(screen.getByLabelText('Year')).toHaveValue(2027)
  expect(load).toHaveBeenLastCalledWith(
    '/api/billing?year=2027',
    expect.anything(),
  )
  expect(screen.queryByRole('button', { name: 'Review 2027 taxes' })).toBeNull()
  expect(write).not.toHaveBeenCalled()
})
