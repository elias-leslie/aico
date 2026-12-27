import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { SidebarFooter } from './SidebarFooter'

vi.mock('@/lib/hooks/use-auth-session', () => ({
  useAuthSession: () => ({
    email: 'owner@example.test',
    status: 'ready',
    isCollaborator: true,
    permissions: { linkPeerHub: true, interactiveTerminals: true },
  }),
}))

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const base = '/api/collab/my-releases'
const digest = 'a'.repeat(64)
const available = '2-111122223333'
const current = {
  installed: '1-111122223333',
  available,
  availableDigest: digest,
  state: 'Ready to update',
  enabled: true,
  mode: 'manual',
  busySessions: 2,
  canRollback: true,
  source: 'github',
}

function openUpdates() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SidebarFooter />
    </QueryClientProvider>,
  )
  expect(screen.queryByTestId('footer-usage')).toBeNull()
  expect(fetch).not.toHaveBeenCalled()
  fireEvent.click(
    screen.getByRole('button', { name: 'Aico updates for my machines' }),
  )
}

it('uses only the selected personal VM on the hub and queues the selected release without owner controls', async () => {
  const posted: string[] = []
  let queued = false
  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === base) return Response.json({ hosts: ['a', 'b'] })
      if (url === base + '/a')
        return Response.json({ ...current, mode: 'pinned', state: 'Pinned' })
      if (url === base + '/b')
        return Response.json({
          ...current,
          supportsLiveUpdate: true,
          queuedInstall: queued ? { id: available, digest } : null,
        })
      if (init?.method === 'POST') {
        posted.push(url)
        const action = url.split('/').pop()
        expect(JSON.parse(String(init.body))).toEqual(
          action === 'check' ? {} : { digest },
        )
        queued = action === 'install-when-idle'
        return Response.json({ op: { id: action, status: 'done', action } })
      }
      return Response.json({}, { status: 403 })
    },
  )
  vi.stubGlobal('fetch', fetchMock)
  openUpdates()
  expect(await screen.findByText('Aico · a')).toBeVisible()
  expect(screen.queryByTestId('aico-mode-selector')).toBeNull()
  expect(screen.queryByTestId('aico-release-rollback')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Install when idle' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'b' }))
  expect(await screen.findByText('Aico · b')).toBeVisible()
  expect(screen.getByTestId('aico-release-update')).toBeEnabled()
  expect(screen.getByTestId('aico-release-busy-note')).toHaveTextContent(
    'sessions can stay open',
  )
  fireEvent.click(
    screen.getByRole('button', { name: 'Check for Aico updates' }),
  )
  await waitFor(() => expect(posted).toEqual([base + '/b/check']))
  await waitFor(() =>
    expect(
      screen.getByRole('button', { name: 'Install when idle' }),
    ).toBeEnabled(),
  )
  fireEvent.click(screen.getByRole('button', { name: 'Install when idle' }))
  fireEvent.click(
    await screen.findByRole('button', { name: 'Cancel scheduled install' }),
  )
  expect(
    await screen.findByRole('button', { name: 'Install when idle' }),
  ).toBeVisible()
  expect(posted).toEqual([
    base + '/b/check',
    base + '/b/install-when-idle',
    base + '/b/cancel-install',
  ])
  expect(
    fetchMock.mock.calls.every(([url]) => String(url).startsWith(base)),
  ).toBe(true)
})

it('offers recovery on the same VM when the link is offline', async () => {
  let offline = true
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (input === base) return Response.json({ hosts: ['mine'] })
      if (input !== base + '/mine') return Response.json({}, { status: 403 })
      if (offline)
        return Response.json({ detail: 'Machine is offline.' }, { status: 503 })
      return Response.json({ ...current, busySessions: 0 })
    }),
  )
  openUpdates()
  expect(await screen.findByText(/mine · Machine is offline/)).toBeVisible()
  expect(screen.queryByTestId('aico-release-update')).toBeNull()
  offline = false
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  expect(await screen.findByTestId('aico-release-update')).toBeEnabled()
})

it('identifies a hosted VM without offering stale signed updates', async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ hosts: ['mine'] }))
    .mockResolvedValueOnce(
      Response.json({
        state: 'Disabled',
        mode: 'disabled',
        enabled: false,
        source: 'directory',
        managedByWorkstation: true,
        installedCommit: 'b'.repeat(40),
      }),
    )
  vi.stubGlobal('fetch', request)
  openUpdates()
  expect(await screen.findByText('Updated by the workstation')).toBeVisible()
  expect(screen.queryByText('Updates disabled')).toBeNull()
  expect(screen.queryByTestId('aico-release-check')).toBeNull()
  expect(screen.queryByTestId('aico-release-update')).toBeNull()
  expect(request).toHaveBeenCalledTimes(2)
})

