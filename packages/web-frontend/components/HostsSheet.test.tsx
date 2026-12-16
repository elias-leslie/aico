import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAicoReleaseForTest } from '@/lib/hooks/use-aico-release'
import { useSignInWatch, watchSignIn } from '@/lib/hooks/use-host-admin'
import { HostsSheet } from './HostsSheet'

vi.mock('@/lib/hooks/use-media-query', () => ({ useMediaQuery: () => true }))

type Json = Record<string, unknown>
const state = vi.hoisted(() => ({
  hosts: [] as Json[],
  sync: [] as Json[],
  peers: [] as Json[],
  posts: [] as Array<{ url: string; body: Json }>,
  answers: [] as Array<{ status: number; body: Json }>,
}))

function stubFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input)
      const reply = (status: number, body: Json) =>
        new Response(JSON.stringify(body), { status })
      if (init?.method === 'POST') {
        state.posts.push({ url, body: JSON.parse(String(init.body)) })
        const next = state.answers.shift() ?? { status: 200, body: {} }
        return reply(next.status, next.body)
      }
      if (url === '/api/hosts') return reply(200, { items: state.hosts })
      if (url === '/api/sync/status') return reply(200, { items: state.sync })
      if (url === '/api/collab/releases/peers') {
        return reply(200, {
          local: {
            name: 'davion-sidarli',
            commit: 'abcd1234ef567890',
            sequence: 3,
            teamVersion: 2,
            mode: 'disabled',
          },
          peers: state.peers,
        })
      }
      return reply(404, { detail: 'not found' })
    }),
  )
}

const host = (over: Json = {}): Json => ({
  name: 'agent-work',
  state: 'connected',
  since: 1,
  sessions: 0,
  error: null,
  wake: null,
  ...over,
})

function renderSheet() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const onOpenChange = vi.fn()
  render(
    <QueryClientProvider client={client}>
      <HostsSheet open onOpenChange={onOpenChange} />
    </QueryClientProvider>,
  )
  return { client, onOpenChange }
}

