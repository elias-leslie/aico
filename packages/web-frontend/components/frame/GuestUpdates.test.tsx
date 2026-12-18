import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { SidebarFooter } from './SidebarFooter'

vi.mock('@/lib/hooks/use-auth-session', () => ({
  useAuthSession: () => ({
    email: 'owner@example.test',
    status: 'ready',
    isCollaborator: true,
  }),
}))

afterEach(() => vi.unstubAllGlobals())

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
  expect(screen.getByTestId('aico-release-update')).toBeDisabled()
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
