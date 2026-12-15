import {
  type Monitor,
  type MonitorAction,
  type MonitorHistory,
  newMonitor,
} from '@aico/shared/monitors'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { at } from '@/lib/status'
import { MonitoringPage } from './MonitoringPage'

vi.mock('@/lib/hooks/use-media-query', () => ({ useMediaQuery: () => true }))
vi.mock('@/lib/hooks/use-project-settings', () => ({
  useProjectSettings: () => ({ projects: [{ id: 'app', name: 'App' }] }),
}))
vi.mock('next/link', () => ({
  default: (props: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a {...props} />
  ),
}))

const checkConfig = {
  ...newMonitor,
  id: 'site:test',
  title: 'Example',
  target: 'https://example.org/',
}
const check: Monitor = { ...checkConfig, latest: null, next: null }
const launchConfig = {
  ...newMonitor,
  id: 'site:seeyousunday',
  title: 'Sunday',
  target: 'seeyousunday.com',
}
const launch: Monitor = {
  ...launchConfig,
  next: null,
  builtin: {
    source: 'launch',
    description: 'Homepage and signup form.',
    intervalMin: 5,
    phone: true,
  },
  latest: {
    state: 'warn',
    detail: 'Unexpected response',
    ms: null,
    at: 12345,
    days: null,
  },
}
function open(
  initial: Monitor[] = [],
  sources: Monitor[] = [],
  history?: (days: 1 | 7) => MonitorHistory,
) {
  let monitors = initial
  let builtins = sources
  let removedBuiltins: Monitor[] = []
  const actions: MonitorAction[] = []
  const now = Math.floor(Date.now() / 1000)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url, options) => {
      expect(url).toBe('/api/monitors')
      expect(options.method).toBe('POST')
      const action = JSON.parse(options.body) as MonitorAction
      actions.push(action)
      switch (action.op) {
        case 'save':
          if (builtins.some((item) => item.id === action.monitor.id)) {
            builtins = builtins.map((item) =>
              item.id === action.monitor.id
                ? { ...item, ...action.monitor }
                : item,
            )
            break
          }
          if (action.monitor.target === 'invalid')
            return Response.json(
              { detail: 'Enter a hostname.' },
              { status: 400 },
            )
          monitors = [{ ...check, ...action.monitor, id: 'site:test' }]
          break
        case 'check':
          monitors = [
            {
              ...monitors[0],
              latest: {
                at: now,
                state: 'ok',
                detail: 'Homepage passed',
                ms: 28,
                days: 22,
              },
            },
          ]
          break
        case 'delete':
          if (builtins.some((item) => item.id === action.id)) {
            removedBuiltins = sources.filter((item) => item.id === action.id)
            builtins = builtins.filter((item) => item.id !== action.id)
            break
          }
          monitors = []
          break
        case 'restore':
          builtins = [
            ...builtins,
            ...removedBuiltins.filter((item) => item.id === action.id),
          ]
          removedBuiltins = removedBuiltins.filter(
            (item) => item.id !== action.id,
          )
          break
        case 'history':
          if (history) return Response.json(history(action.days))
          if (builtins.some((item) => item.id === action.id))
            return Response.json({
              count: 1,
              uptime: 100,
              points: [{ at: now, ms: null, state: 'ok' }],
              incidents: [],
            })
          return Response.json({
            count: 3,
            uptime: action.days === 1 ? 99.9 : 99,
            points: [
              { at: now - 140, state: 'failed', ms: null },
              { at: now - 120, state: 'ok', ms: 500 },
              { at: now, state: 'ok', ms: 28 },
            ],
            incidents: [
              { start: now - 140, end: now - 120, detail: 'HTTP 503' },
            ],
          })
      }
      return Response.json({ monitors, builtins, removedBuiltins })
    }),
  )
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MonitoringPage />
    </QueryClientProvider>,
  )
  return actions
}

const click = (name: string) =>
  fireEvent.click(screen.getByRole('button', { name }))
