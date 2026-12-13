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

it('opens and edits the request without approving until the explicit confirmation', async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json(request))
    .mockResolvedValueOnce(
      Response.json({ ...request, decision: { cents: 62500, at: 1 } }),
    )
  openRequest()
  const amount = await screen.findByLabelText('Maximum extra spend ($)')
  expect(amount).toHaveValue('500')
  expect(screen.getByText('Orchard')).toBeVisible()
  expect(screen.getByText(/through May 11, 2028/)).toBeVisible()
  expect(screen.getByText('$125.00/hour')).toBeVisible()
  expect(screen.getByText(/4 extra hours/)).toBeVisible()
  fireEvent.change(amount, { target: { value: '1.999' } })
  expect(screen.getByRole('button')).toBeDisabled()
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
  fireEvent.change(screen.getByLabelText('Maximum extra spend ($)'), {
    target: { value: '0' },
  })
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
