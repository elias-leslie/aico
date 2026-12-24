import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { LoginActions, LoginScope } from './LoginActions'

const id = 'b'.repeat(32)
const job = {
  project: 'sample',
  job: 'review-backup',
  database: 'review',
  account: 'demo',
  databaseName: 'Example',
  machine: 'main',
  enabled: true,
}
const row = {
  name: 'resend',
  id,
  reason: 'Check delivery for mail@example.test',
  scope: 'once',
  active: false,
}
afterEach(() => vi.unstubAllGlobals())
it('limits a duration change to the pending request and refreshes the owner decision', async () => {
  const request = vi.fn(async (_url: string, _options?: RequestInit) =>
    Response.json({ actions: [row] }),
  )
  vi.stubGlobal('fetch', request)
  const client = new QueryClient()
  const refresh = vi.spyOn(client, 'invalidateQueries')
  render(
    <QueryClientProvider client={client}>
      <LoginScope id={id} />
    </QueryClientProvider>,
  )
  fireEvent.click(
    await screen.findByRole('button', { name: 'Change to this session' }),
  )
  await waitFor(() =>
    expect(refresh).toHaveBeenCalledWith({ queryKey: ['owner-approvals'] }),
  )
  expect(request).toHaveBeenCalledWith(
    '/api/logins/actions/scope',
    expect.objectContaining({ body: JSON.stringify({ id, scope: 'session' }) }),
  )
})
it('stops only the selected job or session and reloads the current authority', async () => {
  const request = vi.fn(async (_url: string, _options?: RequestInit) =>
    Response.json({
      actions: [{ ...row, scope: 'session', active: true }],
      jobs: [job],
      ok: true,
    }),
  )
  vi.stubGlobal('fetch', request)
  render(<LoginActions />)
  expect(await screen.findByText('review-backup')).toBeTruthy()
  expect(screen.getByText('Session access')).toBeTruthy()
  fireEvent.click(screen.getAllByText('Stop access')[1])
  await screen.findByText('Access stopped.')
  expect(request).toHaveBeenCalledWith(
    '/api/logins/cloudflare/readers',
    expect.objectContaining({
      body: JSON.stringify({
        project: 'sample',
        account: 'demo',
        database: 'review',
        reader: 'review-backup',
        enabled: false,
      }),
    }),
  )
  fireEvent.click(screen.getAllByText('Stop access')[0])
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      '/api/grants/revoke',
      expect.objectContaining({ body: JSON.stringify({ id }) }),
    ),
  )
})
