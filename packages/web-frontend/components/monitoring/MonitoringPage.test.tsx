import {
  type Monitor,
  type MonitorAction,
  newMonitor,
} from '@aico/shared/monitors'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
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

const check: Monitor = {
  ...newMonitor,
  id: 'site:test',
  title: 'Example',
  target: 'https://example.org/',
  latest: null,
  next: null,
}
function open(initial: Monitor[] = []) {
  let monitors = initial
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
          monitors = []
          break
        case 'history':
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
      return Response.json({ monitors })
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
    await screen.findByText('No custom monitors yet')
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

  it('runs once, loads history on demand, switches periods and preserves peaks despite gaps', async () => {
    const actions = open([check])
    fireEvent.click(await screen.findByRole('button', { name: 'Check now' }))
    await screen.findByText('28 ms')
    expect(actions).toEqual([{ op: 'list' }, { op: 'check', id: check.id }])
    click('History')
    await screen.findByText('99.9% uptime')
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
    expect(actions.slice(2)).toEqual([
      { op: 'history', id: check.id, days: 1 },
      { op: 'history', id: check.id, days: 7 },
    ])
  })

  it('pauses and resumes without sending results or removing anything before confirmation', async () => {
    const actions = open([check])
    fireEvent.click(await screen.findByRole('button', { name: 'Pause' }))
    await screen.findByText('Paused')
    expect(actions[1]).toEqual({
      op: 'save',
      monitor: {
        ...newMonitor,
        title: 'Example',
        target: check.target,
        id: check.id,
        enabled: false,
      },
    })
    click('Resume')
    await screen.findByText('Waiting')
    click('Remove')
    click('Cancel')
    expect(actions).toHaveLength(3)
    click('Remove')
    click('Remove monitor')
    await waitFor(() =>
      expect(screen.getByText('No custom monitors yet')).toBeVisible(),
    )
    expect(actions[3]).toEqual({ op: 'delete', id: check.id })
  })
})
