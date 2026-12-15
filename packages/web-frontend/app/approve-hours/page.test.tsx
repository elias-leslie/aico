import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import Page from './page'

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams('project=orchard&id=may'),
}))

const request = {
  project: 'Orchard',
  through: '2028-05-11',
  requestedCents: 50000,
  rateCents: 12500,
  usedMinutes: 1320,
  includedMinutes: 1440,
}
const endpoint = '/api/time/projects/orchard/requests/may'
const fetchMock = vi.fn<typeof fetch>()
function openRequest() {
  vi.stubGlobal('fetch', fetchMock)
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Page />
    </QueryClientProvider>,
  )
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  fetchMock.mockReset()
})

it.each([
  ['Approve one refresh · $3,000.00', 300000, 'Refresh approved'],
  ['Decline refresh', 0, 'Refresh declined'],
] as const)(
  'offers only a fixed refresh or decline (%s)',
  async (label, cents, result) => {
    const refresh = {
      ...request,
      requestedCents: 300000,
      refresh: { cents: 300000, minutes: 1440 },
    }
    fetchMock
      .mockResolvedValueOnce(Response.json(refresh))
      .mockResolvedValueOnce(
        Response.json({ ...refresh, decision: { cents, at: 1 } }),
      )
    openRequest()
    const button = await screen.findByRole('button', { name: label })
    expect(screen.getByText('24h')).toBeVisible()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.getAllByRole('button')).toHaveLength(2)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    fireEvent.click(button)
    expect(await screen.findByRole('heading', { name: result })).toBeVisible()
    expect(screen.queryByRole('button')).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock).toHaveBeenLastCalledWith(
      endpoint,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ cents }),
      }),
    )
  },
)

it('opens and edits the request without approving until the explicit confirmation', async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json(request))
    .mockResolvedValueOnce(
      Response.json({ ...request, decision: { cents: 62500, at: 1 } }),
    )
  openRequest()
  const amount = await screen.findByLabelText('Spend limit ($)')
  expect(amount).toHaveValue('500')
  expect(screen.getByLabelText('Extra hours')).toHaveValue('4')
  expect(screen.getByText('Orchard')).toBeVisible()
  expect(screen.getByText(/through May 11, 2028/)).toBeVisible()
  expect(screen.getByText('$125.00/hour')).toBeVisible()
  expect(
    screen.getByText(/extra time worked up to your limit/),
  ).toHaveTextContent(/doesn’t guarantee completion of any specific task/)
  expect(screen.getByText(/4 extra hours/)).toBeVisible()
  fireEvent.change(amount, { target: { value: '1.999' } })
  expect(screen.getByRole('button', { name: 'Confirm limit' })).toBeDisabled()
  fireEvent.change(amount, { target: { value: '625' } })
  expect(screen.getByText(/5 extra hours/)).toBeVisible()
  expect(fetchMock).toHaveBeenCalledTimes(1)
  expect(fetchMock.mock.calls[0][0]).toBe(endpoint)
  expect(fetchMock.mock.calls[0][1]?.method ?? 'GET').toBe('GET')
  fireEvent.click(screen.getByRole('button', { name: 'Approve up to $625.00' }))
  expect(await screen.findByText(/Decision recorded.*\$625.00/)).toBeVisible()
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(fetchMock).toHaveBeenLastCalledWith(
    endpoint,
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ cents: 62500 }),
    }),
  )
  expect(screen.queryByRole('button')).toBeNull()
})

it('leaves an open request blank and lets the client change presets or enter quarter hours', async () => {
  const open = { ...request, requestedCents: 0, openChoice: true }
  fetchMock
    .mockResolvedValueOnce(Response.json(open))
    .mockResolvedValueOnce(
      Response.json({ ...open, decision: { cents: 128125, at: 1 } }),
    )
  openRequest()
  const hours = await screen.findByLabelText('Extra hours')
  const amount = screen.getByLabelText('Spend limit ($)')
  expect(amount).toHaveValue('')
  expect(hours).toHaveValue('')
  expect(screen.getByRole('button', { name: 'Confirm limit' })).toBeDisabled()
  expect(screen.queryByRole('button', { pressed: true })).toBeNull()
  for (const n of [4, 8, 16, 24]) {
    const choice = screen.getByRole('button', { name: n + ' hours' })
    fireEvent.click(choice)
    expect(choice).toHaveAttribute('aria-pressed', 'true')
    expect(hours).toHaveValue(String(n))
    expect(amount).toHaveValue(String(n * 125))
  }
  fireEvent.change(hours, { target: { value: '10.2' } })
  expect(screen.getByText(/Enter hours in 15-minute/)).toBeVisible()
  expect(screen.getByRole('button', { name: 'Confirm limit' })).toBeDisabled()
  fireEvent.change(hours, { target: { value: '10.25' } })
  expect(amount).toHaveValue('1281.25')
  expect(screen.queryByRole('button', { pressed: true })).toBeNull()
  expect(fetchMock).toHaveBeenCalledTimes(1)
  fireEvent.click(
    screen.getByRole('button', { name: 'Approve up to $1,281.25' }),
  )
  expect(await screen.findByText(/Decision recorded.*\$1,281.25/)).toBeVisible()
  expect(fetchMock).toHaveBeenLastCalledWith(
    endpoint,
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ cents: 128125 }),
    }),
  )
})

