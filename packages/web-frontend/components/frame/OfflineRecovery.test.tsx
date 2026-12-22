import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Providers } from '@/app/providers'
import {
  markFailed,
  resetServerReachForTest,
  watchServerReach,
} from '@/lib/frame/server-reach'
import { useProjectOverview } from '@/lib/hooks/use-projects'
import { useStatus } from '@/lib/hooks/use-status'
import { useTerminalSessions } from '@/lib/hooks/use-terminal-sessions'
import { OfflineStrip } from './OfflineStrip'

vi.mock('@/lib/hooks/use-auth-session', () => ({
  useAuthSession: () => ({
    status: 'ready',
    role: 'collaborator',
    email: 'member@example.org',
  }),
}))

function WindowWithSessions() {
  const { sessions } = useTerminalSessions()
  return (
    <>
      <OfflineStrip />
      <span>Sessions {sessions.length}</span>
    </>
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  onlineManager.setOnline(true)
  resetServerReachForTest()
})

it.each(['normal recovery', 'offline signal', 'stalled first read'])(
  'Retry restores the PWA without reopening after %s',
  async (reason) => {
    const client = new QueryClient({
      defaultOptions: { queries: { networkMode: 'online', retry: false } },
    })
    const stop = watchServerReach(client)
    const network = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockImplementation(async () =>
        Response.json({ items: [{ id: 'kept' }] }),
      )
    vi.stubGlobal('fetch', network)
    const page = render(
      <QueryClientProvider client={client}>
        <WindowWithSessions />
      </QueryClientProvider>,
    )
    try {
      const retry = await screen.findByRole('button', { name: 'Retry' })
      if (reason === 'offline signal') {
        vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
        act(() => onlineManager.setOnline(false))
      } else if (reason === 'stalled first read') {
        network.mockImplementationOnce(() => new Promise<Response>(() => {}))
        act(() => {
          void client.refetchQueries({ type: 'active' })
        })
        expect(network).toHaveBeenCalledTimes(2)
      }
      await act(async () => {
        fireEvent.click(retry)
      })
      expect(network).toHaveBeenCalledTimes(
        reason === 'stalled first read' ? 3 : 2,
      )
      if (reason === 'stalled first read') {
        expect(network.mock.calls[1]?.[1]?.signal?.aborted).toBe(true)
      }
      await screen.findByText('Sessions 1')
      if (reason === 'offline signal')
        expect(onlineManager.isOnline()).toBe(false)
      expect(screen.queryByTestId('offline-strip')).toBeNull()
    } finally {
      page.unmount()
      stop()
      client.clear()
    }
  },
)

it.each(['window shown', 'app icon', 'window focused', 'shown then focused'])(
  'recovers a stalled session list on %s without another click',
  async (wake) => {
    const setConsumer = vi.fn()
    const fresh = Promise.withResolvers<Response>()
    vi.stubGlobal('launchQueue', { setConsumer })
    const network = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ items: [{ id: 'cached' }] }))
      .mockImplementationOnce(() => new Promise<Response>(() => {}))
      .mockImplementation(async () => (await fresh.promise).clone())
    vi.stubGlobal('fetch', network)
    const page = render(
      <Providers>
        <WindowWithSessions />
      </Providers>,
    )
    try {
      await screen.findByText('Sessions 1')
      const launch = () =>
        setConsumer.mock.calls[0][0]({ targetURL: location.origin + '/' })
      act(() => {
        launch()
      })
      expect(network).toHaveBeenCalledTimes(1)
      act(() => markFailed())
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      })
      expect(network).toHaveBeenCalledTimes(2)
      const visibility = vi.spyOn(document, 'visibilityState', 'get')
      const shown = wake === 'window shown' || wake === 'shown then focused'
      if (shown) {
        visibility.mockReturnValue('hidden')
        act(() => {
          document.dispatchEvent(
            new Event('visibilitychange', { bubbles: true }),
          )
        })
        expect(network).toHaveBeenCalledTimes(2)
        visibility.mockReturnValue('visible')
      }
      await act(async () => {
        if (shown)
          document.dispatchEvent(
            new Event('visibilitychange', { bubbles: true }),
          )
        else if (wake === 'app icon') launch()
        else window.dispatchEvent(new Event('focus'))
      })
      if (wake === 'shown then focused') {
        await act(async () => {
          window.dispatchEvent(new Event('focus'))
        })
        await act(async () => {
          launch()
        })
      }
      expect(network).toHaveBeenCalledTimes(3)
      expect(network.mock.calls[1]?.[1]?.signal?.aborted).toBe(true)
      if (wake === 'window focused') {
        await act(async () => {
          window.dispatchEvent(new Event('blur'))
          window.dispatchEvent(new Event('focus'))
        })
        expect(network.mock.calls[2]?.[1]?.signal?.aborted).toBe(true)
        expect(network).toHaveBeenCalledTimes(4)
      }
      await act(async () => {
        fresh.resolve(
          Response.json({ items: [{ id: 'cached' }, { id: 'new' }] }),
        )
      })
      await screen.findByText('Sessions 2')
      expect(screen.queryByTestId('offline-strip')).toBeNull()
    } finally {
      page.unmount()
    }
  },
)

