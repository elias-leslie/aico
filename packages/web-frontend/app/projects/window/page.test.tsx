import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { resetAuthSessionForTest } from '@/lib/hooks/use-auth-session'
import ProjectWindowPage from './page'

const nav = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => nav,
  useSearchParams: () => new URLSearchParams('id=pilot&settings=1'),
}))

afterEach(() => {
  vi.unstubAllGlobals()
  resetAuthSessionForTest()
})

it('opens settings, keeps the project tabs after closing and starts new sessions in the original chat', async () => {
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
  render(
    <QueryClientProvider client={client}>
      <ProjectWindowPage />
    </QueryClientProvider>,
  )
  const settings = await screen.findByRole('dialog', {
    name: 'Project settings',
  })
  expect(within(settings).getByLabelText('Name')).toHaveValue('Pilot')
  fireEvent.click(within(settings).getByRole('button', { name: 'Close' }))
  expect(nav.replace).toHaveBeenCalledWith('/projects/window?id=pilot')
  expect(screen.queryByRole('dialog')).toBeNull()
  for (const name of ['Roadmap', 'Changes', 'Billing']) {
    expect(screen.getByRole('tab', { name })).toBeVisible()
  }
  fireEvent.click(screen.getByRole('button', { name: 'New session' }))
  expect(start).toHaveBeenCalledWith(
    expect.objectContaining({ detail: { projectId: 'pilot' } }),
  )
  expect(opener.focus).toHaveBeenCalled()
  expect(nav.push).not.toHaveBeenCalled()
})
