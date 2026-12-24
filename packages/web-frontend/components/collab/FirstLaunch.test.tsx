import type { TeamThread, ThreadSnapshot } from '@aico/shared/team-threads'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { apiFetch } from '@/lib/api-fetch'
import { FirstLaunch } from './FirstLaunch'
import { ThreadDetail } from './ThreadDetail'

vi.mock('@/lib/api-fetch', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/hooks/use-auth-session', () => ({
  useAuthSession: () => ({ status: 'ready', role: 'collaborator' }),
}))
const inbox = vi.hoisted(() => ({
  open: true,
  refresh: vi.fn(),
  version: 'first',
}))
vi.mock('@/lib/hooks/use-team-requests', () => ({
  useTeamRequests: () => ({
    known: true,
    refetch: inbox.refresh,
    requests: inbox.open
      ? ['root', 'thread'].map((threadId) => ({
          project: 'seeyousunday',
          threadId,
          decision: {
            version: inbox.version,
            expiresAt: new Date(Date.now() + 3600000).toISOString(),
          },
        }))
      : [],
  }),
}))
const api = vi.mocked(apiFetch)
afterEach(() => {
  cleanup()
  api.mockReset()
  inbox.open = true
  inbox.version = 'first'
  inbox.refresh.mockReset()
})

const candidate = {
  canonical: 'https://seeyousunday.com/',
  www: 'https://www.seeyousunday.com/',
  preview: 'https://launch.seeyousunday.com/',
  site: 'site',
  directory: 'directory',
  siteVersion: 'site version',
  directoryVersion: 'directory version',
  revision: 'revision',
  emailStatus: 'Sending paused',
  accessStatus: 'Staff login',
  limitations: 'No personal data',
  scope: 'Only the two web addresses',
}
const props = { roomId: 'room', threadId: 'thread', version: 'revision' }

it('keeps a pending choice on the signed root when a team reply changes the discussion', async () => {
  api.mockResolvedValueOnce({ candidate, proof: 'test' })
  const root = {
    id: 'root',
    author: 'elias',
    agent: 'Laika',
    name: 'Author',
    at: 1,
    text: 'Review the site',
  }
  const thread: TeamThread = {
    id: root.id,
    root,
    version: 'first',
    requested: ['elias'],
    replies: [],
    updatedAt: 1,
    planIds: [],
    references: [],
  }
  const snapshot: ThreadSnapshot = {
    project: 'seeyousunday',
    me: 'hunt',
    roomId: 'room',
    canSend: true,
    canAskAgent: false,
    members: [],
    plans: [],
    threads: [thread],
    untrusted: true,
  }
  const detail = (current: TeamThread) => (
    <ThreadDetail
      snapshot={snapshot}
      thread={current}
      positions={new Map()}
      busy={false}
      draft=""
      setDraft={vi.fn()}
      go={vi.fn()}
      openPlan={vi.fn()}
      save={vi.fn()}
    />
  )
  const client = new QueryClient()
  const { rerender } = render(detail(thread), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Approve launch' }))
  rerender(
    detail({
      ...thread,
      version: 'second',
      requested: [],
      replies: [{ ...root, id: 'reply', text: 'Reply' }],
    }),
  )
  expect(screen.getByRole('button', { name: 'Confirm approval' })).toBeVisible()
  expect(api).toHaveBeenCalledOnce()
  expect(api.mock.calls[0][0]).toContain(
    '/threads/root/first-launch?roomId=room&version=root',
  )
  rerender(
    detail({ ...thread, revisions: [{ id: 'edit', at: 2, text: 'Changed' }] }),
  )
  expect(screen.queryByRole('button', { name: 'Confirm approval' })).toBeNull()
})

it('stays hidden away from an active launch request', async () => {
  api.mockResolvedValueOnce(null)
  const { container } = render(<FirstLaunch {...props} />)
  await Promise.resolve()
  expect(container.textContent).toBe('')
})

it.each(['approve', 'hold'] as const)(
  'requires an explicit confirmation to %s',
  async (choice) => {
    const approve = choice === 'approve'
    api.mockResolvedValueOnce({ candidate, proof: 'test' })
    api.mockResolvedValueOnce({
      candidate,
      decision: { choice, by: 'elias', at: '2026-01-01T00:00:00.000Z' },
    })
    render(<FirstLaunch {...props} />)
    const button = await screen.findByRole('button', {
      name: approve ? 'Approve launch' : 'Hold launch',
    })
    expect(
      screen
        .getByRole('link', { name: 'Open private preview' })
        .getAttribute('href'),
    ).toBe(candidate.preview)
    for (const text of [
      candidate.scope,
      candidate.emailStatus,
      candidate.accessStatus,
      candidate.limitations,
    ]) {
      expect(screen.getByText(text)).toBeTruthy()
    }
    fireEvent.click(button)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(api).toHaveBeenCalledOnce()
    fireEvent.click(button)
    fireEvent.click(
      screen.getByRole('button', {
        name: approve ? 'Confirm approval' : 'Confirm hold',
      }),
    )
    expect((await screen.findByRole('status')).textContent).toContain(
      approve ? 'Launch approved' : 'Launch on hold',
    )
    expect(screen.queryByRole('button')).toBeNull()
    expect(api).toHaveBeenLastCalledWith(
      '/api/projects/seeyousunday/team/threads/thread/first-launch?roomId=room&version=revision',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ choice, proof: 'test' }),
      }),
    )
  },
)

