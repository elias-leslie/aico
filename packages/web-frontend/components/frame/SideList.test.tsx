import { render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAuthSessionForTest } from '@/lib/hooks/use-auth-session'
import { SideList } from './SideList'

const projects = vi.hoisted(() => [{ billingEnabled: true }])
vi.mock('@/lib/hooks/use-projects', () => ({
  useProjectOverview: () => ({ data: projects }),
}))

vi.mock('@/lib/hooks/use-status', () => ({
  useStatus: () => ({ view: { summary: { problems: 0 } } }),
}))
vi.mock('@/lib/hooks/use-media-query', () => ({
  useMediaQuery: () => true,
}))

describe('SideList', () => {
  beforeEach(() => {
    projects[0].billingEnabled = true
    resetAuthSessionForTest()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetAuthSessionForTest()
  })

  it('mirrors the owner footer and System children, merging Today and Recent into History', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ enabled: false })),
    )
    render(<SideList pathname="/history" query={new URLSearchParams()} />)
    await screen.findByRole('link', { name: 'History' })

    for (const label of [
      'Projects',
      'Billing',
      'Changes',
      'History',
      'Usage & limits',
      'Status',
      'Backups',
      'Machines',
      'Routines',
    ]) {
      expect(
        screen.getByRole('link', { name: new RegExp(`^${label}`) }),
      ).toBeVisible()
    }
    expect(screen.getByRole('button', { name: 'Notes' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Files' })).toBeVisible()
    expect(screen.getByRole('link', { name: 'History' })).toHaveAttribute(
      'aria-current',
      'page',
    )
    expect(screen.queryByRole('link', { name: 'Today' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Recent' })).toBeNull()
  })

  it('only links to Billing while a billing project exists', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ enabled: false })),
    )
    projects[0].billingEnabled = false
    const page = <SideList pathname="/billing" query={new URLSearchParams()} />
    const { rerender } = render(page)
    await screen.findByRole('link', { name: 'Projects' })
    expect(screen.queryByRole('link', { name: 'Billing' })).toBeNull()
    projects[0].billingEnabled = true
    rerender(<SideList pathname="/billing" query={new URLSearchParams()} />)
    const link = screen.getByRole('link', { name: 'Billing' })
    expect(link).toHaveAttribute('href', '/billing')
    expect(link).toHaveAttribute('aria-current', 'page')
  })

  it('links to the granted project status without exposing the owner view', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          enabled: true,
          role: 'collaborator',
          statusProjects: ['example'],
        }),
      ),
    )
    render(
      <SideList
        pathname="/status"
        query={new URLSearchParams('project=example')}
      />,
    )
    const link = await screen.findByRole('link', { name: 'Status' })
    expect(link).toHaveAttribute('href', '/status?project=example')
    expect(link).toHaveAttribute('aria-current', 'page')
    expect(screen.queryByRole('link', { name: 'Machines' })).toBeNull()
  })

  it('shows only Projects, Changes and Workbench for collaborators', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === '/api/auth/session') {
          return new Response(
            JSON.stringify({
              enabled: true,
              mode: 'cloudflare-access',
              authenticated: true,
              email: 'nate.freeman.npi@gmail.com',
              name: 'Nate Freeman',
              role: 'collaborator',
              permissions: { viewChanges: true },
            }),
            { status: 200 },
          )
        }
        return new Response('{}', { status: 404 })
      }),
    )

    render(<SideList pathname="/changes" query={new URLSearchParams()} />)

    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'Changes' })).toBeVisible()
    })

    expect(screen.getByRole('link', { name: 'Changes' })).toHaveAttribute(
      'aria-current',
      'page',
    )
    expect(screen.getByRole('link', { name: 'Projects' })).toBeVisible()
    expect(screen.queryByRole('link', { name: 'History' })).toBeNull()
    expect(screen.getByRole('link', { name: 'Workbench' })).toBeVisible()

    for (const hidden of [
      'Billing',
      'Status',
      'Backups',
      'Machines',
      'Routines',
      'Usage & limits',
      'Today',
      'Recent',
    ]) {
      expect(screen.queryByRole('link', { name: hidden })).toBeNull()
    }
    expect(screen.queryByRole('button', { name: 'Notes' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Files' })).toBeNull()
  })
})