it('keeps the exact spending cap and shows only quarter hours the cap can cover', async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json(request))
    .mockResolvedValueOnce(
      Response.json({ ...request, decision: { cents: 49999, at: 1 } }),
    )
  openRequest()
  const amount = await screen.findByLabelText('Spend limit ($)')
  fireEvent.change(amount, { target: { value: '499.99' } })
  expect(screen.getByLabelText('Extra hours')).toHaveValue('3.75')
  expect(screen.getByText(/3.75 extra hours.*\$468.75/)).toBeVisible()
  expect(screen.queryByRole('button', { pressed: true })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Approve up to $499.99' }))
  expect(await screen.findByText(/Decision recorded.*\$499.99/)).toBeVisible()
  expect(screen.getByText(/3.75 extra hours.*\$468.75/)).toBeVisible()
  expect(fetchMock).toHaveBeenLastCalledWith(
    endpoint,
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ cents: 49999 }),
    }),
  )
})

it('shows the previous limit, work already used and the increase, then submits the new total', async () => {
  const repeat = {
    ...request,
    requestedCents: 0,
    openChoice: true,
    approvedCents: 75000,
    usedMinutes: 1845,
  }
  fetchMock
    .mockResolvedValueOnce(Response.json(repeat))
    .mockResolvedValueOnce(
      Response.json({ ...repeat, decision: { cents: 100000, at: 1 } }),
    )
  openRequest()
  const amount = await screen.findByLabelText('Total limit ($)')
  const hours = screen.getByLabelText('Total extra hours')
  expect(screen.getByText('6h · $750.00')).toBeVisible()
  expect(screen.getByText('6.75h · $843.75')).toBeVisible()
  expect(screen.getByText(/includes the existing approval/)).toBeVisible()
  expect(amount).toHaveValue('')
  expect(screen.queryByRole('button', { name: '4 hours' })).toBeNull()
  fireEvent.change(hours, { target: { value: '4' } })
  expect(screen.getByRole('button', { name: 'Confirm limit' })).toBeDisabled()
  expect(screen.getByText(/cannot be lower than \$750.00/)).toBeVisible()
  fireEvent.change(amount, { target: { value: '749.99' } })
  expect(screen.getByRole('button', { name: 'Confirm limit' })).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: '8 hours' }))
  expect(amount).toHaveValue('1000')
  expect(screen.getByText(/\$250.00 increase/)).toBeVisible()
  expect(fetchMock).toHaveBeenCalledOnce()
  fireEvent.click(
    screen.getByRole('button', { name: 'Approve up to $1,000.00' }),
  )
  expect(await screen.findByText(/Decision recorded.*\$1,000.00/)).toBeVisible()
  expect(fetchMock).toHaveBeenLastCalledWith(
    endpoint,
    expect.objectContaining({ body: JSON.stringify({ cents: 100000 }) }),
  )
})

it('declines only the increase and confirms the original approval remains in place', async () => {
  const repeat = { ...request, requestedCents: 100000, approvedCents: 50000 }
  fetchMock
    .mockResolvedValueOnce(Response.json(repeat))
    .mockResolvedValueOnce(
      Response.json({ ...repeat, decision: { cents: 0, at: 1 } }),
    )
  openRequest()
  const amount = await screen.findByLabelText('Total limit ($)')
  expect(amount).toHaveValue('1000')
  fireEvent.change(amount, { target: { value: '0' } })
  expect(screen.getByText(/\$500.00 limit stays in place/)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Keep current limit' }))
  expect(amount).toHaveValue('500')
  expect(fetchMock).toHaveBeenCalledOnce()
  fireEvent.click(screen.getByRole('button', { name: 'Decline increase' }))
  expect(
    await screen.findByText(/Decision recorded.*\$500.00 limit stays in place/),
  ).toBeVisible()
  expect(screen.queryByText(/No extra hours approved/)).toBeNull()
  expect(fetchMock).toHaveBeenLastCalledWith(
    endpoint,
    expect.objectContaining({ body: JSON.stringify({ cents: 0 }) }),
  )
})

it('rounds the total once like the invoice when the rate has fractional cents per quarter', async () => {
  fetchMock.mockResolvedValueOnce(
    Response.json({ ...request, rateCents: 12501 }),
  )
  openRequest()
  const amount = await screen.findByLabelText('Spend limit ($)')
  fireEvent.change(amount, { target: { value: '31.25' } })
  expect(screen.getByLabelText('Extra hours')).toHaveValue('0.25')
  fireEvent.change(amount, { target: { value: '62.50' } })
  expect(screen.getByLabelText('Extra hours')).toHaveValue('0.25')
  fireEvent.change(screen.getByLabelText('Extra hours'), {
    target: { value: '.5' },
  })
  expect(amount).toHaveValue('62.51')
})

it('identifies a test, allows declining and checks status without resubmitting after a dropped response', async () => {
  const testRequest = { ...request, test: true }
  fetchMock
    .mockResolvedValueOnce(Response.json(testRequest))
    .mockRejectedValueOnce(new Error('Lost connection'))
    .mockResolvedValueOnce(
      Response.json({ ...testRequest, decision: { cents: 0, at: 2 } }),
    )
  openRequest()
  expect(await screen.findByText(/Test only/)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'No extra hours' }))
  expect(screen.getByLabelText('Spend limit ($)')).toHaveValue('0')
  expect(fetchMock).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: 'Decline extra hours' }))
  const check = await screen.findByRole('button', { name: 'Check status' })
  expect(fetchMock).toHaveBeenLastCalledWith(
    endpoint,
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ cents: 0 }),
    }),
  )
  fireEvent.click(check)
  expect(await screen.findByText(/Test complete.*No extra hours/)).toBeVisible()
  expect(fetchMock.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(
    ['GET', 'POST', 'GET'],
  )
  expect(screen.queryByRole('button')).toBeNull()
})

it('keeps an unavailable request read-only', async () => {
  fetchMock.mockResolvedValueOnce(
    Response.json({ detail: 'This request expired.' }, { status: 409 }),
  )
  openRequest()
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'This request expired.',
  )
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(fetchMock).toHaveBeenCalledTimes(1)
})
