import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { resetAuthSessionForTest } from '@/lib/hooks/use-auth-session'
import { Timeline } from './Timeline'

const project = {
  id: 'orchard',
  name: 'Orchard',
  overview: null,
  now: [{ text: 'Review the pilot' }],
  next: [],
  later: [],
  places: [],
  problems: [],
  agents: [],
}
const path = '/api/projects/orchard/milestones/invitation'
function show(role = 'collaborator', archived = false) {
  const client = new QueryClient()
  const invitations = vi.fn((url: string) =>
    Response.json({ id: url === path ? 'share+one' : null }),
  )
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/auth/session')
      return Response.json({ enabled: true, role })
    if (url.endsWith('/milestones/invitation')) return invitations(url)
    if (url.includes('/timeline')) return Response.json({ days: [], end: true })
    return new Response(null, { status: 404 })
  })
  const page = (id: string) => (
    <QueryClientProvider client={client}>
      <Timeline project={{ ...project, id, archived }} now={Date.now()} />
    </QueryClientProvider>
  )
  const view = render(page(project.id))
  return { invitations, select: (id: string) => view.rerender(page(id)) }
}

afterEach(() => {
  cleanup()
  resetAuthSessionForTest()
  vi.unstubAllGlobals()
})

it('links an invited collaborator to the shared copy and drops the link on project change', async () => {
  const { invitations, select } = show()
  const link = await screen.findByRole('link', {
    name: 'Review timeline snapshot',
  })
  expect(link).toHaveAttribute(
    'href',
    '/review-timeline?project=orchard&id=share%2Bone',
  )
  expect(invitations).toHaveBeenCalledWith(path)
  expect(screen.queryByRole('region', { name: 'Milestones' })).toBeNull()
  select('other')
  expect(link).not.toBeInTheDocument()
  await waitFor(() =>
    expect(invitations).toHaveBeenCalledWith(
      '/api/projects/other/milestones/invitation',
    ),
  )
  await screen.findByText('No commits yet')
  expect(
    screen.queryByRole('link', { name: 'Review timeline snapshot' }),
  ).toBeNull()
})

it.each([
  ['owner', false],
  ['collaborator', true],
] as const)(
  'skips invitations for %s with archived=%s',
  async (role, archived) => {
    const { invitations } = show(role, archived)
    await screen.findByText('No commits yet')
    expect(invitations).not.toHaveBeenCalled()
    expect(
      screen.queryByRole('link', { name: 'Review timeline snapshot' }),
    ).toBeNull()
  },
)

function sharedPlan(owner: boolean) {
  const demo = {
    ...project,
    sharedPlan: true,
    now: [
      {
        text: 'Dec 17–18 · Finish the homepage preview and review both forms',
        source: 'roadmap:one',
      },
      { text: 'Prepare the launch', source: 'roadmap:two' },
      {
        text: 'Dec 18–25 · Rehearse the reveal with the team and check service times',
        source: 'roadmap:four',
      },
    ],
    later: [{ text: 'Dec 25 · Check site links', source: 'roadmap:three' }],
  }
  const privateItem = {
    id: 'private',
    title: 'Finish the homepage preview',
    target: '2026-12-16',
    confirmed: false,
    done: false,
    version: 'old',
    scope: 'Confidential notes',
  }
  const api = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/session')
      return Response.json({
        enabled: true,
        role: owner ? 'owner' : 'collaborator',
      })
    if (url.endsWith('/milestones'))
      return Response.json({
        today: '2026-12-17',
        milestones: [
          privateItem,
          {
            ...privateItem,
            id: 'rehearsal',
            title: 'Check the site and rehearse the reveal',
            target: '2026-12-18',
          },
        ],
      })
    if (url.includes('/timeline')) return Response.json({ days: [], end: true })
    if (url.endsWith('/records') && !init?.method)
      return Response.json({
        enabled: true,
        canEdit: owner,
        state: 'published',
        detail: 'Published.',
        pending: 0,
        lastSyncAt: null,
        records: [
          {
            kind: 'milestone',
            id: 'item',
            heads: [
              {
                version: 'v1',
                state: 'published',
                author: 'Lee',
                at: 0,
                parents: [],
                data: {
                  title: 'Schedule launch',
                  done: false,
                  target: '2026-12-25',
                  confirmed: true,
                  source: 'roadmap:two',
                },
              },
            ],
          },
        ],
      })
    return new Response(null, { status: 404 })
  })
  vi.stubGlobal('fetch', api)
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Timeline project={demo} now={Date.now()} canEdit={owner} />
    </QueryClientProvider>,
  )
  return api
}

it('shows the shared plan to collaborators without reading private items or the file checklist', async () => {
  const api = sharedPlan(false)
  expect(await screen.findByText('Schedule launch')).toBeVisible()
  expect(screen.queryByText('Prepare the launch')).toBeNull()
  expect(screen.queryByText(/Review earlier entries/)).toBeNull()
  expect(api.mock.calls.some(([url]) => url.endsWith('/milestones'))).toBe(
    false,
  )
})

it('flags different dates and only offers drafts for unmatched Git lines', async () => {
  const api = sharedPlan(true)
  fireEvent.click(await screen.findByText(/Review earlier entries/))
  expect(screen.getByText(/Compare dates/)).toBeVisible()
  expect(screen.getByText(/Private · Dec 16, 2026/)).toBeVisible()
  expect(
    screen.getByText(/Private · Dec 18, 2026 · Check the site/),
  ).toBeVisible()
  expect(screen.getByText(/Team · Dec 25, 2026/)).toBeVisible()
  expect(screen.queryByText('Confidential notes')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Add item to Now' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Draft in Plan' }))
  expect(await screen.findByLabelText('Title')).toHaveValue('Check site links')
  expect(screen.getByLabelText(/Due date/)).toHaveValue('')
  expect(
    screen.getByRole('button', { name: 'Later', pressed: true }),
  ).toBeVisible()
  expect(api.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
})
