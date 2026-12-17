import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { apiFetch } from '@/lib/api-fetch'
import { useNewSessionRequests } from '@/lib/frame/new-session-request'
import { MyMachines } from './MyMachines'

vi.mock('@/lib/api-fetch', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/hooks/use-auth-session', () => ({
  useAuthSession: () => ({
    status: 'ready',
    role: 'collaborator',
    isCollaborator: true,
    email: 'guest@example.test',
  }),
}))
vi.mock('@/lib/hooks/use-machine-guests', () => ({
  useMachineGuests: () => ({ guests: null }),
}))

const roster = {
  hostname: null,
  unlinked: ['mac'],
  order: ['mac', 'guest'],
  items: [
    { name: 'guest', state: 'powered_off', canWake: true },
    { name: 'desk', state: 'connected' },
  ],
}
const client = new QueryClient({
  defaultOptions: { queries: { retry: false } },
})
afterEach(() => {
  cleanup()
  client.clear()
  vi.mocked(apiFetch).mockReset()
})
const renderEditor = () => {
  const close = vi.fn()
  render(
    <QueryClientProvider client={client}>
      <MyMachines open onClose={close} />
    </QueryClientProvider>,
  )
  return close
}
const click = (name: string) =>
  fireEvent.click(screen.getByRole('button', { name }))

it('keeps an unlinked first choice and never offers an old browser bookmark as a session target', async () => {
  vi.mocked(apiFetch).mockResolvedValueOnce({
    ...roster,
    browserHubs: [
      { host: 'mac', project: 'site', origin: 'https://mac.example.org' },
    ],
  })
  renderEditor()
  const status = await screen.findByRole('status')
  await waitFor(() => expect(status).toHaveTextContent('mac'))
  expect(status).toHaveTextContent('Not linked yet')
  expect(status).not.toHaveTextContent('guest')
  expect(screen.queryByRole('link')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Open shell on mac' })).toBeNull()
  expect(
    screen.getByRole('button', { name: 'Open shell on desk' }),
  ).toBeEnabled()
  expect(apiFetch).toHaveBeenCalledOnce()
})

it('requests a shell on the selected host with no preference change or browser navigation', async () => {
  vi.mocked(apiFetch).mockResolvedValueOnce(roster)
  const onRequest = vi.fn()
  renderHook(() => useNewSessionRequests(onRequest))
  const close = renderEditor()
  fireEvent.click(
    await screen.findByRole('button', { name: 'Open shell on guest' }),
  )
  expect(close).toHaveBeenCalledOnce()
  expect(onRequest).toHaveBeenCalledExactlyOnceWith(null, 'guest')
  expect(apiFetch).toHaveBeenCalledOnce()
})

it('opts in to Best available without replacing the existing order', async () => {
  vi.mocked(apiFetch)
    .mockResolvedValueOnce(roster)
    .mockResolvedValueOnce({ ...roster, bestAvailable: true, ranked: [] })
  const close = renderEditor()
  const option = await screen.findByRole('checkbox', { name: 'Best available' })
  expect(option).not.toBeChecked()
  expect(option).toHaveAccessibleDescription(
    /preferred order by response time, free CPU and memory/,
  )
  fireEvent.click(option)
  expect(screen.getByRole('status')).toHaveTextContent(
    'Compare online machines',
  )
  click('Save order')
  await waitFor(() => expect(close).toHaveBeenCalledOnce())
  expect(apiFetch).toHaveBeenLastCalledWith(
    '/api/session-hosts',
    expect.objectContaining({
      body: JSON.stringify({ order: roster.order, bestAvailable: true }),
    }),
    expect.any(String),
  )
})

it('keeps the preferred machine, previews the draft, and saves only the chosen order on the current account', async () => {
  vi.mocked(apiFetch)
    .mockResolvedValueOnce(roster)
    .mockResolvedValueOnce({ ...roster, order: ['desk', 'guest'] })
  const close = renderEditor()
  expect(await screen.findByText('Not linked')).toBeVisible()
  expect(screen.getByText('Off · Starts on demand')).toBeVisible()
  expect(screen.getByRole('status')).toHaveTextContent('mac')
  click('Add desk to preferred order')
  click('Move desk up')
  click('Remove mac from preferred order')
  expect(screen.getByRole('status')).toHaveTextContent('desk')
  expect(
    within(
      screen.getByRole('list', { name: 'Preferred machines' }),
    ).getAllByRole('listitem')[0],
  ).toHaveTextContent('desk')
  expect(apiFetch).toHaveBeenCalledTimes(1)
  click('Save order')
  await waitFor(() => expect(close).toHaveBeenCalledOnce())
  expect(apiFetch).toHaveBeenLastCalledWith(
    '/api/session-hosts',
    expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ order: ['desk', 'guest'] }),
    }),
    expect.any(String),
  )
  expect(
    client.getQueryData(['session-hosts', 'collaborator:guest@example.test']),
  ).toMatchObject({ order: ['desk', 'guest'] })
  expect(client.getQueryData(['hosts'])).toBeUndefined()
})

it('keeps the original ranking on save failure and permits correction or cancellation', async () => {
  vi.mocked(apiFetch)
    .mockResolvedValueOnce(roster)
    .mockRejectedValueOnce(new Error('That machine is no longer available'))
  const close = renderEditor()
  await screen.findByText('Not linked')
  click('Move mac down')
  click('Save order')
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'no longer available',
  )
  expect(
    client.getQueryData(['session-hosts', 'collaborator:guest@example.test']),
  ).toMatchObject({ order: roster.order })
  expect(close).not.toHaveBeenCalled()
  click('Cancel')
  expect(close).toHaveBeenCalledOnce()
})

it('refreshes live connection status without changing preferences or waking a VM', async () => {
  vi.mocked(apiFetch)
    .mockResolvedValueOnce(roster)
    .mockResolvedValueOnce({
      ...roster,
      unlinked: [],
      items: [...roster.items, { name: 'mac', state: 'connected' }],
    })
  renderEditor()
  await screen.findByText('Not linked')
  click('Refresh machines')
  await waitFor(() =>
    expect(
      screen.getByRole('button', { name: 'Open shell on mac' }),
    ).toBeVisible(),
  )
  expect(screen.getByRole('button', { name: 'Save order' })).toBeDisabled()
  expect(vi.mocked(apiFetch).mock.calls.map(([url]) => url)).toEqual([
    '/api/session-hosts?placement=1',
    '/api/session-hosts?placement=1',
  ])
})
