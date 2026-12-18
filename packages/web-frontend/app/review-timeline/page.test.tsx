import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import Page from './page'

const link = 'project=orchard&id=review'
let params = link
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(params),
}))

const snapshot = {
  project: 'Orchard',
  asOf: '2026-12-14',
  preview: false,
  milestones: [
    {
      id: 'a',
      title: 'Initial launch',
      target: '2026-12-13',
      confirmed: true,
      done: true,
      scope: 'private plan',
      waitingOn: 'private details',
    },
    {
      id: 'b',
      title: 'Design review',
      target: '2026-12-20',
      confirmed: false,
      done: false,
    },
    {
      id: 'c',
      title: 'Next release',
      target: null,
      confirmed: false,
      done: false,
    },
  ],
}
const endpoint = '/api/projects/orchard/milestones/shared/review'
const fetchMock = vi.fn<typeof fetch>()
function open(response = Response.json(snapshot)) {
  fetchMock.mockResolvedValueOnce(response)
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
  params = link
})

it('shows the snapshot and opens a suggestion from the marker without posting a date', async () => {
  open()
  const slider = await screen.findByRole('slider', {
    name: 'Suggest a date for Design review',
  })
  expect(
    screen.getByRole('heading', { name: 'Timeline snapshot' }),
  ).toBeVisible()
  expect(screen.getByRole('link', { name: 'Open project' })).toHaveAttribute(
    'href',
    '/projects?id=orchard&tab=roadmap',
  )
  expect(screen.getByText('As of Dec 14, 2026')).toBeVisible()
  expect(screen.getByText('Done · Dec 13, 2026')).toBeVisible()
  expect(screen.getByText('Tentative · Dec 20, 2026')).toBeVisible()
  expect(screen.getByText('Next release')).toBeVisible()
  expect(
    screen.getByText(/doesn’t change the schedule or authorize spending/),
  ).toBeVisible()
  expect(screen.queryByText(/private/i)).toBeNull()
  expect(screen.getAllByRole('slider')).toHaveLength(1)
  fireEvent.change(slider, {
    target: {
      value: String((slider as HTMLInputElement).valueAsNumber + 1),
    },
  })
  expect(screen.getByLabelText('Milestone')).toHaveValue('b')
  expect(screen.queryByRole('option', { name: 'Initial launch' })).toBeNull()
  expect(screen.getByLabelText('Suggested date')).toHaveValue('2026-12-21')
  expect(fetchMock).toHaveBeenCalledOnce()
  expect(fetchMock.mock.calls[0][0]).toBe(endpoint)
  expect(fetchMock.mock.calls[0][1]?.method ?? 'GET').toBe('GET')
  fetchMock.mockResolvedValueOnce(Response.json({ ok: true }))
  fireEvent.click(screen.getByRole('button', { name: 'Send feedback' }))
  expect(await screen.findByText(/sent for review/)).toBeVisible()
  expect(fetchMock).toHaveBeenLastCalledWith(
    endpoint,
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        kind: 'date',
        milestoneId: 'b',
        target: '2026-12-21',
      }),
    }),
  )
  expect(screen.getByText('Tentative · Dec 20, 2026')).toBeVisible()
})

it('allows support for the tentative date or a date for an unscheduled milestone', async () => {
  open()
  fireEvent.click(await screen.findByRole('button', { name: 'Suggest a date' }))
  const which = screen.getByLabelText('Milestone')
  fireEvent.change(which, { target: { value: 'b' } })
  expect(screen.getByLabelText('Suggested date')).toHaveValue('2026-12-20')
  expect(screen.getByRole('button', { name: 'Send feedback' })).toBeEnabled()
  fireEvent.change(which, { target: { value: 'c' } })
  expect(screen.getByRole('button', { name: 'Send feedback' })).toBeDisabled()
  expect(screen.getByText('No target date yet')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(fetchMock).toHaveBeenCalledOnce()
})

it('previews feedback locally without submitting a suggestion', async () => {
  open(Response.json({ ...snapshot, preview: true }))
  fireEvent.click(await screen.findByRole('button', { name: 'Leave a note' }))
  expect(screen.getByRole('button', { name: 'Try preview' })).toBeDisabled()
  fireEvent.change(screen.getByLabelText('Note'), {
    target: { value: 'Check with the team.' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Try preview' }))
  expect(await screen.findByText(/Nothing was sent/)).toBeVisible()
  expect(fetchMock).toHaveBeenCalledOnce()
})
it('sends a milestone without requiring a target and keeps explanatory notes optional', async () => {
  open()
  fireEvent.click(
    await screen.findByRole('button', { name: 'Suggest a milestone' }),
  )
  expect(screen.getByRole('button', { name: 'Send feedback' })).toBeDisabled()
  fireEvent.change(screen.getByLabelText('Milestone name'), {
    target: { value: 'Review branding' },
  })
  fireEvent.change(screen.getByLabelText('Note (optional)'), {
    target: { value: 'Please include our design team.' },
  })
  fetchMock.mockResolvedValueOnce(Response.json({ ok: true }))
  fireEvent.click(screen.getByRole('button', { name: 'Send feedback' }))
  await screen.findByText(/sent for review/)
  expect(fetchMock).toHaveBeenLastCalledWith(
    endpoint,
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        kind: 'add',
        title: 'Review branding',
        note: 'Please include our design team.',
      }),
    }),
  )
})
it('preserves a note after a failed send with no automatic retries', async () => {
  open()
  fireEvent.click(await screen.findByRole('button', { name: 'Leave a note' }))
  fireEvent.change(screen.getByLabelText('Note'), {
    target: { value: 'Who should join the call?' },
  })
  fetchMock.mockRejectedValueOnce(new Error('Offline'))
  fireEvent.click(screen.getByRole('button', { name: 'Send feedback' }))
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'couldn’t confirm delivery',
  )
  expect(screen.getByLabelText('Note')).toHaveValue('Who should join the call?')
  expect(fetchMock).toHaveBeenCalledTimes(2)
})
it('does not expose project data to an unavailable link', async () => {
  open(Response.json({ detail: 'Private diagnostic' }, { status: 403 }))
  expect(await screen.findByRole('alert')).toHaveTextContent('invited account')
  expect(screen.queryByText(/Private diagnostic/)).toBeNull()
  expect(screen.queryByText('Orchard')).toBeNull()
})
it('rejects incomplete links without making a request', () => {
  params = 'project=orchard&id=..'
  open()
  expect(screen.getByRole('alert')).toHaveTextContent('incomplete')
  expect(fetchMock).not.toHaveBeenCalled()
})
