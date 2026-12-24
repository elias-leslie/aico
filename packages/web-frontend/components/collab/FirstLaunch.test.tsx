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
const api = vi.mocked(apiFetch)
afterEach(() => {
  cleanup()
  api.mockReset()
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
  render(<FirstLaunch {...props} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Approve launch' }))
  fireEvent.click(screen.getByRole('button', { name: 'Confirm approval' }))
  expect((await screen.findByRole('alert')).textContent).toContain('Reopen')
  expect(screen.queryByRole('button')).toBeNull()
})
