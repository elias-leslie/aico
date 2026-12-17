import { onlineManager } from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useHosts } from '@/lib/hooks/use-hosts'
import { useUpdateProjectSettings } from '@/lib/hooks/use-projects'
import { Providers } from './providers'

afterEach(() => {
  cleanup()
  onlineManager.setOnline(true)
  vi.unstubAllGlobals()
})

async function openOffline(origin: string) {
  vi.stubGlobal('location', new URL(origin))
  let hostname = 'workstation'
  const fetch = vi.fn(async (url: string) =>
    Response.json(
      url === '/api/session-hosts?placement=1'
        ? { hostname, items: [] }
        : { id: 'site', name: 'Local edit' },
    ),
  )
  vi.stubGlobal('fetch', fetch)
  const { result } = renderHook(
    () => ({
      hosts: useHosts(true, false, 'owner'),
      edit: useUpdateProjectSettings('site'),
    }),
    { wrapper: Providers },
  )
  await waitFor(() => expect(result.current.hosts.hostname).toBe('workstation'))
  act(() => {
    window.dispatchEvent(new Event('offline'))
  })
  hostname = 'local-guest'
  fetch.mockClear()
  await act(async () => {
    void result.current.hosts.refetch()
    result.current.edit.mutate({ name: 'Local edit' })
  })
  return { fetch, result }
}

it.each(['http://localhost:3002', 'http://127.0.0.1:3012'])(
  'keeps the launch picker and project edits working at %s after internet loss',
  async (origin) => {
    const { fetch, result } = await openOffline(origin)
    expect(onlineManager.isOnline()).toBe(false)
    expect(fetch).toHaveBeenCalledWith(
      '/api/session-hosts?placement=1',
      expect.anything(),
    )
    expect(fetch).toHaveBeenCalledWith(
      '/api/projects/site',
      expect.objectContaining({ method: 'PATCH' }),
    )
    await waitFor(() =>
      expect(result.current.hosts.hostname).toBe('local-guest'),
    )
    await waitFor(() => expect(result.current.edit.isSuccess).toBe(true))
  },
)

it('continues to pause requests on a remote hub until reconnect', async () => {
  const { fetch, result } = await openOffline('https://aico.example.org')
  expect(fetch).not.toHaveBeenCalled()
  act(() => {
    window.dispatchEvent(new Event('online'))
  })
  await waitFor(() => expect(result.current.edit.isSuccess).toBe(true))
  await waitFor(() => expect(result.current.hosts.hostname).toBe('local-guest'))
})