function ProjectsWindow() {
  const projects = useProjectOverview()
  return (
    <>
      <WindowWithSessions />
      <span>Projects {projects.data?.length}</span>
    </>
  )
}

it('resumes paused projects and a queued edit once after a missed online event and a real hub reply', async () => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { networkMode: 'online', retry: false, staleTime: 30000 },
      mutations: { networkMode: 'online' },
    },
  })
  const stop = watchServerReach(client)
  onlineManager.setOnline(false)
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
  let available = false
  const network = vi.fn<typeof fetch>(async (url) => {
    if (!available) throw new TypeError('Failed to fetch')
    return Response.json(
      url === '/api/projects/overview' ? [{ id: 'site' }] : { items: [] },
    )
  })
  vi.stubGlobal('fetch', network)
  const page = render(
    <QueryClientProvider client={client}>
      <ProjectsWindow />
    </QueryClientProvider>,
  )
  try {
    const retry = await screen.findByRole('button', { name: 'Retry' })
    const save = vi.fn(async () => true)
    const edit = client.getMutationCache().build(client, { mutationFn: save })
    await act(async () => {
      void edit.execute(undefined)
    })
    expect(edit.state.isPaused).toBe(true)
    online.mockReturnValue(true)
    await act(async () => {
      client.setQueryData(['status'], { machine: 'cached' })
      fireEvent.click(retry)
    })
    expect(onlineManager.isOnline()).toBe(false)
    expect(save).not.toHaveBeenCalled()
    expect(screen.getByTestId('offline-strip')).toBeInTheDocument()
    available = true
    await act(async () => {
      fireEvent.click(retry)
    })
    expect(screen.queryByTestId('offline-strip')).toBeNull()
    await screen.findByText('Projects 1')
    expect(save).toHaveBeenCalledTimes(1)
    expect(
      network.mock.calls.filter(([url]) => url === '/api/projects/overview'),
    ).toHaveLength(1)
  } finally {
    page.unmount()
    stop()
    client.clear()
  }
})

function StatusWindow() {
  const { view } = useStatus()
  return (
    <>
      <OfflineStrip />
      <span>{view?.machine}</span>
    </>
  )
}

it('Retry retains the last status through another failure and can replace a hung retry while offline', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retryDelay: 0 } },
  })
  client.setQueryData(['status'], { machine: 'cached' })
  const stop = watchServerReach(client)
  const network = vi
    .fn<typeof fetch>()
    .mockRejectedValue(new TypeError('Failed to fetch'))
  vi.stubGlobal('fetch', network)
  const page = render(
    <QueryClientProvider client={client}>
      <StatusWindow />
    </QueryClientProvider>,
  )
  try {
    const retry = await screen.findByRole('button', { name: 'Retry' })
    expect(screen.getByText('cached')).toBeInTheDocument()
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    act(() => onlineManager.setOnline(false))
    network.mockImplementationOnce(() => new Promise<Response>(() => {}))
    await act(async () => {
      fireEvent.click(retry)
    })
    const stalled = network.mock.calls.at(-1)?.[1]?.signal
    expect(stalled?.aborted).toBe(false)
    expect(screen.getByText('cached')).toBeInTheDocument()
    network.mockResolvedValueOnce(Response.json({ machine: 'restored' }))
    await act(async () => {
      fireEvent.click(retry)
    })
    expect(stalled?.aborted).toBe(true)
    await screen.findByText('restored')
    expect(screen.queryByTestId('offline-strip')).toBeNull()
    expect(onlineManager.isOnline()).toBe(false)
  } finally {
    page.unmount()
    stop()
    client.clear()
  }
})
