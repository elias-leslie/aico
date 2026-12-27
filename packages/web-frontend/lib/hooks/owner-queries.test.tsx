import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useLiveSessions } from '../frame/live'
import { useApprovals, useOwnerAsks } from './use-asks'
import {
  resetAuthSessionForTest,
  retryAuthSession,
  useAuthSession,
} from './use-auth-session'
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

it('fetches only the personal ask inbox when a collaborator opens shared views', async () => {
  const fetch = vi.fn(async (url: string) =>
    Response.json(
      url === '/api/auth/session'
        ? { enabled: true, role: 'collaborator', email: 'guest@example.test' }
        : { asks: [] },
    ),
  )
  vi.stubGlobal('fetch', fetch)
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SharedViews />
    </QueryClientProvider>,
  )
  await screen.findByText('ready')
  await waitFor(() =>
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/auth/session',
      '/api/asks?state=open',
    ]),
  )
  expect(fetch).toHaveBeenCalledWith('/api/auth/session', {
    credentials: 'include',
  })
})

it('drops the previous account inbox while switching identities in one browser', async () => {
  let role: 'owner' | 'collaborator' = 'owner'
  let finish!: (value: Response) => void
  const pending = new Promise<Response>((resolve) => {
    finish = resolve
  })
  const question = (label: string) =>
    Response.json({
      asks: [
        {
          id: 'abcdefabcdef',
          question: label,
          state: 'open',
          options: [],
          createdAt: 1,
          blocking: true,
        },
      ],
    })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === '/api/auth/session')
        return Response.json({
          enabled: true,
          role,
          email: `${role}@example.test`,
        })
      return role === 'owner' ? question('Private owner question') : pending
    }),
  )
  function Inbox() {
    const { asks } = useOwnerAsks()
    return (
      <div>
        {asks.map((ask) => (
          <span key={ask.id}>{ask.question}</span>
        ))}
      </div>
    )
  }
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Inbox />
    </QueryClientProvider>,
  )
  await screen.findByText('Private owner question')
  role = 'collaborator'
  act(retryAuthSession)
  expect(screen.queryByText('Private owner question')).toBeNull()
  finish(question('Collaborator question'))
  await screen.findByText('Collaborator question')
})
