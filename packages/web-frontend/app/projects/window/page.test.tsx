import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { resetAuthSessionForTest } from '@/lib/hooks/use-auth-session'
import ProjectWindowPage from './page'

const nav = vi.hoisted(() => ({
  replace: vi.fn(),
  push: vi.fn(),
  query: 'id=pilot',
}))
vi.mock('next/navigation', () => ({
  useRouter: () => nav,
  useSearchParams: () => new URLSearchParams(nav.query),
}))

afterEach(() => {
  vi.unstubAllGlobals()
  resetAuthSessionForTest()
})

it('opens settings over a project without resetting edits, then starts sessions in the original chat', async () => {
  const opener = Object.assign(new EventTarget(), {
    location: window.location,
    focus: vi.fn(),
  })
  vi.stubGlobal('opener', opener)
  const start = vi.fn()
  opener.addEventListener('aico:new-session', start)
  vi.stubGlobal('matchMedia', () =>
    Object.assign(new EventTarget(), { matches: false }),
  )
  vi.stubGlobal('fetch', async (url: string) => {
    switch (url.split('?')[0]) {
      case '/api/auth/session':
        return Response.json({ enabled: false })
      case '/api/projects/pilot':
        return Response.json({
          id: 'pilot',
          name: 'Pilot',
          billingEnabled: true,
          places: [],
          agents: [],
          problems: [],
          now: [],
          next: [],
          later: [],
        })
      case '/api/projects/pilot/timeline':
        return Response.json({ days: [], end: true })
      default:
        return new Response('{}', { status: 404 })
    }
  })
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryDelay: 0 } },
  })
  const page = () => (
    <QueryClientProvider client={client}>
      <ProjectWindowPage />
    </QueryClientProvider>
  )
  const view = render(page())
  expect(await screen.findByRole('heading', { name: 'Pilot' })).toBeVisible()
  expect(screen.queryByRole('dialog')).toBeNull()
  nav.query = 'id=pilot&settings=1'
  view.rerender(page())
  const settings = await screen.findByRole('dialog', {
    name: 'Project settings',
  })
  expect(within(settings).getByLabelText('Name')).toHaveValue('Pilot')
  fireEvent.change(within(settings).getByLabelText('Name'), {
    target: { value: 'Pilot draft' },
  })
  nav.query += '&section=environments'
  view.rerender(page())
  expect(within(settings).getByLabelText('Name')).toHaveValue('Pilot draft')
  expect(
    within(settings).getByText('Environments').closest('details'),
  ).toHaveAttribute('open')
  fireEvent.click(within(settings).getByRole('button', { name: 'Close' }))
  expect(nav.replace).toHaveBeenCalledWith('/projects/window?id=pilot')
  expect(screen.queryByRole('dialog')).toBeNull()
  for (const name of ['Plan', 'Changes', 'Billing']) {
    expect(screen.getByRole('tab', { name })).toBeVisible()
  }
  expect(screen.getByRole('tab', { name: 'Billing' })).toHaveAttribute(
    'data-skip-work-activity',
  )
  expect(
    screen.getByRole('button', { name: 'Project settings' }),
  ).toHaveAttribute('data-skip-work-activity')
  expect(screen.getByRole('tab', { name: 'Plan' })).not.toHaveAttribute(
    'data-skip-work-activity',
  )
  fireEvent.click(screen.getByRole('button', { name: 'New session' }))
  expect(start).toHaveBeenCalledWith(
    expect.objectContaining({ detail: { projectId: 'pilot' } }),
  )
  expect(opener.focus).toHaveBeenCalled()
  expect(nav.push).not.toHaveBeenCalled()
})
