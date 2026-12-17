import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { apiFetch } from '../api-fetch'
import { type HostRoster, useHosts } from './use-hosts'

vi.mock('../api-fetch', () => ({ apiFetch: vi.fn() }))
afterEach(() => {
  vi.mocked(apiFetch).mockReset()
})

it('watches a fixed launch without requesting fresh rankings', async () => {
  const client = new QueryClient()
  vi.mocked(apiFetch).mockResolvedValueOnce({ hostname: 'lab', items: [] })
  const { result, unmount } = renderHook(() => useHosts(true, true, 'owner'), {
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children),
  })
  await waitFor(() => expect(result.current.hostname).toBe('lab'))
  expect(vi.mocked(apiFetch).mock.calls.at(-1)?.[0]).toBe(
    '/api/session-hosts?placement=1&rank=0',
  )
  unmount()
  client.clear()
})

it('refreshes placement immediately after a failed start without reviving an old ranking', async () => {
  const client = new QueryClient()
  const lab = { name: 'lab', state: 'connected' as const }
  const ranking = (host: string) => [
    { host, projects: ['site'], measured: true },
  ]
  const updated = { bestAvailable: true, items: [lab], ranked: [] }
  let finish!: (next: HostRoster) => void
  vi.mocked(apiFetch)
    .mockResolvedValueOnce({
      bestAvailable: true,
      items: [lab, { name: 'old', state: 'connected' }],
      ranked: ranking('old'),
    })
    .mockResolvedValueOnce(updated)
    .mockReturnValueOnce(
      new Promise<HostRoster>((resolve) => {
        finish = resolve
      }),
    )
  const { result, rerender, unmount } = renderHook(
    (starting: boolean) => useHosts(true, starting, 'owner'),
    {
      initialProps: false,
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children),
    },
  )
  await waitFor(() => expect(result.current.ranked).toEqual(ranking('old')))
  rerender(true)
  expect(result.current.isLoading).toBe(false)
  expect(result.current.hosts).toContainEqual(lab)
  expect(result.current.ranked).toEqual([])
  await act(async () => {
    await result.current.refetch()
  })
  await waitFor(() => expect(result.current.hosts).toEqual([lab]))
  rerender(false)
  expect(vi.mocked(apiFetch).mock.calls.map(([path]) => path)).toEqual([
    '/api/session-hosts?placement=1',
    '/api/session-hosts?placement=1&rank=0',
    '/api/session-hosts?placement=1',
  ])
  expect(result.current.isLoading).toBe(false)
  expect(result.current.hosts).toEqual([lab])
  expect(result.current.ranked).toEqual([])
  finish({ ...updated, ranked: ranking('lab') })
  await waitFor(() => expect(result.current.ranked).toEqual(ranking('lab')))
  unmount()
  client.clear()
})

it('waits for a fresh placement read when a mounted picker reopens', async () => {
  const client = new QueryClient()
  vi.mocked(apiFetch)
    .mockResolvedValueOnce({
      hostname: 'lab',
      items: [],
      bestAvailable: true,
      ranked: [{ host: 'lab', projects: ['site'], measured: true }],
    })
    .mockReturnValueOnce(new Promise(() => {}))
  const { result, rerender, unmount } = renderHook(
    (open: boolean) => useHosts(open, false, 'reader@example.test'),
    {
      initialProps: true,
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children),
    },
  )
  await waitFor(() => expect(result.current.bestAvailable).toBe(true))
  expect(result.current.isLoading).toBe(false)
  rerender(false)
  rerender(true)
  expect(result.current.isLoading).toBe(true)
  expect(result.current.ranked).toEqual([])
  unmount()
  client.clear()
})

it('loads launch hosts separately from the owner roster and any previous collaborator', async () => {
  const client = new QueryClient()
  client.setQueryData(['hosts'], { hostname: 'personal', items: [] })
  const first = { name: 'lab', state: 'connected' }
  vi.mocked(apiFetch)
    .mockResolvedValueOnce({ hostname: null, items: [first] })
    .mockResolvedValueOnce({ hostname: 'collab-hub', items: [] })
  const { result, rerender, unmount } = renderHook(
    (user: string) => useHosts(true, false, user),
    {
      initialProps: 'one@example.test',
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children),
    },
  )
  expect(result.current.hostname).toBeUndefined()
  await waitFor(() => expect(result.current.hosts).toEqual([first]))
  rerender('two@example.test')
  expect(result.current.hosts).toEqual([])
  await waitFor(() => expect(result.current.hostname).toBe('collab-hub'))
  expect(vi.mocked(apiFetch).mock.calls.map(([path]) => path)).toEqual([
    '/api/session-hosts?placement=1',
    '/api/session-hosts?placement=1',
  ])
  unmount()
  client.clear()
})
