import { render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAuthSessionForTest } from '@/lib/hooks/use-auth-session'
import { SideList } from './SideList'

vi.mock('@/lib/hooks/use-status', () => ({
  useStatus: () => ({ view: { summary: { problems: 0 } } }),
}))
vi.mock('@/lib/hooks/use-media-query', () => ({
  useMediaQuery: () => true,
}))

describe('SideList collaborator scoping', () => {
  beforeEach(() => {
    resetAuthSessionForTest()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetAuthSessionForTest()
  })

  it('shows only Changes, Projects, and Workbench when /api/auth/session returns collaborator', async () => {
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
    expect(screen.getByRole('link', { name: 'Workbench' })).toBeVisible()

    for (const hidden of [
      'Status',
      'Today',
      'Recent',
      'Quota',
      'Backups',
      'Machines',
    ]) {
      expect(screen.queryByRole('link', { name: hidden })).toBeNull()
    }
    expect(screen.queryByRole('button', { name: 'Notes' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Captures' })).toBeNull()
  })
})
