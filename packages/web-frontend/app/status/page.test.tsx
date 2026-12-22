import type { StatusAsset, StatusAssets } from '@aico/shared/status-assets'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api-fetch'
import StatusRoute from './page'

const session = vi.hoisted(() => ({
  status: 'ready',
  role: 'collaborator',
  email: 'collaborator@example.com',
  query: 'project=demo',
  fetch: vi.fn(),
  ownerStatus: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(session.query),
}))
vi.mock('@/lib/hooks/use-auth-session', () => ({
  useAuthSession: () => session,
  retryAuthSession: vi.fn(),
}))
vi.mock('@/lib/api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api-fetch')>()),
  apiFetch: session.fetch,
}))
vi.mock('@/lib/hooks/use-status', () => ({
  useStatus: session.ownerStatus,
}))
vi.mock('@/components/status/StatusPage', () => ({
  StatusChecks: ({ kind }: { kind: string }) => <h2>Owner checks · {kind}</h2>,
}))
vi.mock('@/components/machines/MachinesPage', () => ({
  MachinesPage: () => <h1>Machines</h1>,
}))
vi.mock('@/components/monitoring/MonitoringPage', () => ({
  MonitoringPage: () => <h1>Monitoring</h1>,
}))
vi.mock('@/components/quota/QuotaPage', () => ({
  QuotaPage: () => <h1>Quota</h1>,
}))

const site: StatusAsset = {
  id: 'demo/site',
  label: 'Project website',
  kind: 'endpoint',
  state: 'ok',
  source: 'Monitoring',
  detail: 'The public site responded.',
  network: { type: 'public', responseMs: 150 },
}
const unchecked: StatusAsset = {
  ...site,
  id: 'demo/review',
  label: 'Review website',
  state: 'unknown',
  network: { type: 'unmonitored' },
}
const check: StatusAsset = {
  id: 'demo/check/restore',
  label: 'Restore check',
  kind: 'check',
  state: 'warn',
  source: 'Project routine',
  detail: 'A new restore has not finished.',
}
const project: StatusAssets = {
  scope: 'project',
  project: 'demo',
  hub: 'Demo',
  generatedAt: '2026-12-22T18:00:00Z',
  assets: [site, unchecked, check],
}

function show() {
  const client = new QueryClient({
    defaultOptions: { queries: { retryDelay: 0 } },
  })
  const page = () => (
    <QueryClientProvider client={client}>
      <StatusRoute />
    </QueryClientProvider>
  )
  const rendered = render(page())
  return { client, refresh: () => rendered.rerender(page()) }
}

beforeEach(() => {
  session.status = 'ready'
  session.role = 'collaborator'
  session.query = 'project=demo'
  session.fetch.mockReset()
  session.fetch.mockImplementation(async (url: string) => {
    if (url === '/api/status/assets?project=demo') return project
    if (url === '/api/status/assets/history?id=demo%2Fsite&project=demo')
      return {
        count: 1,
        uptime: 100,
        medianMs: 150,
        p95Ms: 150,
        points: [
          { at: Date.parse(project.generatedAt) / 1000, state: 'ok', ms: 150 },
        ],
      }
    throw new Error(`Unexpected request ${url}`)
  })
  session.ownerStatus.mockReset()
  session.ownerStatus.mockReturnValue({})
})

describe('Status access', () => {
  it('waits for auth before loading scoped endpoint history and does not ask for an unmonitored site', async () => {
    session.status = 'checking'
    const { refresh } = show()
    expect(session.fetch).not.toHaveBeenCalled()
    session.status = 'ready'
    refresh()
    expect(
      await screen.findByRole('img', { name: /Response time over 24 hours/ }),
    ).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: /Review website/ }))
    expect(screen.getByText('No uptime calculation')).toBeVisible()
    expect(session.fetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/status/assets?project=demo',
      '/api/status/assets/history?id=demo%2Fsite&project=demo',
    ])
    expect(session.ownerStatus).not.toHaveBeenCalled()
  })

  it('shows scoped project checks without mounting the owner checks', async () => {
    session.query = 'project=demo&tab=checks&issues=1'
    show()
    expect(
      await screen.findByRole('button', { name: /Restore check/ }),
    ).toBeVisible()
    expect(screen.queryByRole('button', { name: /Project website/ })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Monitoring' })).toBeNull()
    expect(session.ownerStatus).not.toHaveBeenCalled()
  })

  it('does not count missing availability probes as live incidents', async () => {
    session.query = 'project=demo&tab=checks'
    show()
    expect(await screen.findByText('1 to check')).toBeVisible()
    expect(screen.queryByRole('button', { name: /Review website/ })).toBeNull()
  })

  it('hides the old project data when access is refused on refresh', async () => {
    const { client } = show()
    await screen.findByRole('button', { name: /Project website/ })
    session.fetch.mockRejectedValue(new ApiError('Forbidden', 403))
    await act(() => client.invalidateQueries({ queryKey: ['status-assets'] }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This project’s status isn’t available.',
    )
    expect(screen.queryByRole('button', { name: /Project website/ })).toBeNull()
  })

  it.each([
    '',
    'project=demo&view=monitoring',
    'project=demo&kind=machine',
    'project=demo&q=usage',
  ])(
    'blocks an unscoped or owner-only address for a collaborator (%s)',
    (query) => {
      session.query = query
      show()
      expect(screen.getByText('Open Status from your project.')).toBeVisible()
      expect(session.fetch).not.toHaveBeenCalled()
      expect(session.ownerStatus).not.toHaveBeenCalled()
    },
  )

  it.each([
    ['view=monitoring', 'Monitoring'],
    ['kind=machine', 'Machines'],
    ['q=usage', 'Quota'] as const,
  ])('preserves the owner address %s', (query, heading) => {
    session.role = 'owner'
    session.query = query
    show()
    expect(screen.getByRole('heading', { name: heading })).toBeVisible()
    expect(session.fetch).not.toHaveBeenCalled()
  })

  it('opens owner check filters at the existing URL', () => {
    session.role = 'owner'
    session.query = 'kind=backup'
    show()
    expect(
      screen.getByRole('heading', { name: 'Owner checks · backup' }),
    ).toBeVisible()
  })
})
