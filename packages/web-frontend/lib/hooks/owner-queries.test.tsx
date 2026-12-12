import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useLiveSessions } from '../frame/live'
import { useApprovals, useOwnerAsks } from './use-asks'
import { resetAuthSessionForTest, useAuthSession } from './use-auth-session'
import { useKeptCheckIns } from './use-check-ins'

function SharedViews() {
  const { status } = useAuthSession()
  useLiveSessions()
  useKeptCheckIns()
  useOwnerAsks()
  useApprovals()
  return <span>{status}</span>
}

afterEach(() => {
  cleanup()
  resetAuthSessionForTest()
  vi.unstubAllGlobals()
})

it('opens a shared session without fetching owner history, check-ins, asks or approvals', async () => {
  const fetch = vi.fn(async () =>
    Response.json({ enabled: true, role: 'collaborator' }),
  )
  vi.stubGlobal('fetch', fetch)
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SharedViews />
    </QueryClientProvider>,
  )
  await screen.findByText('ready')
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(fetch).toHaveBeenCalledWith('/api/auth/session', {
    credentials: 'include',
  })
})