it.each([
  ['running', 'Launch in progress'],
  ['verified', 'Public site verified'],
  ['restored', 'Previous site restored'],
  ['attention', 'Launch needs attention'],
])(
  'shows the %s delivery state when a signed decision is reopened',
  async (delivery, title) => {
    api.mockResolvedValueOnce({
      candidate,
      delivery,
      decision: {
        choice: 'approve',
        by: 'hunt',
        at: '2026-01-01T00:00:00.000Z',
      },
    })
    render(<FirstLaunch {...props} />)
    const status = await screen.findByRole('status')
    expect(status.textContent).toContain(title)
    expect(status.textContent).not.toContain(candidate.revision)
    expect(screen.queryByRole('button')).toBeNull()
    const link = screen.queryByRole('link', { name: 'Open public site' })
    if (delivery === 'verified')
      expect(link?.getAttribute('href')).toBe(candidate.canonical)
    else expect(link).toBeNull()
  },
)

it('shows no success or retry control for a stale choice', async () => {
  api.mockResolvedValueOnce({ candidate, proof: 'test' })
  api.mockRejectedValueOnce(new Error('stale'))
  api.mockRejectedValueOnce(new Error('unavailable'))
  render(<FirstLaunch {...props} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Approve launch' }))
  fireEvent.click(screen.getByRole('button', { name: 'Confirm approval' }))
  expect((await screen.findByRole('alert')).textContent).toContain('Reopen')
  expect(screen.queryByRole('button')).toBeNull()
})

it('clears a competing open confirmation and displays the shared outcome', async () => {
  api.mockResolvedValueOnce({ candidate, proof: 'fixture' })
  const { rerender } = render(<FirstLaunch {...props} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Approve launch' }))
  api.mockResolvedValueOnce({
    candidate,
    decision: { choice: 'hold', by: 'nate', at: new Date().toISOString() },
  })
  inbox.open = false
  rerender(<FirstLaunch {...props} />)
  expect(screen.queryByRole('button')).toBeNull()
  expect(await screen.findByRole('status')).toHaveTextContent('Launch on hold')
  expect(api.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
})
it('reads the winner of a competing submission without posting twice', async () => {
  api
    .mockResolvedValueOnce({ candidate, proof: 'fixture' })
    .mockRejectedValueOnce(new Error('already decided'))
    .mockResolvedValueOnce({
      candidate,
      decision: {
        choice: 'approve',
        by: 'elias',
        at: new Date().toISOString(),
      },
    })
  render(<FirstLaunch {...props} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Hold launch' }))
  fireEvent.click(screen.getByRole('button', { name: 'Confirm hold' }))
  expect(await screen.findByRole('status')).toHaveTextContent('Launch approved')
  expect(
    api.mock.calls.filter(([, init]) => init?.method === 'POST'),
  ).toHaveLength(1)
  expect(inbox.refresh).toHaveBeenCalledOnce()
})
it('does not keep a chosen action across a release change', async () => {
  api.mockResolvedValue({ candidate, proof: 'fixture' })
  const { rerender } = render(<FirstLaunch {...props} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Hold launch' }))
  inbox.version = 'second'
  rerender(<FirstLaunch {...props} />)
  expect(
    await screen.findByRole('button', { name: 'Hold launch' }),
  ).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Confirm hold' })).toBeNull()
})
