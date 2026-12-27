import type { TeamRequest } from '@aico/shared/team-threads'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { resetAuthSessionForTest } from '@/lib/hooks/use-auth-session'
import { NeedsYouLauncher, NeedsYouPage, NeedsYouSection } from './NeedsYou'

vi.mock('@/lib/hooks/use-session-attention', () => ({
  useSessionAttention: () => ({ waitingNoAsk: 0 }),
}))

afterEach(() => {
  vi.unstubAllGlobals()
  resetAuthSessionForTest()
})

const requests = ['Review notes', 'Check the map'].map(
  (title, i): TeamRequest => ({
    project: 'test/site',
    projectName: 'Pilot',
    threadId: 'thread-' + i,
    title,
    from: 'Alex',
    at: i,
  }),
)

function show(role: 'owner' | 'collaborator') {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  if (role === 'collaborator') {
    client.setQueryData(['owner-approvals'], {
      state: 'ok',
      taps: [{ id: 'secret', title: 'Private grant' }],
    })
    client.setQueryData(
      ['asks', 'personal', 'owner', null],
      [{ id: 'secret', question: 'Private question', state: 'open' }],
    )
  }
  const urls: string[] = []
  const fetch = vi.fn(async (url: string) => {
    urls.push(url)
    if (url === '/api/auth/session')
      return Response.json({ enabled: true, role })
    if (url === '/api/team/requests') return Response.json({ requests })
    if (url === '/api/asks?state=open' && role === 'collaborator')
      return Response.json({ asks: [] })
    if (url === '/api/approvals')
      return Response.json({ state: 'ok', taps: [] })
    return Response.json({}, { status: 503 })
  })
  vi.stubGlobal('fetch', fetch)
  render(
    <QueryClientProvider client={client}>
      <NeedsYouLauncher />
      <NeedsYouSection />
      <NeedsYouPage />
    </QueryClientProvider>,
  )
  return { urls, client }
}

it('lists each personal request in a room once and never reads owner-only questions or grants for a collaborator', async () => {
  const { urls, client } = show('collaborator')
  const pill = screen.getByTestId('needs-you-pill')
  await waitFor(() => expect(pill).toHaveAttribute('data-count', '2'))
  expect(pill).toHaveAccessibleName(/2 Team requests/)
  const section = within(screen.getByTestId('needs-you-section'))
  fireEvent.click(section.getByRole('button', { name: /Needs you/ }))
  const replace = vi.fn()
  vi.stubGlobal(
    'open',
    vi.fn(() => ({ location: { pathname: '', replace }, focus: vi.fn() })),
  )
  for (const container of [
    section,
    within(screen.getByTestId('needs-you-panel')),
  ]) {
    const rows = container.getAllByRole('listitem')
    expect(rows).toHaveLength(2)
    const thread = container.getByRole('link', { name: /Check the map/ })
    const href = '/team?project=test%2Fsite&thread=thread-1'
    expect(thread).toHaveAttribute('href', href)
    fireEvent.click(thread)
    expect(replace).toHaveBeenCalledWith(href)
  }
  expect(screen.queryByText(/Private|Answered/)).toBeNull()
  expect(new Set(urls)).toEqual(
    new Set([
      '/api/auth/session',
      '/api/team/requests',
      '/api/asks?state=open',
    ]),
  )
  client.setQueryData(
    ['team-requests', null, 'collaborator'],
    requests.slice(1),
  )
  await waitFor(() => expect(pill).toHaveAttribute('data-count', '1'))
})

it('keeps personal Team requests visible when private questions fail', async () => {
  show('owner')
  const page = within(screen.getByTestId('needs-you-panel'))
  await page.findByText(/Couldn’t load questions/)
  expect(await page.findByRole('link', { name: /Review notes/ })).toBeVisible()
  expect(page.getByRole('link', { name: 'Answered' })).toBeVisible()
})

it('removes stale requests and their count after access is denied', async () => {
  const { client } = show('collaborator')
  await waitFor(() =>
    expect(
      within(screen.getByTestId('needs-you-panel')).getByRole('link', {
        name: /Check the map/,
      }),
    ).toBeVisible(),
  )
  const page = within(screen.getByTestId('needs-you-panel'))
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({}, { status: 403 }))
  await client.invalidateQueries({ queryKey: ['team-requests'] })
  await page.findByText(/Couldn’t refresh Team requests/)
  expect(page.queryAllByRole('link')).toHaveLength(0)
  expect(screen.getByTestId('needs-you-pill')).toHaveAttribute(
    'data-count',
    '0',
  )
})
