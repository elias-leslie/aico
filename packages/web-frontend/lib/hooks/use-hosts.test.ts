import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { expect, it, vi } from 'vitest'
import { apiFetch } from '../api-fetch'
import { useHosts } from './use-hosts'

vi.mock('../api-fetch', () => ({ apiFetch: vi.fn() }))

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
