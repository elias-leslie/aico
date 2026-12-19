import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import {
  resetAuthSessionForTest,
  useAuthSession,
  useOwnerQueries,
} from './use-auth-session'

afterEach(() => {
  vi.unstubAllGlobals()
  resetAuthSessionForTest()
})

it('recovers a failed identity read once across all subscribers when the connection returns', async () => {
  const get = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ enabled: true, role: 'owner' }))
  vi.stubGlobal('fetch', get)
  const { result } = renderHook(() => useAuthSession())
  const owner = renderHook(() => useOwnerQueries())
  await waitFor(() => expect(result.current.status).toBe('failed'))
  expect(owner.result.current).toBe(false)
  await act(async () => {
    window.dispatchEvent(new Event('online'))
  })
  expect(owner.result.current).toBe(true)
  expect(get).toHaveBeenCalledTimes(2)
})

it('does not retry an access refusal when the window reconnects', async () => {
  const get = vi.fn().mockResolvedValue(new Response(null, { status: 403 }))
  vi.stubGlobal('fetch', get)
  const { result } = renderHook(() => useAuthSession())
  await waitFor(() => expect(result.current.status).toBe('failed'))
  await act(async () => {
    window.dispatchEvent(new Event('online'))
  })
  expect(get).toHaveBeenCalledOnce()
})
