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
  pathname: '/',
}))

vi.mock('./FrameContext', () => ({
  useFrame: () => ({
    open: state.open,
    docked: !state.phone,
    tier: state.tier,
    pathname: state.pathname,
  }),
}))

vi.mock('../asks/NeedsYou', () => ({
  NeedsYouSection: ({
    onListVisibleChange,
  }: {
    onListVisibleChange: (visible: boolean) => void
  }) => (
    <section aria-label="Needs you">
      <button type="button" onClick={() => onListVisibleChange(true)}>
        Show list
      </button>
      <button type="button" onClick={() => onListVisibleChange(false)}>
        Hide list
      </button>
    </section>
  ),
  waitingSessionPanelIds: () => new Set<string>(),
}))

vi.mock('./SystemSection', () => ({
  SystemSection: () => <section aria-label="System">system glance</section>,
  useSystemState: () => ({
    worst: 'ok',
    chips: [],
    pending: false,
    machines: '4 of 8 machines up',
    unread: false,
    needs: {},
    heads: {},
  }),
}))

vi.mock('./ProjectsSection', () => ({
  ProjectsSection: ({ dedupeNeedsYou }: { dedupeNeedsYou?: boolean }) => (
    <section
      aria-label="Projects"
      data-dedupe={dedupeNeedsYou ? 'true' : 'false'}
    >
      <nav aria-label="Sessions" />
    </section>
  ),
}))

vi.mock('./QuotaMeter', () => ({
  useUsageMeter: () => ({
    low: 82,
    text: '82%',
    label: 'Quota: Claude 82% left',
    head: { value: '82% left', tone: null },
    danger: false,
    warn: false,
  }),
}))

vi.mock('./glance/GlanceQuota', () => ({
  GlanceQuota: () => <p>usage breakdown</p>,
}))

const slots = [] as never[]

describe('Panel', () => {
  beforeEach(() => {
    localStorage.clear()
    state.phone = false
    state.tier = 'panel'
    state.pathname = '/'
    state.open.mockClear()
    resetAuthSessionForTest()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetAuthSessionForTest()
  })

  it('places search at the top, Needs you then Projects in the body (no SystemSection), and unified footer icons below', () => {
    const onNew = vi.fn()
    render(<Panel slots={slots} onSelect={vi.fn()} onNewSession={onNew} />)

    // Top row: [ + ] + Search
    fireEvent.click(screen.getByRole('button', { name: 'New session' }))
    expect(onNew).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('global-search-input')).toBeVisible()

    // Only suppress waiting sessions in Projects while their rows are visible above it.
    expect(
      screen
        .getAllByRole('region')
        .map((section) => section.getAttribute('aria-label')),
    ).toEqual(['Needs you', 'Projects'])
    const projects = screen.getByRole('region', { name: 'Projects' })
    expect(projects).toHaveAttribute('data-dedupe', 'false')
    fireEvent.click(screen.getByRole('button', { name: 'Show list' }))
    expect(projects).toHaveAttribute('data-dedupe', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Hide list' }))
    expect(projects).toHaveAttribute('data-dedupe', 'false')

    // Footer: [System•] [Changes] [History] [Usage] [Settings] + reserved P4a update slot.
    const foot = screen.getByTestId('sidebar-footer')
    expect(within(foot).getByTestId('footer-system')).toHaveAttribute(
      'data-worst',
      'ok',
    )
    expect(within(foot).getByRole('link', { name: 'Changes' })).toHaveAttribute(
      'href',
      '/changes',
    )
    expect(within(foot).getByRole('link', { name: 'History' })).toHaveAttribute(
      'href',
      '/history',
    )
    expect(within(foot).getByTestId('footer-usage')).toBeVisible()
    expect(within(foot).getByRole('button', { name: 'Settings' })).toBeVisible()
    expect(foot.querySelector('[data-slot="footer-updates"]')).not.toBeNull()

    // System footer icon opens the System glance popover.
    fireEvent.click(within(foot).getByTestId('footer-system'))
    expect(screen.getByRole('dialog', { name: 'System' })).toBeVisible()
  })

  it('opens the Settings menu above the footer gear and navigates to setup places', () => {
    render(<Panel slots={slots} onSelect={vi.fn()} />)
    const gear = screen.getByRole('button', { name: 'Settings' })
    fireEvent.click(gear)
    const menu = screen.getByRole('menu', { name: 'Settings' })
    expect(within(menu).getAllByRole('menuitem')).toHaveLength(8)
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Recovery' }))
    expect(state.open).toHaveBeenCalledWith('/recovery')
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('on a phone opens Settings as an in-sheet page with Back', () => {
    state.phone = true
    render(<Panel slots={slots} onSelect={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(screen.queryByRole('navigation', { name: 'Sessions' })).toBeNull()
    const places = screen.getByRole('navigation', { name: 'Settings places' })
    expect(within(places).getAllByRole('link')).toHaveLength(8)
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByRole('navigation', { name: 'Sessions' })).toBeVisible()
  })

  it('opens search from its icon and only chooses a result after composing text', () => {
    state.phone = true
    render(<Panel slots={slots} onSelect={vi.fn()} />)
    const search = screen.getByRole('searchbox')
    const label = search.closest('label')
    expect(label?.control).toBe(search)
    expect(label?.querySelector('svg')).toBeInTheDocument()
    fireEvent.focus(search)
    fireEvent.change(search, { target: { value: 'backups' } })
    expect(screen.getByRole('option', { name: /Backups/ })).toBeVisible()
    fireEvent.keyDown(search, { key: 'Enter', isComposing: true })
    expect(state.open).not.toHaveBeenCalled()
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(state.open).toHaveBeenCalledWith('/backups')
  })

  it('scopes collaborators to Projects, Search, and permitted Changes', async () => {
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

    render(<Panel slots={slots} onSelect={vi.fn()} />)

    await waitFor(() => {
      expect(screen.getByTestId('collaborator-badge')).toBeVisible()
    })

    // Owner-only chrome is hidden.
    expect(screen.queryByRole('region', { name: 'Needs you' })).toBeNull()
    expect(screen.queryByTestId('footer-system')).toBeNull()
    expect(screen.queryByTestId('footer-usage')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull()

    const foot = screen.getByTestId('sidebar-footer')
    const changes = within(foot).getByRole('link', { name: 'Changes' })
    expect(within(foot).queryByRole('link', { name: 'History' })).toBeNull()
    expect(changes).toBeVisible()
    expect(screen.getByTestId('collaborator-badge')).toHaveTextContent(
      'Nate Freeman',
    )

    fireEvent.click(changes)
    expect(state.open).toHaveBeenCalledWith('/changes')
    fireEvent.focus(screen.getByRole('searchbox'))
    expect(screen.queryByRole('option', { name: /History/ })).toBeNull()
  })
})
