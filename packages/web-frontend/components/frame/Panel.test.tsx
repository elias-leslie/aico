import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAuthSessionForTest } from '@/lib/hooks/use-auth-session'
import { Panel } from './Panel'

const state = vi.hoisted(() => ({
  open: vi.fn(),
  phone: false,
  tier: 'panel',
}))
vi.mock('./FrameContext', () => ({
  useFrame: () => ({
    open: state.open,
    docked: !state.phone,
    tier: state.tier,
  }),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))

// Each section has its own tests; here only how the Panel lays them out.
vi.mock('../asks/NeedsYou', () => ({
  NeedsYouSection: () => <section aria-label="Needs you" />,
}))
vi.mock('./SystemSection', () => ({
  SystemSection: () => <section aria-label="System" />,
}))
vi.mock('./ProjectsSection', () => ({
  ProjectsSection: () => (
    <section aria-label="Projects">
      <nav aria-label="Sessions" />
    </section>
  ),
}))
vi.mock('./QuotaMeter', () => ({
  QuotaMeter: () => (
    <button type="button" aria-label="Quota: Claude 82% left">
      82%
    </button>
  ),
}))

const slots = [] as never[]

describe('Panel', () => {
  beforeEach(() => {
    localStorage.clear()
    state.phone = false
    state.tier = 'panel'
    state.open.mockClear()
    resetAuthSessionForTest()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetAuthSessionForTest()
  })

  it('lists Needs you, System, then Projects, in that order', () => {
    render(<Panel slots={slots} onSelect={vi.fn()} />)
    expect(
      screen
        .getAllByRole('region')
        .map((section) => section.getAttribute('aria-label')),
    ).toEqual(['Needs you', 'System', 'Projects'])
    expect(screen.getByRole('navigation', { name: 'Sessions' })).toBeVisible()
  })

  it('pins the Quota meter and Settings in the footer, with no Notes or Capture', () => {
    render(<Panel slots={slots} onSelect={vi.fn()} />)
    const foot = screen.getByRole('button', { name: /^Quota/ }).parentElement
    expect(
      within(foot as HTMLElement)
        .getAllByRole('button')
        .map(
          (button) => button.getAttribute('aria-label') ?? button.textContent,
        ),
    ).toEqual(['Quota: Claude 82% left', 'Settings'])
    expect(screen.queryByRole('button', { name: 'Notes' })).toBeNull()
    expect(screen.queryByRole('button', { name: /Capture/ })).toBeNull()
    expect(screen.getByRole('button', { name: 'Settings' })).toHaveAttribute(
      'aria-haspopup',
      'menu',
    )
  })

  it('opens a menu above the gear with the eight setup places, each opening its page in place, no badge', () => {
    render(<Panel slots={slots} onSelect={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    const menu = screen.getByRole('menu', { name: 'Settings' })
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual([
      'Notifications',
      'Providers',
      'Logins',
      'Collaborators',
      'Grants',
      'Recovery',
      'Context',
      'Phone app',
    ])
    expect(
      screen.getByRole('menuitem', { name: 'Notifications' }),
    ).toHaveFocus()
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Recovery' }))
    expect(state.open).toHaveBeenCalledWith('/recovery')
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('closes the menu on Escape and returns focus to the gear', () => {
    render(<Panel slots={slots} onSelect={vi.fn()} />)
    const gear = screen.getByRole('button', { name: 'Settings' })
    fireEvent.click(gear)
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(gear).toHaveFocus()
  })

  it('on a phone the gear opens a Settings page in the sheet, with Back to the list', () => {
    state.phone = true
    render(<Panel slots={slots} onSelect={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(screen.queryByRole('navigation', { name: 'Sessions' })).toBeNull()
    const places = screen.getByRole('navigation', { name: 'Settings places' })
    expect(within(places).getAllByRole('link')).toHaveLength(8)
    expect(within(places).getByText('coding agents and accounts')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByRole('navigation', { name: 'Sessions' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    fireEvent.click(
      within(
        screen.getByRole('navigation', { name: 'Settings places' }),
      ).getByRole('link', { name: /Grants/ }),
    )
    expect(state.open).toHaveBeenLastCalledWith('/grants')
  })

  it('hides owner-only chrome for collaborators and keeps Changes, Projects, Workbench, and Sessions', async () => {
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
              permissions: {
                projects: ['seeyousunday'],
                hosts: ['collab-kasadis-gem'],
                interactiveTerminals: true,
                managePreviews: true,
                linkPeerHub: true,
              },
            }),
            { status: 200 },
          )
        }
        return new Response('{}', { status: 404 })
      }),
    )

    render(<Panel slots={slots} onSelect={vi.fn()} />)

    await waitFor(() => {
      expect(screen.getByTestId('collaborator-badge')).toBeVisible()
    })

    // Owner-only sections and footer controls are hidden.
    expect(screen.queryByRole('region', { name: 'Needs you' })).toBeNull()
    expect(screen.queryByRole('region', { name: 'System' })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Quota/ })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Notes' })).toBeNull()
    expect(screen.queryByRole('button', { name: /Capture/ })).toBeNull()

    // Collaborator workspace links, sessions, and quiet badge remain visible.
    const workspace = screen.getByRole('navigation', { name: 'Workspace' })
    expect(
      within(workspace).getByRole('link', { name: 'Changes' }),
    ).toBeVisible()
    expect(
      within(workspace).getByRole('link', { name: 'Projects' }),
    ).toBeVisible()
    expect(
      within(workspace).getByRole('link', { name: 'Workbench' }),
    ).toBeVisible()
    expect(screen.getByRole('navigation', { name: 'Sessions' })).toBeVisible()
    expect(screen.getByTestId('collaborator-badge')).toHaveTextContent(
      'Nate Freeman',
    )
    expect(screen.getByTestId('collaborator-badge')).toHaveTextContent(
      'Collaborator',
    )

    fireEvent.click(within(workspace).getByRole('link', { name: 'Changes' }))
    expect(state.open).toHaveBeenCalledWith('/changes')
  })
})
