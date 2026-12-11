import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { QuotaMeter } from './QuotaMeter'

const state = vi.hoisted(() => ({ usage: {} as Record<string, unknown> }))
vi.mock('@/lib/hooks/use-usage', () => ({ useUsage: () => state.usage }))

const window = (left: number) => ({
  label: 'weekly',
  state: 'ok',
  left_percent: left,
  resets_at: new Date(Date.now() + 2 * 86_400_000).toISOString(),
  length_seconds: 1000,
  resets_in_seconds: 400,
  text: `weekly ${left}% left`,
})
const provider = (id: string, name: string, left: number, used = false) => ({
  id,
  name,
  status: used ? 'used_up' : 'ok',
  answer: 'Available',
  plan: 'Max',
  windows: [
    used ? { ...window(0), state: 'used_up', left_percent: 0 } : window(left),
  ],
  credits: null,
  problem: null,
  spend: { unit: null, recorded_since: null, days: [] },
  by_project: { tracked: false, unit: null, total: 0, items: [] },
})
const usage = (providers: unknown[], over: object = {}) => ({
  report: { as_of: '', collected_at: new Date().toISOString(), providers },
  query: { isError: false, isFetching: false, refetch: vi.fn() },
  loading: false,
  failed: false,
  stale: false,
  ...over,
})
const view = (icon = false) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <QuotaMeter icon={icon} />
    </QueryClientProvider>,
  )

beforeEach(() => {
  state.usage = usage([provider('claude', 'Claude', 82)])
})

describe('QuotaMeter', () => {
  it('shows the lowest amount left across subscriptions', () => {
    state.usage = usage([
      provider('claude', 'Claude', 82),
      provider('codex', 'Codex', 12),
    ])
    view()
    expect(screen.getByTestId('quota-meter').textContent).toBe('12% left')
  })

  it('reads the lowest among subscriptions that still have quota, and flags one used up', () => {
    state.usage = usage([
      provider('claude', 'Claude', 69),
      provider('opencode', 'OpenCode Go', 0, true),
    ])
    view()
    const meter = screen.getByTestId('quota-meter')
    expect(meter.textContent).toBe('69% left')
    expect(meter.getAttribute('aria-label')).toMatch(
      /^Usage & limits · OpenCode Go used up/,
    )
    expect(screen.getByTestId('quota-danger')).toBeInTheDocument()
    fireEvent.click(meter)
    expect(
      screen.getByRole('dialog', { name: 'Usage & limits' }).textContent,
    ).toContain('OpenCode Go')
  })

  it('has no danger dot while every subscription has quota', () => {
    view()
    expect(screen.queryByTestId('quota-danger')).toBeNull()
  })

  it('reads 0% only when every subscription is used up', () => {
    state.usage = usage([provider('opencode', 'OpenCode Go', 0, true)])
    view()
    expect(screen.getByTestId('quota-meter').textContent).toBe('0%')
    expect(screen.getByTestId('quota-danger')).toBeInTheDocument()
  })

  it('pops out the full quota breakdown', () => {
    view()
    const meter = screen.getByTestId('quota-meter')
    expect(meter).toHaveAttribute('aria-haspopup', 'dialog')
    fireEvent.click(meter)
    expect(screen.getByRole('dialog', { name: 'Usage & limits' })).toBeVisible()
  })

  it('names itself for the rail icon too', () => {
    view(true)
    expect(
      screen.getByTestId('quota-meter').getAttribute('aria-label'),
    ).toMatch(/^Usage & limits · /)
  })

  it('says it is checking, failed or empty rather than showing zero', () => {
    state.usage = usage([], { report: null, loading: true })
    const { unmount } = view()
    expect(screen.getByTestId('quota-meter').textContent).toBe('…')
    unmount()
    state.usage = usage([], { report: null, loading: false, failed: true })
    view()
    expect(screen.getByTestId('quota-meter')).toHaveAttribute(
      'aria-label',
      'Usage & limits · couldn’t be read',
    )
  })

  it('tracks Antigravity pools and does not raise warnings for Pi bonus pool without a % meter', () => {
    state.usage = usage([
      {
        ...provider('antigravity', 'Antigravity', 98),
        pools: [
          {
            id: 'antigravity',
            name: 'Gemini Models',
            description: null,
            status: 'ok',
            answer: 'Available now',
            windows: [window(98)],
          },
          {
            id: 'antigravity-3p',
            name: 'Claude and GPT models',
            description: null,
            status: 'used_up',
            answer: 'Used up',
            windows: [{ ...window(0), state: 'used_up', left_percent: 0 }],
          },
        ],
      },
      {
        ...provider('google-ai-ultra', 'Google AI Ultra (Pi)', 0),
        status: 'ok',
        windows: [],
        allowance: {
          kind: 'third_party_bonus',
          separate_from: ['antigravity'],
          pilot_start: '2026-12-09T00:00:00Z',
          pilot_end: '2027-01-10T00:00:00Z',
          pilot_label: 'Dec 9, 2026 – Jan 9, 2027',
          active: true,
          note: 'Google does not expose a % remaining meter.',
        },
        activity: {
          days: 7,
          requests: 2,
          tokens: 12_000,
          sessions: 1,
          models: [],
        },
      },
    ])
    view()
    const meter = screen.getByTestId('quota-meter')
    expect(meter.textContent).toBe('98% left')
    expect(screen.getByTestId('quota-danger')).toBeInTheDocument()
    expect(meter.getAttribute('aria-label')).toContain(
      'Antigravity (Gemini 98% left, Claude & GPT used up',
    )
    expect(meter.getAttribute('aria-label')).toContain(
      'Google AI Ultra (Pi) bonus pool · 12K tok (7d)',
    )
  })
})