const enter = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
afterEach(() => vi.unstubAllGlobals())

describe('Monitoring', () => {
  it('uses separate schedules and preserves a rejected draft for correction', async () => {
    const actions = open()
    await screen.findByText('No monitors yet')
    click('Add monitor')
    expect(screen.getByLabelText('At home')).toHaveValue('5')
    expect(screen.getByLabelText('Phone fallback')).toHaveValue('30')
    enter('Name (optional)', 'Public page')
    enter('Website address', 'invalid')
    enter('At home', '1')
    enter('Phone fallback', '15')
    click('Save monitor')
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Enter a hostname.',
    )
    expect(screen.getByLabelText('Name (optional)')).toHaveValue('Public page')
    enter('Website address', 'http://example.org')
    expect(screen.getByLabelText('Phone fallback')).toBeDisabled()
    enter('Website address', 'https://example.org')
    expect(screen.getByLabelText('Phone fallback')).toHaveValue('15')
    fireEvent.click(screen.getByRole('switch', { name: 'Phone alerts' }))
    fireEvent.click(screen.getByRole('switch', { name: 'Notify on recovery' }))
    fireEvent.click(screen.getByText('Alert rules and project'))
    enter('Consecutive failures', '3')
    enter('Slow above (ms)', '3100')
    enter('Days before certificate expires', '21')
    enter('Project', 'App')
    fireEvent.change(screen.getByLabelText(/Expected text/), {
      target: { value: 'Sign up' },
    })
    click('Save monitor')
    await screen.findByText('Public page')
    expect(actions).toHaveLength(3)
    expect(actions[2]).toEqual({
      op: 'save',
      monitor: {
        ...newMonitor,
        title: 'Public page',
        target: 'https://example.org',
        homeMin: 1,
        phoneMin: 15,
        project: 'App',
        contains: 'Sign up',
        recovery: false,
        alerts: true,
        failures: 3,
        slowMs: 3100,
        certDays: 21,
      },
    })
  })

  it('keeps private targets at home and clears web-only settings for port checks', async () => {
    const actions = open([{ ...check, contains: 'Check this' }])
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    enter('Check', 'tcp')
    enter('Hostname or IP', '192.168.1.22')
    enter('Port', '8443')
    fireEvent.click(screen.getByRole('switch', { name: 'Private network' }))
    expect(screen.getByLabelText('Phone fallback')).toHaveValue('0')
    expect(screen.getByLabelText('Phone fallback')).toBeDisabled()
    expect(screen.getByText(/starts a new history/)).toBeVisible()
    click('Save changes')
    await screen.findByText(/TCP · 192.168.1.22/)
    expect(actions[1]).toEqual({
      op: 'save',
      previous: { ...checkConfig, contains: 'Check this' },
      monitor: {
        ...newMonitor,
        id: check.id,
        title: 'Example',
        kind: 'tcp',
        port: 8443,
        target: '192.168.1.22',
        private: true,
        certDays: 0,
        phoneMin: 0,
      },
    })
  })

  it('keeps a conflicting draft open and reloads the changed settings when closed', async () => {
    const rows = [check]
    open(rows)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    enter('Name (optional)', 'My draft')
    rows[0] = { ...check, title: 'Changed remotely', alerts: true }
    vi.mocked(fetch).mockResolvedValueOnce(
      Response.json({ detail: 'Refresh Monitoring.' }, { status: 409 }),
    )
    click('Save changes')
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Refresh Monitoring.',
    )
    expect(screen.getByLabelText('Name (optional)')).toHaveValue('My draft')
    click('Cancel')
    expect(await screen.findByText('Changed remotely')).toBeVisible()
    expect(screen.getByText(/Phone alerts on/)).toBeVisible()
  })

  it('runs once, loads history on demand, switches periods and preserves peaks despite gaps', async () => {
    const actions = open([check])
    fireEvent.click(await screen.findByRole('button', { name: 'Check now' }))
    await screen.findByText('28 ms')
    expect(actions).toEqual([{ op: 'list' }, { op: 'check', id: check.id }])
    click('History')
    await screen.findByText('99.9% uptime')
    expect(screen.getByText(/30 min peaks/)).toBeVisible()
    expect(screen.queryByText(/Typical/)).toBeNull()
    expect(screen.queryByText('Recent issues')).toBeNull()
    expect(screen.getByText('HTTP 503')).toBeVisible()
    expect(
      screen
        .getByRole('img', { name: /24 hours.*Peak 500 ms/ })
        .querySelectorAll('[data-state="failed"]'),
    ).toHaveLength(1)
    const slider = screen.getByRole('slider', {
      name: 'Explore response times',
    })
    fireEvent.focus(slider)
    expect(slider).toHaveAttribute(
      'aria-valuetext',
      expect.stringContaining('Failed · 500 ms'),
    )
    fireEvent.change(slider, { target: { value: '0' } })
    expect(slider).toHaveAttribute(
      'aria-valuetext',
      expect.stringContaining('No data'),
    )
    click('7 days')
    await screen.findByText('99% uptime')
    expect(screen.getByText(/3 hr peaks/)).toBeVisible()
    expect(actions.slice(2)).toEqual([
      { op: 'history', id: check.id, days: 1 },
      { op: 'history', id: check.id, days: 7 },
    ])
  })

  it('separates scheduled timings and brief issues from chart peaks and incidents', async () => {
    const now = Date.now()
    const end = Math.floor(now / 1000)
    const peakAt = end - 4100
    const failedAt = end - 800
    const slow = 'Response took 2080 ms, over the 2000 ms limit.'
    open([check], [], () => ({
      count: 100,
      uptime: 99,
      incidents: [],
      points: [
        { at: peakAt, state: 'warn', ms: 2080 },
        { at: failedAt, state: 'failed', ms: 230 },
        { at: end, state: 'ok', ms: 3000 },
      ],
      diagnostics: {
        timed: 100,
        medianMs: 125,
        p95Ms: 320,
        peakAt,
        peakMs: 2080,
        failed: 1,
        warnings: 3,
        unknown: 1,
        recent: [
          { at: failedAt, state: 'failed', detail: 'HTTP 503', ms: 230 },
          { at: peakAt, state: 'warn', detail: slow, ms: 2080 },
        ],
      },
    }))
    fireEvent.click(await screen.findByRole('button', { name: 'History' }))
    const recent = await screen.findByRole('list', { name: 'Recent issues' })
    expect(screen.getByText('101 scheduled checks')).toBeVisible()
    expect(screen.getByText('1 failure')).toBeVisible()
    expect(screen.getByText('3 warnings')).toBeVisible()
    expect(screen.getByText(/1 unconfirmed/)).toBeVisible()
    expect(screen.getByText('Typical 125 ms')).toBeVisible()
    expect(screen.getByText('95% within 320 ms')).toBeVisible()
    expect(screen.getByText(/Scheduled peak/)).toHaveTextContent(
      `Scheduled peak 2080 ms · ${at(peakAt * 1000, now)}`,
    )
    expect(
      screen.getByText(/Chart peak across all checks 3000 ms/),
    ).toBeVisible()
    const chart = screen.getByRole('slider', { name: 'Explore response times' })
    fireEvent.focus(chart)
    expect(chart).toHaveAttribute(
      'aria-valuetext',
      expect.stringMatching(/30 min from .*3000 ms peak/),
    )
    expect(recent.firstElementChild).toHaveTextContent(
      `${at(failedAt * 1000, now)} · Failed · 230 ms`,
    )
    expect(within(recent).getByText('HTTP 503')).toBeVisible()
    expect(within(recent).getByText(slow)).toBeVisible()
    expect(within(recent).getAllByText(/2080 ms/)).toHaveLength(1)
    expect(screen.getByText(/No incidents recorded/)).toBeVisible()
  })

  it('identifies homepage timings and keeps unconfirmed results out of uptime', async () => {
    const now = Math.floor(Date.now() / 1000)
    open([], [launch], (days) => {
      const ms = days === 1 ? null : 145
      const issue = {
        at: now,
        ms: null,
        state: 'unknown' as const,
        detail: 'Connection unavailable',
      }
      return {
        count: ms ? 1 : 0,
        uptime: ms ? 100 : null,
        incidents: [],
        points: ms ? [{ at: now - 90000, state: 'ok', ms }, issue] : [issue],
        diagnostics: {
          timed: ms ? 1 : 0,
          medianMs: ms,
          p95Ms: ms,
          peakAt: ms ? now - 90000 : null,
          peakMs: ms,
          failed: 0,
          warnings: 0,
          unknown: 1,
          recent: [issue],
        },
      }
    })
    fireEvent.click(await screen.findByRole('button', { name: 'History' }))
    expect(await screen.findByText('Connection unavailable')).toBeVisible()
    expect(screen.queryByText(/% uptime|Scheduled peak/)).toBeNull()
    expect(
      screen.getByRole('slider', { name: 'Explore check results' }),
    ).toBeVisible()
    click('7 days')
    expect(
      await screen.findByText('Public homepage · 1 timed check'),
    ).toBeVisible()
    expect(screen.getByText('100% uptime')).toBeVisible()
    expect(screen.queryByText(/Typical|95% within/)).toBeNull()
  })

  it('keeps hourly results aligned to the server despite clock skew', async () => {
    open([], [{ ...launch, homeMin: 60 }], (days) => {
      const columns = days * 24
      const start = Math.floor(Date.now() / 1000) - columns * 3600 - 90
      return {
        start,
        columns,
        count: columns,
        uptime: 100,
        points: Array.from({ length: columns }, (_, i) => ({
          at: start + i * 3600,
          ms: null,
          state: i === 0 ? 'warn' : 'ok',
        })),
        incidents: [],
      }
    })
    fireEvent.click(await screen.findByRole('button', { name: 'History' }))
    for (const [period, bins] of [
      ['24 hours', 24],
      ['7 days', 168],
    ] as const) {
      if (period === '7 days') click(period)
      const plot = await screen.findByRole('img', { name: new RegExp(period) })
      expect(plot.children).toHaveLength(bins)
      expect(plot.querySelectorAll('[data-state]')).toHaveLength(bins)
      expect(plot.firstElementChild).toHaveAttribute('data-state', 'warn')
      expect(screen.getByText(/1 hr intervals/)).toBeVisible()
    }
  })

  it('pauses and resumes without sending results or removing anything before confirmation', async () => {
    const actions = open([check])
    fireEvent.click(await screen.findByRole('button', { name: 'Pause' }))
    await screen.findByText('Paused')
    expect(actions[1]).toEqual({
      op: 'save',
      previous: checkConfig,
      monitor: { ...checkConfig, enabled: false },
    })
    click('Resume')
    await screen.findByText('Waiting')
    expect(actions[2]).toEqual({
      op: 'save',
      previous: { ...checkConfig, enabled: false },
      monitor: checkConfig,
    })
    click('Remove')
    click('Cancel')
    expect(screen.getByRole('button', { name: 'Remove' })).toHaveFocus()
    expect(actions).toHaveLength(3)
    click('Remove')
    click('Remove monitor')
    await waitFor(() =>
      expect(screen.getByText('No monitors yet')).toBeVisible(),
    )
    expect(actions[3]).toEqual({
      op: 'delete',
      id: check.id,
      previous: checkConfig,
    })
  })

  it('edits tracking and alerts without changing the built-in source or sending results', async () => {
    const actions = open([check], [launch])
    await screen.findByText('Sunday')
    expect(screen.getByRole('button', { name: 'Check now' })).toBeVisible()
    click('Attention 1')
    expect(screen.queryByText('Example')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Check now' })).toBeNull()
    click('History')
    expect(
      await screen.findByRole('slider', { name: 'Explore check results' }),
    ).toBeVisible()
    click('Edit')
    expect(screen.getByText(/Homepage and signup form/)).toBeVisible()
    expect(screen.getByText(/Status check every 5 min/)).toBeVisible()
    expect(screen.getByLabelText('Name (optional)')).toHaveAttribute(
      'placeholder',
      'Use the default name',
    )
    expect(screen.queryByLabelText('Check')).toBeNull()
    expect(screen.queryByLabelText('Website address')).toBeNull()
    expect(
      within(screen.getByLabelText('History interval')).queryByRole('option', {
        name: 'Every 1 min',
      }),
    ).toBeNull()
    enter('History interval', '30')
    enter('Phone fallback', '60')
    enter('Name (optional)', 'Launch')
    enter('Project', 'Church finder')
    fireEvent.click(screen.getByRole('switch', { name: 'Phone alerts' }))
    click('Save changes')
    await screen.findByText('Launch')
    await waitFor(() =>
      expect(actions.at(-1)).toEqual({ op: 'history', id: launch.id, days: 1 }),
    )
    expect(actions.at(-2)).toEqual({
      op: 'save',
      previous: launchConfig,
      monitor: {
        ...newMonitor,
        id: launch.id,
        target: launch.target,
        title: 'Launch',
        project: 'Church finder',
        phoneMin: 60,
        homeMin: 30,
        alerts: true,
      },
    })
    expect(screen.getByText('Example')).toBeVisible()
    enter('Find a monitor', 'church')
    expect(screen.queryByText('Example')).toBeNull()
    click('Pause')
    await screen.findByText('Paused')
    click('Paused 1')
    click('Resume')
    expect(
      await screen.findByText('No monitors match these filters.'),
    ).toBeVisible()
    expect(screen.getByRole('button', { name: 'Clear filters' })).toHaveFocus()
    click('Clear filters')
    expect(screen.getByText('Example')).toBeVisible()
  })

  it('distinguishes a paused source from a warning or a paused tracker', async () => {
    open([], [{ ...launch, builtin: { ...launch.builtin!, paused: true } }])
    expect(await screen.findByText('Source paused')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Attention 0' })).toBeVisible()
    click('Paused 1')
    expect(screen.getByRole('button', { name: 'Pause' })).toBeVisible()
    click('Edit')
    expect(screen.getByText(/Status check paused/)).toBeVisible()
    expect(screen.queryByText(/Status check every/)).toBeNull()
  })

  it('keeps sign-in checks at home and allows confirmed removal and restoration', async () => {
    const actions = open(
      [],
      [
        {
          ...launch,
          phoneMin: 0,
          builtin: {
            source: 'access',
            phone: false,
            intervalMin: 5,
            description: 'Sign-in page',
          },
        },
      ],
    )
    await screen.findByText('Sunday')
    click('Edit')
    expect(screen.queryByLabelText('Phone fallback')).toBeNull()
    expect(screen.getByRole('switch', { name: 'Phone alerts' })).toBeVisible()
    click('Cancel')
    expect(screen.getByRole('button', { name: 'Edit' })).toHaveFocus()
    click('Remove')
    expect(screen.getByText(/Status check will continue/)).toBeVisible()
    click('Cancel')
    expect(actions).toHaveLength(1)
    click('Remove')
    click('Remove monitor')
    fireEvent.click(await screen.findByText(/Removed built-ins/))
    click('Restore')
    await screen.findByRole('button', { name: 'Edit' })
    expect(screen.queryByText(/Removed built-ins/)).toBeNull()
    expect(actions.slice(1)).toEqual([
      {
        op: 'delete',
        id: launch.id,
        previous: { ...launchConfig, phoneMin: 0 },
      },
      { op: 'restore', id: launch.id },
    ])
  })
})
