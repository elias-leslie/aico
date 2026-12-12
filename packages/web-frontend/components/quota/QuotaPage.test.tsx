import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { UsageReport } from '@/lib/quota-usage'
import { QuotaPage } from './QuotaPage'

const usage = vi.hoisted(() => ({ report: null as unknown }))
vi.mock('@/lib/hooks/use-usage', () => ({
  useUsage: () => ({
    query: { isPending: false, isError: false, isFetching: false },
    report: usage.report,
  }),
}))

const provider = (over: object) => ({
  id: 'p',
  name: 'OpenCode Go',
  status: 'used_up',
  answer: 'Available now',
  plan: null,
  windows: [],
  credits: null,
  problem: null,
  spend: { unit: null, recorded_since: null, days: [] },
  by_project: {
    tracked: false,
    unit: null,
    from: '',
    to: '',
    total: 0,
    items: [],
  },
  ...over,
})

const show = (providers: object[]) => {
  usage.report = {
    as_of: new Date().toISOString(),
    collected_at: new Date().toISOString(),
    providers,
  } satisfies UsageReport | object
  return render(<QuotaPage />)
}

describe('Quota page copy', () => {
  it('keeps the daily table for a measured zero and distinguishes missing readings', () => {
    const day = { day: '2026-11-06', credits: null, tokens: 0, requests: 0 }
    show(
      [true, false].map((recorded) =>
        provider({
          id: recorded ? 'claude' : 'codex',
          name: recorded ? 'Claude' : 'Codex',
          spend: {
            unit: 'tokens',
            recorded_since: day.day,
            days: [{ ...day, recorded }],
          },
        }),
      ),
    )
    expect(screen.getByText('0 tokens over 1 day')).toBeVisible()
    expect(screen.getByText('Show each day')).toBeVisible()
    expect(screen.queryByRole('img')).toBeNull()
    expect(
      screen.getByText('No daily usage recorded for Codex in this period.'),
    ).toBeVisible()
  })

  it('leads with one plain answer, then the windows', () => {
    show([
      provider({
        status: 'used_up',
        answer: 'Used up until Nov 8, 7:00 PM EST (weekly)',
        windows: [
          {
            label: 'weekly',
            state: 'used_up',
            left_percent: 0,
            resets_at: null,
            length_seconds: 604800,
            resets_in_seconds: null,
            text: 'weekly used up until Nov 8, 7:00 PM EST',
          },
        ],
      }),
    ])
    expect(
      screen.getByText('Used up until Nov 8, 7:00 PM EST (weekly).'),
    ).toBeInTheDocument()
    expect(
      screen.getByText('Weekly used up until Nov 8, 7:00 PM EST'),
    ).toBeInTheDocument()
    expect(
      screen.getByText('The bar shows how much you have left.'),
    ).toBeInTheDocument()
  })

  it('says what running on credits means for today', () => {
    show([
      provider({
        name: 'Codex',
        status: 'on_credits',
        answer:
          'Available on credits until the Nov 11 reset; 4.5K credits left, enough at the recent pace',
        windows: [],
      }),
    ])
    expect(
      screen.getByText(
        'Available on credits until the Nov 11 reset; 4.5K credits left, enough at the recent pace.',
      ),
    ).toBeInTheDocument()
  })

  it('splits Claude and Codex use by project and says the others are not tracked', () => {
    const split = (over: object) => ({
      by_project: {
        tracked: true,
        unit: 'tokens',
        from: '2026-11-01',
        to: '2026-11-07',
        total: 4000,
        items: [
          {
            id: 'aico',
            name: 'Aico',
            kind: 'project',
            amount: 3000,
            share: 0.75,
          },
          {
            id: null,
            name: 'Other folders',
            kind: 'other',
            amount: 1000,
            share: 0.25,
          },
        ],
        ...over,
      },
    })
    show([
      provider({ id: 'claude', name: 'Claude', ...split({}) }),
      provider({ id: 'codex', name: 'Codex', ...split({ unit: 'credits' }) }),
      provider({ id: 'opencode-go', name: 'OpenCode Go' }),
    ])
    expect(
      screen.getByText('Tokens by project, last 7 days'),
    ).toBeInTheDocument()
    expect(
      screen.getByText('Spent by project, last 7 days'),
    ).toBeInTheDocument()
    expect(screen.getAllByText('75% · 3.0K')).toHaveLength(2)
    expect(screen.getByText('Not tracked by project.')).toBeInTheDocument()
  })

  it('does not call an empty split zero', () => {
    show([
      provider({
        name: 'Claude',
        by_project: {
          tracked: true,
          unit: null,
          from: '2026-11-01',
          to: '2026-11-07',
          total: 0,
          items: [],
        },
      }),
    ])
    expect(
      screen.getByText(/Nothing recorded for Claude in the last 7 days/),
    ).toBeInTheDocument()
  })

  it('renders both Antigravity pools separately and labels Pi Google AI Ultra bonus pool honestly without fake percentages', () => {
    show([
      provider({
        id: 'antigravity',
        name: 'Antigravity',
        status: 'ok',
        answer: 'Available now',
        pools: [
          {
            id: 'antigravity',
            name: 'Gemini Models',
            description:
              'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
            status: 'ok',
            answer: 'Available now',
            windows: [
              {
                label: '5h',
                state: 'ok',
                left_percent: 98.2,
                resets_at: '2026-12-11T17:55:03Z',
                length_seconds: 18_000,
                resets_in_seconds: 9000,
                text: '5h 98.2% left, resets Dec 11, 12:55 PM EST',
              },
            ],
          },
          {
            id: 'antigravity-3p',
            name: 'Claude and GPT models',
            description:
              'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
            status: 'ok',
            answer: 'Available now',
            windows: [
              {
                label: 'weekly',
                state: 'ok',
                left_percent: 100,
                resets_at: null,
                length_seconds: 604_800,
                resets_in_seconds: null,
                text: 'weekly 100% left',
              },
            ],
          },
        ],
      }),
      provider({
        id: 'google-ai-ultra',
        name: 'Google AI Ultra (Pi)',
        status: 'ok',
        answer:
          'Separate 3rd-party bonus pool (Dec 9, 2026 – Jan 9, 2027); does not draw down Antigravity limits',
        windows: [],
        allowance: {
          kind: 'third_party_bonus',
          separate_from: ['antigravity'],
          pilot_start: '2026-12-09T00:00:00Z',
          pilot_end: '2027-01-10T00:00:00Z',
          pilot_label: 'Dec 9, 2026 – Jan 9, 2027',
          active: true,
          note: 'Separate monthly bonus allowance for approved 3rd-party harnesses. Google does not expose a % remaining meter.',
        },
        activity: {
          days: 7,
          requests: 9,
          tokens: 64_000,
          sessions: 2,
          models: [
            {
              model: 'gemini-4-hydrogen',
              requests: 9,
              tokens: 64_000,
              sessions: 2,
            },
          ],
        },
      }),
    ])
    expect(screen.getByText('Gemini Models')).toBeInTheDocument()
    expect(screen.getByText('Claude and GPT models')).toBeInTheDocument()
    expect(
      screen.getByText('5h 98.2% left, resets Dec 11, 12:55 PM EST'),
    ).toBeInTheDocument()
    expect(screen.getByText('Weekly 100% left')).toBeInTheDocument()
    expect(screen.getByText('Bonus pool')).toBeInTheDocument()
    expect(
      screen.getByText(/Google does not expose a % remaining meter/),
    ).toBeInTheDocument()
    expect(screen.getByText('gemini-4-hydrogen')).toBeInTheDocument()
    expect(screen.getByText('2 sessions')).toBeInTheDocument()
    expect(
      screen.queryByText(/No usage windows read yet for Google AI Ultra/),
    ).toBeNull()
  })
})
