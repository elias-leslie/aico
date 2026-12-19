import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type ProviderUpdateRun,
  type ProviderUpdatesSnapshot,
  UPDATE_SUCCESS_CLEAR_MS,
} from '@/lib/api/provider-updates'
import { resetAicoReleaseForTest } from '@/lib/hooks/use-aico-release'
import { resetAuthSessionForTest } from '@/lib/hooks/use-auth-session'
import { resetProviderUpdatesForTest } from '@/lib/hooks/use-provider-updates'
import { SidebarUpdateIndicator } from './SidebarUpdateIndicator'

function makeSnapshot(
  overrides: Partial<ProviderUpdatesSnapshot> = {},
): ProviderUpdatesSnapshot {
  return {
    checkedAt: 1000,
    checking: false,
    behindCount: 2,
    hosts: [
      {
        host: 'local',
        hostname: 'davion-sidarli',
        owned: true,
        online: true,
        state: 'connected',
        rawState: 'connected',
        liveSessions: 3,
        tools: [
          {
            host: 'local',
            hostname: 'davion-sidarli',
            tool: 'claude-code',
            name: 'Claude Code',
            installedVersion: '2.1.345',
            latestVersion: '2.1.350',
            behind: true,
            liveSessions: 2,
            installPath: '/home/k/.local/bin/claude',
            updateCommand: ['claude', 'update'],
            inPlaceNpm: false,
            warnInPlaceNpm: false,
            latestPackage: '@anthropic-ai/claude-code',
            configSource: 'discovered',
            canUpdate: true,
            hostOnline: true,
            hostState: 'connected',
          },
          {
            host: 'local',
            hostname: 'davion-sidarli',
            tool: 'codex',
            name: 'Codex',
            installedVersion: '0.174.0',
            latestVersion: '0.175.0',
            behind: true,
            liveSessions: 1,
            installPath: '/home/k/.codex/bin/codex',
            updateCommand: ['npm', 'install', '-g', '@openai/codex@latest'],
            inPlaceNpm: true,
            warnInPlaceNpm: true,
            latestPackage: '@openai/codex',
            configSource: 'discovered',
            canUpdate: true,
            hostOnline: true,
            hostState: 'connected',
          },
        ],
      },
      {
        host: 'agent-work',
        hostname: 'agent-work',
        owned: true,
        online: false,
        state: 'off',
        rawState: 'powered_off',
        liveSessions: 0,
        tools: [],
      },
    ],
    activeRun: null,
    lastRun: null,
    models: { total: 10, discoveredCount: 1, newCount: 1, byProvider: {} },
    ...overrides,
  }
}

