import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import {
  resetProviderUpdatesForTest,
  useProviderUpdates,
} from '@/lib/hooks/use-provider-updates'
import { UpdateConfirmSheet } from './UpdateConfirmSheet'

vi.mock('./AicoReleasePanel', () => ({ AicoReleasePanel: () => null }))

function Sheet() {
  const updates = useProviderUpdates()
  return (
    <UpdateConfirmSheet
      {...updates}
      open
      onOpenChange={() => {}}
      needsAttention={updates.indicator.kind === 'attention'}
      onCheckNow={updates.checkNow}
      onStartUpdate={updates.startUpdate}
      onRetryFailed={updates.retryFailed}
      onDismissAttention={updates.dismissAttention}
    />
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
  resetProviderUpdatesForTest()
})

it('warns for the remaining retry, refreshes on refusal and retires the resolved failure', async () => {
  const tool = {
    host: 'local',
    hostname: 'workstation',
    tool: 'codex',
    name: 'Codex',
    installedVersion: '1.0.0',
    latestVersion: '2.0.0',
    latestPackage: 'codex',
    canUpdate: true,
    behind: true,
    liveSessions: 0,
    warnInPlaceNpm: true,
  }
  const current = { ...tool, installedVersion: '2.0.0', behind: false }
  const other = { ...current, tool: 'claude-code', name: 'Claude Code' }
  const lastRun = {
    runId: 'r1',
    status: 'done',
    outcome: 'failed',
    targets: [tool, other].map((t) => ({
      ...t,
      outcome: 'failed',
      beforeVersion: '1.0.0',
      afterVersion: null,
    })),
  }
  const submitted: unknown[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/provider-updates/run') {
        submitted.push(JSON.parse(String(init?.body)))
        return Response.json({ detail: 'Already current' }, { status: 400 })
      }
      return Response.json({
        lastRun,
        activeRun: null,
        checking: false,
        hosts: [
          {
            host: 'local',
            online: true,
            owned: true,
            tools: [submitted.length ? current : tool, other],
          },
        ],
      })
    }),
  )
  render(<Sheet />)
  const retry = await screen.findByTestId('update-retry')
  expect(retry).toHaveTextContent('Retry Codex')
  const warning = screen.getByTestId('inplace-npm-warning')
  expect(warning).toHaveTextContent('Codex on workstation')
  expect(warning).not.toHaveTextContent('Claude Code')
  expect(screen.getByTestId('update-run-status')).not.toHaveTextContent(
    '→ 2.0.0',
  )
  fireEvent.click(retry)
  expect(await screen.findByText('Already current')).toBeVisible()
  expect(submitted).toEqual([{ targets: [{ host: 'local', tool: 'codex' }] }])
  expect(screen.queryByTestId('update-retry')).toBeNull()
})

it('does not claim zero sessions when unreadable or offer a stale action after a failed check', async () => {
  const snapshot = {
    activeRun: null,
    lastRun: null,
    sessionsUnavailable: true,
    hosts: [
      {
        host: 'local',
        online: true,
        owned: true,
        tools: [
          {
            host: 'local',
            hostname: 'workstation',
            tool: 'codex',
            name: 'Codex',
            behind: true,
            canUpdate: true,
            liveSessions: 0,
            warnInPlaceNpm: true,
          },
        ],
      },
    ],
  }
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(Response.json(snapshot))
      .mockRejectedValueOnce(new Error('Check unavailable')),
  )
  render(<Sheet />)
  expect(await screen.findByText('Session count unavailable')).toBeVisible()
  expect(screen.getByTestId('inplace-npm-warning')).toBeVisible()
  fireEvent.click(screen.getByTestId('update-check-now'))
  await screen.findByText('Check unavailable')
  await waitFor(() =>
    expect(screen.getByTestId('update-check-now')).toBeEnabled(),
  )
  expect(screen.getByTestId('update-confirm-run')).toBeDisabled()
})

it('keeps disconnected installs distinct from failures, skipped and verified tools', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({
        activeRun: null,
        lastRun: {
          runId: 'r2',
          status: 'done',
          outcome: 'unverified',
          targets: [
            {
              host: 'gem',
              hostname: 'Gem',
              name: 'Codex',
              tool: 'codex',
              outcome: 'unverified',
            },
          ],
        },
        hosts: [
          {
            host: 'gem',
            hostname: 'Gem',
            owned: true,
            online: false,
            tools: [],
          },
        ],
      }),
    ),
  )
  render(<Sheet />)
  expect(await screen.findByText(/Codex update ran on Gem/)).toBeVisible()
  expect(screen.queryByTestId('update-retry')).toBeNull()
  expect(screen.queryByTestId('updates-all-current')).toBeNull()
})