it('distinguishes a missing release source and never installs from an unavailable one', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (input === base) return Response.json({ hosts: ['a', 'b'] })
      return Response.json(
        input === base + '/a'
          ? { state: 'Disabled', enabled: false, source: 'unconfigured' }
          : { state: 'Offline', enabled: true, source: 'github' },
      )
    }),
  )
  openUpdates()
  expect(await screen.findByText(/No signed Aico update source/)).toBeVisible()
  expect(screen.queryByTestId('aico-release-check')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'b' }))
  expect(await screen.findByText('Source offline')).toBeVisible()
  expect(screen.getByTestId('aico-release-check')).toBeEnabled()
  expect(screen.queryByTestId('aico-release-update')).toBeNull()
})

it.each([409, 502, 503])(
  'keeps the VM card through a restart (%i) and stops polling on completion',
  async (code) => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let reads = 0
    const request = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        if (input === base) return Response.json({ hosts: ['mine'] })
        expect(init?.method).not.toBe('POST')
        if (++reads === 1)
          return Response.json({
            ...current,
            busySessions: 0,
            activeOp: { id: 'op', action: 'update', status: 'running' },
          })
        if (reads === 2)
          return Response.json({ detail: 'Restarting' }, { status: code })
        return Response.json({
          ...current,
          installed: available,
          state: 'Current',
          availableDigest: null,
        })
      },
    )
    vi.stubGlobal('fetch', request)
    openUpdates()
    expect(await screen.findByText('Aico · mine')).toBeVisible()
    await act(async () => vi.advanceTimersByTimeAsync(5200))
    expect(screen.getByText(/Reconnecting to the VM/)).toBeVisible()
    expect(screen.getByTestId('aico-release-check')).toBeDisabled()
    expect(screen.getByText('Aico · mine')).toBeVisible()
    await act(async () => vi.advanceTimersByTimeAsync(5200))
    expect(screen.getByText('Current')).toBeVisible()
    await act(async () => vi.advanceTimersByTimeAsync(16000))
    expect(reads).toBe(3)
  },
)

it('polls a queued install, hides prior status on access loss, and never replays an action', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ hosts: ['mine'] }))
    .mockResolvedValueOnce(
      Response.json({ ...current, queuedInstall: { id: available, digest } }),
    )
    .mockResolvedValueOnce(
      Response.json({ detail: 'Access revoked' }, { status: 403 }),
    )
  vi.stubGlobal('fetch', request)
  openUpdates()
  expect(
    await screen.findByRole('button', { name: 'Cancel scheduled install' }),
  ).toBeVisible()
  await act(async () => vi.advanceTimersByTimeAsync(15500))
  expect(screen.getByText(/Access revoked/)).toBeVisible()
  expect(screen.queryByText('Aico · mine')).toBeNull()
  await act(async () => vi.advanceTimersByTimeAsync(31000))
  expect(request).toHaveBeenCalledTimes(3)
})

it('can refresh a disabled VM without starting a release check or offering the deferred rollback as an update', async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ hosts: ['mine'] }))
    .mockResolvedValueOnce(
      Response.json({
        state: 'Disabled',
        enabled: false,
        source: 'unconfigured',
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        ...current,
        state: 'Deferred',
        available: current.installed,
        availableDigest: null,
      }),
    )
  vi.stubGlobal('fetch', request)
  openUpdates()
  fireEvent.click(await screen.findByRole('button', { name: 'Refresh status' }))
  expect(await screen.findByText('Deferred (busy)')).toBeVisible()
  expect(screen.queryByTestId('aico-release-update')).toBeNull()
  expect(screen.getByTestId('aico-release-version')).not.toHaveTextContent(
    'Available',
  )
  expect(request.mock.calls.every(([, init]) => !init?.method)).toBe(true)
})

it('distinguishes a standby hub from a missing link and does not reach any VM', async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ hosts: [], standby: true }))
  vi.stubGlobal('fetch', request)
  openUpdates()
  expect(await screen.findByText(/standby hub/)).toBeVisible()
  expect(request).toHaveBeenCalledTimes(1)
  expect(screen.queryByTestId('aico-release-check')).toBeNull()
})

it('rechecks a cached Current once when opening a manual guest without installing', async () => {
  const posts: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (input === base) return Response.json({ hosts: ['mine'] })
      if (init?.method === 'POST') {
        posts.push(String(input))
        return Response.json({
          op: { id: 'op', action: 'check', status: 'done' },
        })
      }
      return Response.json(
        posts.length
          ? current
          : {
              ...current,
              state: 'Current',
              available: current.installed,
              availableDigest: null,
            },
      )
    }),
  )
  openUpdates()
  expect(
    await screen.findByRole('button', { name: 'Install when idle' }),
  ).toBeEnabled()
  expect(posts).toEqual([base + '/mine/check'])
})
