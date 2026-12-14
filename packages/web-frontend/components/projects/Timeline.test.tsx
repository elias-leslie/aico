import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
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
    name: 'Review shared timeline',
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
    screen.queryByRole('link', { name: 'Review shared timeline' }),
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
      screen.queryByRole('link', { name: 'Review shared timeline' }),
    ).toBeNull()
  },
)