describe('SidebarUpdateIndicator and UpdateConfirmSheet', () => {
  beforeEach(() => {
    localStorage.clear()
    resetAicoReleaseForTest()
    resetAuthSessionForTest()
    resetProviderUpdatesForTest()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    resetAicoReleaseForTest()
    resetAuthSessionForTest()
    resetProviderUpdatesForTest()
  })

  it('stays hidden for collaborators even when updates exist', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/auth/session') {
        return Response.json({
          enabled: true,
          role: 'collaborator',
          name: 'Nate Freeman',
        })
      }
      if (String(input) === '/api/provider-updates') {
        return Response.json(makeSnapshot())
      }
      return Response.json({}, { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<SidebarUpdateIndicator />)
    await waitFor(() => {
      expect(screen.queryByTestId('footer-updates')).toBeNull()
    })
  })

  it('refreshes on open, distinguishes a missing version response and keeps manual choices', async () => {
    const snap = makeSnapshot()
    let reads = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === '/api/auth/session')
          return Response.json({ role: 'owner' })
        if (String(input) === '/api/provider-updates') {
          reads++
          return Response.json(snap)
        }
        return Response.json({}, { status: 404 })
      }),
    )
    render(<SidebarUpdateIndicator />)
    const btn = await screen.findByTestId('footer-updates')
    const guest = snap.hosts[1]!
    Object.assign(guest, {
      state: 'connected',
      rawState: 'connected',
      online: true,
      versionsUnavailable: true,
    })
    fireEvent.click(btn)
    fireEvent.click(
      (await screen.findByTestId('update-row-local-codex')).querySelector(
        'input',
      )!,
    )
    expect(
      await screen.findByText(/couldn.t read tool versions on agent-work/i),
    ).toBeVisible()
    expect(screen.getByTestId('update-confirm-run')).toHaveTextContent(
      'Update Claude Code',
    )
    expect(reads).toBe(2)
    expect(screen.queryByTestId('update-host-off-agent-work')).toBeNull()
    expect(
      screen.getByTestId('update-row-local-codex').querySelector('input'),
    ).not.toBeChecked()
    expect(screen.getByTestId('update-check-now')).toBeEnabled()
  })

  it('shows ↑ with amber dot, opens confirm sheet with off-host skip and in-place npm warning, streams logs, and clears after 3s on success', async () => {
    let snap = makeSnapshot()
    let runDone = false
    let reads = 0
    let delayed!: (response: Response) => void
    const beforeStart = new Promise<Response>((resolve) => {
      delayed = resolve
    })
    const runningRun: ProviderUpdateRun = {
      runId: 'run-ok',
      status: 'running',
      outcome: 'running',
      completed: 0,
      total: 2,
      startedAt: 10,
      finishedAt: null,
      targets: [
        {
          host: 'local',
          hostname: 'davion-sidarli',
          tool: 'claude-code',
          name: 'Claude Code',
          beforeVersion: '2.1.345',
          afterVersion: null,
          latestVersion: '2.1.350',
          outcome: 'running',
          error: null,
          startedAt: 10,
          finishedAt: null,
        },
        {
          host: 'local',
          hostname: 'davion-sidarli',
          tool: 'codex',
          name: 'Codex',
          beforeVersion: '0.174.0',
          afterVersion: null,
          latestVersion: '0.175.0',
          outcome: 'pending',
          error: null,
          startedAt: null,
          finishedAt: null,
        },
      ],
    }
    const doneRun: ProviderUpdateRun = {
      ...runningRun,
      status: 'done',
      outcome: 'updated',
      completed: 2,
      finishedAt: 20,
      targets: runningRun.targets.map((t) => ({
        ...t,
        outcome: 'updated',
        afterVersion: t.latestVersion,
        finishedAt: 20,
      })),
    }

    vi.stubGlobal('EventSource', undefined)
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === '/api/auth/session') {
          return Response.json({ enabled: false, role: 'owner' })
        }
        if (url === '/api/provider-updates') {
          if (++reads === 2) return beforeStart
          return Response.json(snap)
        }
        if (url === '/api/provider-updates/run' && init?.method === 'POST') {
          return Response.json(
            { runId: 'run-ok', run: runningRun },
            { status: 202 },
          )
        }
        if (url === '/api/provider-updates/log/run-ok') {
          if (!runDone) {
            runDone = true
            snap = makeSnapshot({
              behindCount: 0,
              hosts: [
                {
                  ...snap.hosts[0]!,
                  tools: snap.hosts[0]!.tools.map((t) => ({
                    ...t,
                    installedVersion: t.latestVersion,
                    behind: false,
                  })),
                },
                snap.hosts[1]!,
              ],
              lastRun: doneRun,
            })
            return Response.json({
              runId: 'run-ok',
              run: doneRun,
              lines: [
                '[davion-sidarli] Claude Code updated (2.1.345 → 2.1.350)',
              ],
              text: '[davion-sidarli] Claude Code updated (2.1.345 → 2.1.350)',
            })
          }
          return Response.json({
            runId: 'run-ok',
            run: doneRun,
            lines: ['[davion-sidarli] Claude Code updated (2.1.345 → 2.1.350)'],
            text: '[davion-sidarli] Claude Code updated (2.1.345 → 2.1.350)',
          })
        }
        return Response.json({}, { status: 404 })
      }),
    )

    render(<SidebarUpdateIndicator />)

    // Indicator appears with amber dot
    const btn = await screen.findByTestId('footer-updates')
    expect(btn).toHaveAttribute('data-update-state', 'available')
    expect(screen.getByTestId('update-available-dot')).toBeInTheDocument()

    // Open confirm sheet
    fireEvent.click(btn)
    expect(await screen.findByTestId('update-confirm-sheet')).toBeVisible()
    expect(
      screen.getByTestId('update-row-local-claude-code'),
    ).toHaveTextContent('2.1.345 → 2.1.350')
    expect(
      screen.getByTestId('update-row-local-claude-code'),
    ).toHaveTextContent('2 live sessions')
    expect(screen.getByTestId('update-confirm-run')).toHaveTextContent(
      'Update 2 tools',
    )
    // In-place npm warning shown because Codex has 1 live session
    expect(screen.getByTestId('inplace-npm-warning')).toBeVisible()
    // Off host is calmly shown as Off (never Failed/Late)
    const offRow = screen.getByTestId('update-host-off-agent-work')
    expect(offRow).toHaveTextContent('Off')
    expect(offRow).not.toHaveTextContent(/failed|late/i)

    // Run update -> transitions to success, then clears after ~3000ms
    vi.useFakeTimers({ shouldAdvanceTime: true })
    await act(async () => {
      fireEvent.click(screen.getByTestId('update-confirm-run'))
    })
    await waitFor(() => {
      expect(screen.getByTestId('footer-updates')).toHaveAttribute(
        'data-update-state',
        'success',
      )
    })

    // The GET from when the sheet opened can arrive after the newer run has settled.
    await act(async () => {
      delayed(Response.json(makeSnapshot()))
    })
    // Close sheet and verify indicator auto-clears after 3s
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    await act(async () => {
      vi.advanceTimersByTime(UPDATE_SUCCESS_CLEAR_MS + 50)
    })
    expect(screen.queryByTestId('footer-updates')).toBeNull()
  })

  it('shows sticky ember ring on failure/unchanged with Retry and Dismiss actions', async () => {
    const failedRun: ProviderUpdateRun = {
      runId: 'run-fail',
      status: 'done',
      outcome: 'failed',
      completed: 1,
      total: 1,
      startedAt: 10,
      finishedAt: 20,
      targets: [
        {
          host: 'local',
          hostname: 'davion-sidarli',
          tool: 'codex',
          name: 'Codex',
          beforeVersion: '0.174.0',
          afterVersion: null,
          latestVersion: '0.175.0',
          outcome: 'failed',
          error: 'npm ERR! EACCES',
          startedAt: 10,
          finishedAt: 20,
        },
      ],
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url === '/api/auth/session') {
          return Response.json({ enabled: false, role: 'owner' })
        }
        if (url === '/api/provider-updates') {
          return Response.json(makeSnapshot({ lastRun: failedRun }))
        }
        return Response.json({}, { status: 404 })
      }),
    )

    render(<SidebarUpdateIndicator />)
    const btn = await screen.findByTestId('footer-updates')
    expect(btn).toHaveAttribute('data-update-state', 'attention')
    expect(screen.getByTestId('update-ember-ring')).toBeInTheDocument()

    fireEvent.click(btn)
    expect(await screen.findByTestId('update-retry')).toBeVisible()
    expect(screen.getByTestId('update-dismiss')).toBeVisible()

    // Dismissing clears the sticky ember state back to regular available state until versions change
    fireEvent.click(screen.getByTestId('update-dismiss'))
    expect(screen.getByTestId('footer-updates')).toHaveAttribute(
      'data-update-state',
      'available',
    )
    fireEvent.click(screen.getByTestId('footer-updates'))
    expect(await screen.findByTestId('update-confirm-run')).toBeVisible()
    expect(screen.queryByTestId('update-retry')).toBeNull()
  })

  it('surfaces Aico Ready to update, Fault, and Running states alongside CLI tools and stays hidden when Current or Pinned', async () => {
    const emptyCliSnap = makeSnapshot({
      behindCount: 0,
      hosts: [
        {
          ...makeSnapshot().hosts[0]!,
          tools: [],
        },
      ],
    })
    let releaseBody: Record<string, unknown> = {
      platform: 'linux-arm64',
      enabled: true,
      installKind: 'collab-guest',
      mode: 'manual',
      state: 'Ready to update',
      installed: '2-111122223333',
      installedCommit: '1111222233334444555566667777888899990000',
      installedSequence: 2,
      available: '3-abcd1234ef56',
      availableCommit: 'abcd1234ef567890abcd1234ef567890abcd1234',
      pinReason: null,
      pinnedVersion: null,
      canRollback: false,
      busySessions: 0,
      detail: 'Ready.',
      checkedAt: '2026-12-16T12:00:00Z',
      team: null,
      activeOp: null,
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url === '/api/auth/session')
          return Response.json({ enabled: false, role: 'owner' })
        if (url === '/api/provider-updates') return Response.json(emptyCliSnap)
        if (url === '/api/collab/release') return Response.json(releaseBody)
        return Response.json({}, { status: 404 })
      }),
    )

    const { unmount } = render(<SidebarUpdateIndicator />)
    const btn = await screen.findByTestId('footer-updates')
    expect(btn).toHaveAttribute('data-update-state', 'available')
    expect(btn).toHaveAttribute('aria-label', 'Aico update ready')
    expect(screen.getByTestId('update-available-dot')).toBeInTheDocument()
    unmount()

    // Fault shows ember attention ring
    resetAicoReleaseForTest()
    resetProviderUpdatesForTest()
    releaseBody = { ...releaseBody, state: 'Fault' }
    const faultView = render(<SidebarUpdateIndicator />)
    const faultBtn = await screen.findByTestId('footer-updates')
    expect(faultBtn).toHaveAttribute('data-update-state', 'attention')
    expect(screen.getByTestId('update-ember-ring')).toBeInTheDocument()
    faultView.unmount()

    // Running op shows progress ring
    resetAicoReleaseForTest()
    resetProviderUpdatesForTest()
    releaseBody = {
      ...releaseBody,
      state: 'Ready to update',
      activeOp: {
        id: 'op-1',
        action: 'update',
        startedAt: '2026-12-16T12:00:00Z',
        status: 'running',
      },
    }
    const runningView = render(<SidebarUpdateIndicator />)
    const runningBtn = await screen.findByTestId('footer-updates')
    expect(runningBtn).toHaveAttribute('data-update-state', 'running')
    expect(screen.getByTestId('update-progress-ring')).toBeInTheDocument()
    runningView.unmount()

    // Even without tool updates the guest owner can unpin or check for releases.
    resetAicoReleaseForTest()
    resetProviderUpdatesForTest()
    releaseBody = {
      ...releaseBody,
      mode: 'pinned',
      state: 'Pinned',
      activeOp: null,
    }
    render(<SidebarUpdateIndicator />)
    expect(
      await screen.findByRole('button', { name: 'Updates' }),
    ).toHaveAttribute('data-update-state', 'idle')
    expect(screen.queryByTestId('update-available-dot')).toBeNull()
  })
})
