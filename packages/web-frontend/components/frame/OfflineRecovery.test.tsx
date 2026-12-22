import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import {
  resetServerReachForTest,
  watchServerReach,
} from '@/lib/frame/server-reach'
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