describe('HostsSheet', () => {
  beforeEach(() => {
    resetAicoReleaseForTest()
    state.hosts = []
    state.sync = []
    state.peers = []
    state.posts = []
    state.answers = []
    stubFetch()
  })

  afterEach(() => {
    resetAicoReleaseForTest()
  })

  it('says it is loading, then that no other hosts exist', async () => {
    renderSheet()
    expect(screen.getByText('Loading hosts…')).toBeInTheDocument()
    expect(await screen.findByText(/No other hosts/)).toBeInTheDocument()
  })

  it('says when the hosts could not be loaded', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 502 })),
    )
    renderSheet()
    expect(await screen.findByText(/Couldn’t load hosts/)).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Try again' }),
    ).toBeInTheDocument()
  })

  it('links to Settings -> Providers and Logins without embedding duplicate per-host tool logins', async () => {
    state.hosts = [host({ state: 'offline', error: 'ssh: no route' })]
    renderSheet()
    expect(await screen.findByTestId('host-status')).toHaveTextContent(
      'Offline',
    )
    expect(screen.getByRole('link', { name: 'AI providers' })).toHaveAttribute(
      'href',
      '/ai-providers',
    )
    expect(screen.getByRole('link', { name: 'Logins' })).toHaveAttribute(
      'href',
      '/logins',
    )
    expect(screen.queryByText('Checking sign-in…')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Power on' }))
    await waitFor(() =>
      expect(state.posts).toEqual([
        { url: '/api/hosts/agent-work/power', body: { action: 'on' } },
      ]),
    )
  })

  it('shows sync status and powered-off state without noisy connection errors', async () => {
    state.hosts = [
      host({
        state: 'powered_off',
        error:
          'connect ECONNREFUSED /run/user/1000/tether/default/control.sock',
      }),
    ]
    state.sync = [
      {
        name: 'agent-work',
        state: 'paused',
        lastSyncAt: 1,
        skewMs: 12_000,
        reason: 'The two Aico versions have different databases.',
      },
    ]
    renderSheet()
    expect(await screen.findByTestId('host-status')).toHaveTextContent(
      'Powered off',
    )
    expect(screen.queryByText(/ECONNREFUSED/)).toBeNull()
    expect(screen.getByTestId('host-sync')).toHaveAttribute('data-warn', 'true')
  })

  it('asks before trusting a changed machine and before powering off a host with sessions', async () => {
    state.hosts = [host({ state: 'identity_changed' })]
    const first = renderSheet()
    fireEvent.click(await screen.findByRole('button', { name: 'Trust' }))
    const trustDialog = await screen.findByTestId('confirm-dialog')
    fireEvent.click(within(trustDialog).getByTestId('confirm-dialog-confirm'))
    await waitFor(() =>
      expect(state.posts).toEqual([
        { url: '/api/hosts/agent-work/trust', body: {} },
      ]),
    )
    first.client.clear()

    state.posts = []
    state.hosts = [host({ sessions: 2 })]
    renderSheet()
    fireEvent.click(await screen.findByRole('button', { name: 'Power off' }))
    const offDialog = await screen.findByTestId('confirm-dialog')
    fireEvent.click(within(offDialog).getByTestId('confirm-dialog-confirm'))
    await waitFor(() =>
      expect(state.posts).toEqual([
        {
          url: '/api/hosts/agent-work/power',
          body: { action: 'off', force: true },
        },
      ]),
    )
  })

  it('offers Power off anyway on 409 and hides Power off when canSleep is false', async () => {
    state.hosts = [host({ canSleep: false })]
    const { client } = renderSheet()
    await screen.findByRole('link', { name: 'AI providers' })
    expect(screen.queryByRole('button', { name: 'Power off' })).toBeNull()
    client.clear()

    state.hosts = [host({ sessions: 0 })]
    state.answers = [
      { status: 409, body: { detail: '1 session is running on agent-work' } },
      { status: 200, body: { host: 'agent-work', state: 'powering_off' } },
    ]
    renderSheet()
    fireEvent.click(await screen.findByRole('button', { name: 'Power off' }))
    const dialog = await screen.findByTestId('confirm-dialog')
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Power off anyway' }),
    )
    await waitFor(() => expect(state.posts).toHaveLength(2))
    expect(state.posts[1]?.body).toEqual({ action: 'off', force: true })
  })

  it('shows compact Aico drift chips on connected hosts and keeps powered-off hosts calm', async () => {
    state.hosts = [
      host({ name: 'aico', state: 'connected' }),
      host({ name: 'collab-nate-mbp', state: 'connected' }),
      host({ name: 'agent-work', state: 'powered_off' }),
    ]
    state.peers = [
      {
        name: 'aico',
        hostname: 'aico',
        kind: 'standby',
        online: true,
        hostState: 'connected',
        managedByOwner: true,
        canRemoteUpdate: true,
        drift: 'behind',
        installedCommit: '1111222233334444',
        installedSequence: 2,
        teamVersion: 1,
        mode: 'auto',
        pinReason: null,
        available: '3-abcd1234',
        observedAt: '2026-12-16T12:00:00Z',
        detail: '',
        activeOp: null,
      },
      {
        name: 'collab-nate-mbp',
        hostname: 'collab-nate-mbp',
        kind: 'collaborator-vm',
        online: true,
        hostState: 'connected',
        managedByOwner: false,
        canRemoteUpdate: false,
        drift: 'unknown',
        installedCommit: null,
        installedSequence: null,
        teamVersion: null,
        mode: null,
        pinReason: null,
        available: null,
        observedAt: null,
        detail: '',
        activeOp: null,
      },
      {
        name: 'agent-work',
        hostname: 'agent-work',
        kind: 'worker',
        online: false,
        hostState: 'powered_off',
        managedByOwner: true,
        canRemoteUpdate: false,
        drift: 'offline',
        installedCommit: null,
        installedSequence: null,
        teamVersion: null,
        mode: null,
        pinReason: null,
        available: null,
        observedAt: null,
        detail: '',
        activeOp: null,
      },
    ]

    renderSheet()
    expect(await screen.findByTestId('host-release-aico')).toHaveTextContent(
      'Aico behind',
    )
    expect(
      screen.getByTestId('host-release-collab-nate-mbp'),
    ).toHaveTextContent('Aico unknown')
    expect(screen.queryByTestId('host-release-agent-work')).toBeNull()
  })
})

describe('useSignInWatch', () => {
  it('re-checks the host once its sign-in session ends', () => {
    const queryClient = new QueryClient()
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
    watchSignIn('s1', 'agent-work', queryClient)
    const alive = [{ id: 's1', is_alive: true }]
    const { rerender } = renderHook(
      ({ sessions }) => useSignInWatch(sessions, true),
      { initialProps: { sessions: alive } },
    )
    expect(invalidate).not.toHaveBeenCalled()
    rerender({ sessions: [] })
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ['host-logins', 'agent-work'],
    })
  })
})
