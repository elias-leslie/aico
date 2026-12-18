import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAuthSessionForTest } from '@/lib/hooks/use-auth-session'
import { Rail } from './Rail'

const state = vi.hoisted(() => ({
  open: vi.fn(),
  setTier: vi.fn(),
  worst: 'failed' as 'ok' | 'warn' | 'failed' | 'pending',
  chips: [{ text: '3 problems', tone: 'failed' }] as {
    text: string
    tone: string
  }[],
  groups: [{ teams: [1, 2, 3] }] as unknown[],
}))

vi.mock('./FrameContext', () => ({
  useFrame: () => ({
    open: state.open,
    setTier: state.setTier,
    docked: true,
    tier: 'rail',
    pathname: '/',
  }),
}))

vi.mock('../asks/NeedsYou', () => ({
  NeedsYouLauncher: () => (
    <button type="button" aria-label="Needs you: 2 questions waiting">
      2
    </button>
  ),
}))

vi.mock('./glance/use-system-state', () => ({
  useSystemState: () => ({
    worst: state.worst,
    chips: state.chips,
    pending: false,
    machines: '4 of 8 machines up',
  }),
}))

vi.mock('./SystemSection', () => ({
  SystemSection: () => <p>system body</p>,
  useSystemState: () => ({
    worst: state.worst,
    chips: state.chips,
    pending: false,
    machines: '4 of 8 machines up',
  }),
}))

vi.mock('./ProjectsSection', () => ({
  ProjectsSection: () => <p>projects body</p>,
  useProjectTree: () => ({ tree: { groups: state.groups, quiet: [] } }),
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
  GlanceQuota: () => <p>usage body</p>,
}))

beforeEach(() => {
  state.open.mockClear()
  state.setTier.mockClear()
  state.worst = 'failed'
  state.chips = [{ text: '3 problems', tone: 'failed' }]
  state.groups = [{ teams: [1, 2, 3] }]
  resetAuthSessionForTest()
})

afterEach(() => {
  vi.unstubAllGlobals()
  resetAuthSessionForTest()
})

describe('Rail', () => {
  it('opens Search, System, Projects (with /projects link), Usage, and Settings popovers without widening', () => {
    render(<Rail slots={[]} onSelect={vi.fn()} onNewSession={vi.fn()} />)

    // Search icon opens search popover in Rail.
    fireEvent.click(screen.getByTestId('rail-search'))
    const searchDialog = screen.getByRole('dialog', { name: 'Search' })
    expect(within(searchDialog).getByRole('searchbox')).toBeVisible()
    fireEvent.keyDown(within(searchDialog).getByRole('searchbox'), {
      key: 'Escape',
    })
    expect(screen.queryByRole('dialog', { name: 'Search' })).toBeNull()

    // Projects popover exposes direct link to /projects.
    fireEvent.click(screen.getByTestId('rail-projects'))
    const projDialog = screen.getByRole('dialog', { name: 'Projects' })
    expect(
      within(projDialog).getByRole('link', { name: 'Projects' }),
    ).toHaveAttribute('href', '/projects')
    fireEvent.keyDown(projDialog, { key: 'Escape' })

    // System icon in Rail footer reflects worst state and opens System popover.
    expect(screen.getByTestId('rail-system')).toHaveAttribute(
      'data-worst',
      'failed',
    )
    fireEvent.click(screen.getByTestId('rail-system'))
    expect(screen.getByRole('dialog', { name: 'System' })).toBeVisible()
    expect(state.setTier).not.toHaveBeenCalled()
    expect(state.open).not.toHaveBeenCalled()
  })

  it('includes My machines and hides owner controls in an interactive collaborator’s Rail', async () => {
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
              permissions: { viewChanges: true, interactiveTerminals: true },
            }),
            { status: 200 },
          )
        }
        return new Response('{}', { status: 404 })
      }),
    )

    render(<Rail slots={[]} onSelect={vi.fn()} onNewSession={vi.fn()} />)

    await waitFor(() => {
      expect(screen.getByTestId('rail-collaborator-badge')).toBeVisible()
    })

    expect(screen.getByRole('button', { name: /^Needs you/ })).toBeVisible()
    expect(screen.queryByTestId('rail-system')).toBeNull()
    expect(screen.queryByTestId('rail-usage')).toBeNull()
    expect(
      screen.queryByRole('button', { name: 'Aico updates for my machines' }),
    ).toBeNull()
    expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull()

    expect(screen.getByTestId('rail-search')).toBeVisible()
    expect(screen.getByTestId('rail-projects')).toBeVisible()
    expect(screen.getByTestId('rail-changes')).toBeVisible()
    expect(screen.queryByTestId('rail-history')).toBeNull()
    expect(screen.getByRole('button', { name: 'My machines' })).toBeVisible()
  })
})
