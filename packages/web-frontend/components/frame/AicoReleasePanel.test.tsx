import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AicoReleaseStatus,
  LinkedPeersResponse,
} from '@/lib/api/aico-release'
import {
  ACTIVE_OP_POLL_MS,
  resetAicoReleaseForTest,
} from '@/lib/hooks/use-aico-release'
import { AicoReleasePanel } from './AicoReleasePanel'

function makeGuestRelease(
  overrides: Partial<AicoReleaseStatus> = {},
): AicoReleaseStatus {
  return {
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
    availableDigest: 'a'.repeat(64),
    queuedInstall: null,
    pinReason: null,
    pinnedVersion: null,
    canRollback: true,
    busySessions: 0,
    detail: 'Signed release #3 is ready.',
    checkedAt: '2026-12-16T12:00:00Z',
    team: {
      version: 2,
      latestVersion: 3,
      projects: ['seeyousunday'],
      preservedCount: 2,
      toolkitHash: 'fedcba9876543210fedcba9876543210',
    },
    activeOp: null,
    ...overrides,
  }
}

function makeLinkedPeers(): LinkedPeersResponse {
  return {
    local: {
      name: 'davion-sidarli',
      commit: 'abcd1234ef567890abcd1234ef567890abcd1234',
      sequence: 3,
      teamVersion: 3,
      mode: 'disabled',
    },
    peers: [
      {
        name: 'aico',
        hostname: 'aico',
        kind: 'standby',
        online: true,
        hostState: 'connected',
        managedByOwner: true,
        canRemoteUpdate: true,
        drift: 'behind',
        installedCommit: '1111222233334444555566667777888899990000',
        installedSequence: 2,
        teamVersion: 2,
        mode: 'auto',
        pinReason: null,
        available: '3-abcd1234ef56',
        observedAt: '2026-12-16T12:00:00Z',
        detail: '',
        activeOp: null,
      },
      {
        name: 'collab-kasadis-gem',
        hostname: 'collab-kasadis-gem.summitflow.dev',
        kind: 'hosted-guest',
        online: true,
        hostState: 'connected',
        managedByOwner: true,
        canRemoteUpdate: false,
        drift: 'pinned',
        installedCommit: '2222333344445555666677778888999900001111',
        installedSequence: 2,
        teamVersion: 2,
        mode: 'pinned',
        pinReason: 'Demo freeze',
        available: '3-abcd1234ef56',
        observedAt: '2026-12-16T12:00:00Z',
        detail: '',
        activeOp: null,
      },
      {
        name: 'collab-nate-mbp',
        hostname: 'collab-nate-mbp.summitflow.dev',
        kind: 'collaborator-vm',
        online: true,
        hostState: 'connected',
        managedByOwner: false,
        canRemoteUpdate: true, // Defense in depth: even if mis-set, !managedByOwner must never show Update!
        drift: 'behind',
        installedCommit: '3333444455556666777788889999000011112222',
        installedSequence: 1,
        teamVersion: 1,
        mode: 'manual',
        pinReason: null,
        available: '3-abcd1234ef56',
        observedAt: '2026-12-16T12:00:00Z',
        detail: '',
        activeOp: null,
      },
      {
        name: 'collab-legacy-mac',
        hostname: 'collab-legacy.summitflow.dev',
        kind: 'collaborator-vm',
        online: true,
        hostState: 'connected',
        managedByOwner: false,
        canRemoteUpdate: false,
        drift: 'unknown',
        installedCommit: null,
        installedSequence: null,
        teamVersion: null,
        mode: null,
        pinReason: null,
        available: null,
        observedAt: null,
        detail: '',
        activeOp: null,
      },
      {
        name: 'agent-work',
        hostname: 'agent-work',
        kind: 'worker',
        online: false,
        hostState: 'powered_off',
        managedByOwner: true,
        canRemoteUpdate: false,
        drift: 'offline',
        installedCommit: null,
        installedSequence: null,
        teamVersion: null,
        mode: null,
        pinReason: null,
        available: null,
        observedAt: null,
        detail: '',
        activeOp: null,
      },
    ],
  }
}

describe('AicoReleasePanel', () => {
  beforeEach(() => {
    resetAicoReleaseForTest()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    resetAicoReleaseForTest()
  })

  it('shows the managed build without a signed version or install action', async () => {
    const current = makeGuestRelease({
      managedByWorkstation: true,
      enabled: false,
      mode: 'disabled',
      state: 'Disabled',
      installed: null,
      installedSequence: null,
      installedCommit: 'b'.repeat(40),
      available: null,
      availableCommit: null,
      availableDigest: null,
      canRollback: false,
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) =>
        Response.json(String(input) === '/api/collab/release' ? current : {}),
      ),
    )
    render(<AicoReleasePanel open />)
    expect(await screen.findByTestId('aico-release-state')).toHaveTextContent(
      'Hosted',
    )
    expect(screen.getByTestId('aico-mode-badge')).toHaveTextContent(
      'Updated by the workstation',
    )
    fireEvent.click(screen.getByText('Version details'))
    expect(screen.getByText('Installed build bbbbbbbb')).toBeVisible()
    expect(screen.queryByTestId('aico-release-version')).toBeNull()
    expect(
      screen.queryByRole('button', { name: /Update now|Roll back|Check now/i }),
    ).toBeNull()
  })

  it('checks the actual signed source from Check now and identifies a local folder and rollback-only block', async () => {
    let checks = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === '/api/collab/release')
          return Response.json(
            makeGuestRelease(
              checks
                ? { source: 'directory', busySessions: 2 }
                : {
                    source: 'directory',
                    state: 'Current',
                    available: '2-111122223333',
                    availableDigest: null,
                    busySessions: 2,
                    detail: 'Matches the signed release.',
                  },
            ),
          )
        if (
          String(input) === '/api/collab/release/check' &&
          init?.method === 'POST'
        ) {
          checks++
          return Response.json({
            op: { id: 'check', action: 'check', status: 'done' },
          })
        }
        return Response.json({}, { status: 404 })
      }),
    )
    const { rerender } = render(<AicoReleasePanel open />)
    expect(await screen.findByText('Local release')).toBeVisible()
    expect(screen.getByTestId('aico-release-busy-note')).toHaveTextContent(
      'Roll back',
    )
    expect(screen.getByTestId('aico-release-busy-note')).not.toHaveTextContent(
      /updat/i,
    )
    expect(screen.queryByTestId('aico-release-update')).toBeNull()
    expect(checks).toBe(0)
    rerender(<AicoReleasePanel open refreshSignal={1} />)
    expect(
      await screen.findByRole('button', { name: 'Install when idle' }),
    ).toBeVisible()
    expect(checks).toBe(1)
  })

  it('schedules the verified release while busy and cancels the saved selection', async () => {
    const digest = 'b'.repeat(64)
    let status = makeGuestRelease({ availableDigest: digest, busySessions: 1 })
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === '/api/collab/release') return Response.json(status)
        const action = url.split('/').pop()
        if (action === 'install-when-idle' || action === 'cancel-install') {
          expect(JSON.parse(String(init?.body))).toEqual({ digest })
          status = makeGuestRelease({
            busySessions: 1,
            queuedInstall:
              action === 'install-when-idle'
                ? { id: '3-abcd1234ef56', digest }
                : null,
          })
          return Response.json({
            op: {
              id: action,
              action,
              status: 'done',
              startedAt: '2026-12-16T12:00:00Z',
            },
          })
        }
        return Response.json({}, { status: 404 })
      },
    )
    vi.stubGlobal('fetch', fetchMock)
    render(<AicoReleasePanel open />)
    fireEvent.click(
      await screen.findByRole('button', { name: 'Install when idle' }),
    )
    expect(await screen.findByText('Version 3 scheduled')).toBeVisible()
    fireEvent.click(
      screen.getByRole('button', { name: 'Cancel scheduled install' }),
    )
    expect(
      await screen.findByRole('button', { name: 'Install when idle' }),
    ).toBeVisible()
    expect(
      screen.queryByRole('button', { name: 'Cancel scheduled install' }),
    ).toBeNull()
  })

  it('renders source SHA, sequence, team rules, and handles Auto / Manual / Pin (+ reason) switching', async () => {
    const modePosts: Array<{ mode: string; reason?: string }> = []
    let current = makeGuestRelease()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === '/api/collab/release') return Response.json(current)
        if (url === '/api/collab/release/mode' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as {
            mode: 'auto' | 'manual' | 'pinned'
            reason?: string
          }
          modePosts.push(body)
          current = makeGuestRelease({
            mode: body.mode,
            state: body.mode === 'pinned' ? 'Pinned' : 'Ready to update',
            pinReason: body.mode === 'pinned' ? (body.reason ?? null) : null,
            pinnedVersion: body.mode === 'pinned' ? '2-111122223333' : null,
          })
          return Response.json(current)
        }
        return Response.json({}, { status: 404 })
      }),
    )

    const { container } = render(<AicoReleasePanel open />)

    expect(await screen.findByTestId('aico-release-panel')).toBeVisible()
    expect(screen.getByTestId('aico-release-version')).toHaveTextContent(
      'Version 2 installed Version 3 available',
    )
    expect(screen.getByTestId('aico-team-baseline')).toHaveTextContent(
      'Team rules v2 of v3 · 2 local edits kept · toolkit fedcba98',
    )
    expect(screen.getByTestId('aico-team-baseline')).toHaveTextContent(
      'Personal memories and local edits stay on this machine.',
    )

    // Manual is active by default
    expect(screen.getByTestId('aico-mode-manual')).toHaveAttribute(
      'aria-pressed',
      'true',
    )

    // Switch to Auto
    fireEvent.click(screen.getByTestId('aico-mode-auto'))
    await waitFor(() =>
      expect(screen.getByTestId('aico-mode-auto')).toHaveAttribute(
        'aria-pressed',
        'true',
      ),
    )
    expect(modePosts[0]).toEqual({ mode: 'auto' })

    // Switch to Pinned with optional reason
    fireEvent.click(screen.getByTestId('aico-mode-pinned'))
    const reasonInput = await screen.findByTestId('aico-pin-reason-input')
    fireEvent.change(reasonInput, {
      target: { value: 'Staying on v2 during client demo' },
    })
    fireEvent.click(screen.getByTestId('aico-pin-save'))

    await waitFor(() =>
      expect(screen.getByTestId('aico-pin-summary')).toHaveTextContent(
        'Staying on v2 during client demo',
      ),
    )
    expect(modePosts[1]).toEqual({
      mode: 'pinned',
      reason: 'Staying on v2 during client demo',
    })
    expect(screen.getByTestId('aico-release-update')).toBeDisabled()
    expect(screen.queryByTestId('aico-release-rollback')).toBeNull()

    // Unpin back to Manual
    fireEvent.click(screen.getByTestId('aico-mode-manual'))
    await waitFor(() =>
      expect(screen.getByTestId('aico-mode-manual')).toHaveAttribute(
        'aria-pressed',
        'true',
      ),
    )
    expect(modePosts[2]).toEqual({ mode: 'manual' })

    // ui-spec.json copy guard
    expect(container.textContent).not.toMatch(
      /\b(terminal|tmux|websockets?|panes?|A[- ]?Term)\b/i,
    )
  })

  it('allows pinning and unpinning on workstation/standby hosts without a signed channel', async () => {
    const modePosts: Array<{ mode: string; reason?: string }> = []
    let current = makeGuestRelease({
      installKind: 'workstation',
      toolsCommit: 'b'.repeat(40),
      syncCommit: 'c'.repeat(40),
      enabled: false,
      mode: 'disabled',
      state: 'Disabled',
      available: null,
      availableCommit: null,
      canRollback: false,
      team: null,
    })

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === '/api/collab/release') return Response.json(current)
        if (url === '/api/collab/release/mode' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as {
            mode: 'disabled' | 'pinned'
            reason?: string
          }
          modePosts.push(body)
          current = makeGuestRelease({
            ...current,
            mode: body.mode,
            state: body.mode === 'pinned' ? 'Pinned' : 'Disabled',
            pinReason: body.mode === 'pinned' ? (body.reason ?? null) : null,
          })
          return Response.json(current)
        }
        return Response.json({}, { status: 404 })
      }),
    )

    render(<AicoReleasePanel open />)
    expect(await screen.findByTestId('aico-mode-badge')).toHaveTextContent(
      'Primary workstation',
    )
    fireEvent.click(screen.getByText('Version details'))
    expect(screen.getByText('CLI tools · bbbbbbbb')).toBeVisible()
    expect(screen.getByText('Hub sync target · cccccccc')).toBeVisible()
    expect(screen.queryByTestId('aico-mode-selector')).toBeNull()

    fireEvent.click(screen.getByTestId('aico-pin-btn'))
    fireEvent.change(await screen.findByTestId('aico-pin-reason-input'), {
      target: { value: 'Hold workstation build' },
    })
    fireEvent.click(screen.getByTestId('aico-pin-save'))

    await waitFor(() =>
      expect(screen.getByTestId('aico-unpin-btn')).toBeVisible(),
    )
    expect(modePosts[0]).toEqual({
      mode: 'pinned',
      reason: 'Hold workstation build',
    })

    fireEvent.click(screen.getByTestId('aico-unpin-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('aico-pin-btn')).toBeVisible(),
    )
    expect(modePosts[1]).toEqual({ mode: 'disabled' })
  })

  it('blocks Update now while sessions are busy, runs Check and Rollback with confirmation, and polls Update across restart', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const opCalls: string[] = []
    let release = makeGuestRelease({ busySessions: 2, state: 'Deferred' })
    let pollAfterUpdate = 0

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === '/api/collab/release') {
          if (opCalls.includes('update')) {
            pollAfterUpdate += 1
            if (pollAfterUpdate === 1) {
              throw new TypeError('Failed to fetch')
            }
            return Response.json(
              makeGuestRelease({
                state: 'Current',
                installed: '3-abcd1234ef56',
                installedCommit: 'abcd1234ef567890abcd1234ef567890abcd1234',
                installedSequence: 3,
                available: null,
                availableCommit: null,
                busySessions: 0,
                activeOp: {
                  id: 'op-upd',
                  action: 'update',
                  startedAt: '2026-12-16T12:01:00Z',
                  finishedAt: '2026-12-16T12:01:10Z',
                  status: 'done',
                  detail: 'Updated to release #3.',
                },
              }),
            )
          }
          return Response.json(release)
        }
        if (url.startsWith('/api/collab/release/') && init?.method === 'POST') {
          const action = url.split('/').pop() as 'check' | 'update' | 'rollback'
          opCalls.push(action)
          return Response.json(
            {
              op: {
                id: `op-${action}`,
                action,
                startedAt: '2026-12-16T12:01:00Z',
                status: action === 'update' ? 'running' : 'done',
                detail:
                  action === 'check'
                    ? 'Checked channel.'
                    : action === 'rollback'
                      ? 'Rolled back.'
                      : undefined,
              },
            },
            { status: 202 },
          )
        }
        return Response.json({}, { status: 404 })
      }),
    )

    const { rerender } = render(<AicoReleasePanel open refreshSignal={0} />)
    expect(await screen.findByTestId('aico-release-state')).toHaveTextContent(
      'Deferred (busy)',
    )
    expect(screen.getByTestId('aico-release-update')).toBeDisabled()
    expect(screen.getByTestId('aico-release-busy-note')).toHaveTextContent(
      '2 open sessions including idle ones.',
    )

    // Check works even when sessions are active
    await act(async () => {
      fireEvent.click(screen.getByTestId('aico-release-check'))
    })
    expect(opCalls).toContain('check')

    // Clear busy sessions and refresh
    release = makeGuestRelease({ busySessions: 0, state: 'Ready to update' })
    rerender(<AicoReleasePanel open refreshSignal={1} />)
    await waitFor(() =>
      expect(screen.getByTestId('aico-release-update')).toBeEnabled(),
    )

    // Roll back asks for inline confirmation before posting
    fireEvent.click(screen.getByTestId('aico-release-rollback'))
    expect(screen.getByTestId('aico-release-rollback-confirm')).toBeVisible()
    expect(opCalls).not.toContain('rollback')
    await act(async () => {
      fireEvent.click(screen.getByTestId('aico-release-rollback-confirm-btn'))
    })
    expect(opCalls).toContain('rollback')

    // Update now shows reconnect banner across simulated restart, then settles
    await act(async () => {
      fireEvent.click(screen.getByTestId('aico-release-update'))
    })
    expect(screen.getByTestId('aico-release-op-banner')).toHaveTextContent(
      'Updating Aico… Aico will reconnect once restart finishes.',
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_OP_POLL_MS)
    })
    expect(screen.getByTestId('aico-release-op-banner')).toHaveTextContent(
      /Reconnecting to Aico/,
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_OP_POLL_MS)
    })
    expect(screen.getByTestId('aico-release-state')).toHaveTextContent(
      'Current',
    )
    expect(screen.getByTestId('aico-release-op-done')).toHaveTextContent(
      'Update complete',
    )
  })

  it('renders Linked installs with strict owner-only remote update gating, fa6413c5 Unknown peer, and calm off hosts', async () => {
    const remoteCalls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === '/api/collab/release') {
          return Response.json(
            makeGuestRelease({ state: 'Current', available: null }),
          )
        }
        if (url === '/api/collab/releases/peers') {
          return Response.json(makeLinkedPeers())
        }
        if (
          url.startsWith('/api/collab/releases/peers/') &&
          url.endsWith('/update') &&
          init?.method === 'POST'
        ) {
          remoteCalls.push(url)
          return Response.json(
            {
              id: 'rem-1',
              host: 'aico',
              status: 'running',
              detail: 'Updating',
            },
            { status: 202 },
          )
        }
        return Response.json({}, { status: 404 })
      }),
    )

    render(<AicoReleasePanel open />)
    const list = await screen.findByTestId('linked-installs')

    // Standby (owner-managed & canRemoteUpdate=true) gets one-click Update button
    const standbyRow = within(list).getByTestId('linked-peer-aico')
    expect(standbyRow).toHaveTextContent('Standby')
    expect(
      within(standbyRow).getByTestId('linked-peer-drift-aico'),
    ).toHaveTextContent('Update available')
    const updateStandby = within(standbyRow).getByTestId(
      'linked-peer-update-aico',
    )
    await act(async () => {
      fireEvent.click(updateStandby)
    })
    expect(remoteCalls).toEqual(['/api/collab/releases/peers/aico/update'])

    // Hosted guest pinned: shows owner pin reason and no Update button
    const hostedRow = within(list).getByTestId('linked-peer-collab-kasadis-gem')
    expect(hostedRow).toHaveTextContent('Pinned')
    expect(hostedRow).toHaveTextContent('Demo freeze')
    expect(
      within(hostedRow).queryByTestId('linked-peer-update-collab-kasadis-gem'),
    ).toBeNull()

    // Collaborator VM: strictly zero remote Update button even when behind
    const nateRow = within(list).getByTestId('linked-peer-collab-nate-mbp')
    expect(nateRow).toHaveTextContent('Collaborator VM')
    expect(nateRow).toHaveTextContent('Manual updates')
    expect(
      within(nateRow).queryByTestId('linked-peer-update-collab-nate-mbp'),
    ).toBeNull()
    expect(
      within(nateRow).getByTestId('linked-peer-note-collab-nate-mbp'),
    ).toHaveTextContent('Update from this machine’s own Aico.')

    // Legacy fa6413c5 peer without release metadata -> Version unknown + Unknown chip
    const legacyRow = within(list).getByTestId('linked-peer-collab-legacy-mac')
    expect(legacyRow).toHaveTextContent('Version unknown')
    expect(
      within(legacyRow).getByTestId('linked-peer-drift-collab-legacy-mac'),
    ).toHaveTextContent('No version report')

    // Powered-off worker stays calm (Off, never Failed/Late)
    const offRow = within(list).getByTestId('linked-peer-agent-work')
    expect(offRow).toHaveTextContent('Off')
    expect(offRow).not.toHaveTextContent(/failed|late/i)
  })

  it('shows peer update progress, completion detail, disabled states, and errors visibly', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let resolveUpdate!: (res: Response) => void
    const pendingUpdate = new Promise<Response>((resolve) => {
      resolveUpdate = resolve
    })
    let pollStep = 0
    let failPeers = false
    const base = makeLinkedPeers()
    base.peers = [
      {
        ...base.peers[0]!,
        name: 'collab-kasadis-gem',
        hostname: 'collab-kasadis-gem.summitflow.dev',
        kind: 'hosted-guest',
        mode: 'disabled',
        managedByOwner: true,
        canRemoteUpdate: true,
        drift: 'behind',
      },
      {
        ...base.peers[0]!,
        name: 'standby-busy',
        hostname: 'standby-busy',
        kind: 'standby',
        managedByOwner: true,
        canRemoteUpdate: true,
        drift: 'deferred',
        detail: 'Waiting for active sessions.',
      },
    ]

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === '/api/collab/release') {
          return Response.json(
            makeGuestRelease({ state: 'Current', available: null }),
          )
        }
        if (url === '/api/collab/releases/peers') {
          if (failPeers) {
            return Response.json(
              { detail: 'Linked status unavailable.' },
              { status: 503 },
            )
          }
          pollStep += 1
          if (pollStep === 1) return Response.json(base)
          if (pollStep === 2) {
            return Response.json({
              ...base,
              peers: [
                {
                  ...base.peers[0]!,
                  canRemoteUpdate: false,
                  activeOp: {
                    id: 'rem-gem',
                    startedAt: '2026-12-18T12:00:00Z',
                    status: 'running',
                    detail: 'Updating collab-kasadis-gem…',
                  },
                },
                base.peers[1]!,
              ],
            })
          }
          return Response.json({
            ...base,
            peers: [
              {
                ...base.peers[0]!,
                drift: 'current',
                installedCommit: 'abcd1234ef567890abcd1234ef567890abcd1234',
                canRemoteUpdate: true,
                activeOp: {
                  id: 'rem-gem',
                  startedAt: '2026-12-18T12:00:00Z',
                  finishedAt: '2026-12-18T12:00:10Z',
                  status: 'done',
                  detail: 'collab-kasadis-gem now runs abcd1234.',
                },
              },
              base.peers[1]!,
            ],
          })
        }
        if (
          url === '/api/collab/releases/peers/collab-kasadis-gem/update' &&
          init?.method === 'POST'
        ) {
          return pendingUpdate
        }
        return Response.json({}, { status: 404 })
      }),
    )

    const { rerender } = render(<AicoReleasePanel open refreshSignal={0} />)
    const gemRow = await screen.findByTestId('linked-peer-collab-kasadis-gem')
    expect(gemRow).not.toHaveTextContent('Updates disabled')
    expect(gemRow).not.toHaveTextContent('No project backup or sync report yet')

    // Deferred peer keeps Update disabled with visible reason
    const deferredRow = screen.getByTestId('linked-peer-standby-busy')
    expect(
      within(deferredRow).getByTestId('linked-peer-update-standby-busy'),
    ).toBeDisabled()
    expect(deferredRow).toHaveTextContent('Waiting for active sessions.')

    // Starting update shows immediate busy feedback before POST settles
    const updateBtn = within(gemRow).getByTestId(
      'linked-peer-update-collab-kasadis-gem',
    )
    fireEvent.click(updateBtn)
    expect(updateBtn).toBeDisabled()
    expect(updateBtn).toHaveAttribute('aria-busy', 'true')
    expect(updateBtn).toHaveTextContent('Updating…')
    expect(
      within(gemRow).getByTestId('linked-peer-op-collab-kasadis-gem'),
    ).toHaveTextContent('Starting update…')

    await act(async () => {
      resolveUpdate(
        Response.json(
          {
            id: 'rem-gem',
            host: 'collab-kasadis-gem',
            status: 'running',
            detail: 'Updating collab-kasadis-gem…',
          },
          { status: 202 },
        ),
      )
      await Promise.resolve()
    })

    // Running poll with canRemoteUpdate: false keeps Updating… button and status visible
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_OP_POLL_MS)
    })
    expect(
      within(gemRow).getByTestId('linked-peer-update-collab-kasadis-gem'),
    ).toBeDisabled()
    expect(
      within(gemRow).getByTestId('linked-peer-op-collab-kasadis-gem'),
    ).toHaveTextContent('Installing update…')

    // A current build can still receive Team settings and Tether updates
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_OP_POLL_MS)
    })
    expect(
      within(gemRow).getByTestId('linked-peer-op-done-collab-kasadis-gem'),
    ).toHaveTextContent('collab-kasadis-gem now runs abcd1234.')
    expect(
      within(gemRow).getByTestId('linked-peer-op-done-collab-kasadis-gem'),
    ).not.toBeVisible()
    fireEvent.click(within(gemRow).getByText('Details'))
    expect(
      within(gemRow).getByRole('button', { name: 'Sync with hub' }),
    ).toBeEnabled()

    // Peer refresh error renders visibly with Try again
    failPeers = true
    rerender(<AicoReleasePanel open refreshSignal={1} />)
    const listErr = await screen.findByTestId('linked-installs-error')
    expect(listErr).toHaveTextContent('Linked status unavailable.')
    expect(
      within(listErr).getByRole('button', { name: 'Try again' }),
    ).toBeVisible()
  })

  it('surfaces remote peer update failure with Retry recovery', async () => {
    const base = makeLinkedPeers()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === '/api/collab/release') {
          return Response.json(
            makeGuestRelease({ state: 'Current', available: null }),
          )
        }
        if (url === '/api/collab/releases/peers') return Response.json(base)
        if (
          url === '/api/collab/releases/peers/aico/update' &&
          init?.method === 'POST'
        ) {
          return Response.json(
            { detail: 'Detached systemd user manager is unavailable' },
            { status: 503 },
          )
        }
        return Response.json({}, { status: 404 })
      }),
    )

    render(<AicoReleasePanel open />)
    const row = await screen.findByTestId('linked-peer-aico')
    const btn = within(row).getByTestId('linked-peer-update-aico')
    fireEvent.click(btn)

    const err = await within(row).findByTestId('linked-peer-error-aico')
    expect(err).toHaveAttribute('role', 'alert')
    expect(err).toHaveTextContent(
      'Detached systemd user manager is unavailable',
    )
    expect(btn).toBeEnabled()
    expect(btn).toHaveTextContent('Retry')
  })

  it('labels a linked guest using a local folder without suggesting a newer release is known', async () => {
    const linked = makeLinkedPeers()
    const guest = linked.peers.find((p) => p.name === 'collab-nate-mbp')!
    guest.localChannel = true
    guest.drift = 'current'
    guest.checkedAt = '2026-12-16T10:00:00Z'
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) =>
        Response.json(
          String(input) === '/api/collab/releases/peers'
            ? linked
            : makeGuestRelease(),
        ),
      ),
    )
    render(<AicoReleasePanel open />)
    const row = await screen.findByTestId('linked-peer-collab-nate-mbp')
    expect(within(row).getByText('Local release')).toBeVisible()
    fireEvent.click(within(row).getByText('Details'))
    expect(within(row).getByText(/Last release check/)).toBeVisible()
    expect(row).not.toHaveTextContent('Current')
  })

  it('labels different builds without implying a newer version, and never offers hub sync to a worker', async () => {
    const linked = makeLinkedPeers()
    Object.assign(linked.peers[0]!, {
      installedSequence: null,
      drift: 'different',
      activeOp: {
        id: 'p1',
        startedAt: '2026-12-16T12:00:00Z',
        status: 'skipped',
        detail: 'A deploy is running.',
      },
    })
    Object.assign(linked.peers.find((p) => p.kind === 'worker')!, {
      online: true,
      hostState: 'connected',
      managedByOwner: true,
      canRemoteUpdate: true,
      drift: 'unknown',
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) =>
        Response.json(
          String(input) === '/api/collab/releases/peers'
            ? linked
            : makeGuestRelease(),
        ),
      ),
    )
    render(<AicoReleasePanel open />)
    const row = within(await screen.findByTestId('linked-peer-aico'))
    expect(row.getByText('Out of sync')).toBeVisible()
    fireEvent.click(row.getByText('Details'))
    expect(row.getByText(/Update skipped/)).toBeVisible()
    expect(row.queryByText(/Update complete/)).toBeNull()
    expect(row.getByText(/Build 11112222/)).toBeVisible()
    expect(row.getByText(/Installs hub build abcd1234/)).toBeVisible()
    expect(row.getByRole('button', { name: 'Sync with hub' })).toBeEnabled()
    expect(screen.queryByTestId('linked-peer-update-agent-work')).toBeNull()
  })

  it('uses a signed last confirmation when the live version is absent, never the offer', async () => {
    const linked = makeLinkedPeers()
    const worker = linked.peers.find((p) => p.name === 'agent-work')!
    worker.health = {
      observedAt: 1731234567000,
      platform: 'linux',
      toolkit: false,
      agents: [],
      skills: {},
      projects: [],
      release: {
        commit: null,
        sequence: 9,
        available: '11-aaaaaaaaaaaa',
        mode: 'manual',
        teamVersion: 3,
        state: 'Deferred',
      },
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) =>
        Response.json(
          String(input) === '/api/collab/releases/peers'
            ? linked
            : makeGuestRelease(),
        ),
      ),
    )
    render(<AicoReleasePanel open />)
    const row = await screen.findByTestId('linked-peer-agent-work')
    expect(within(row).getByText('Last confirmed · Aico 9')).toBeVisible()
    fireEvent.click(within(row).getByText('Details'))
    expect(
      within(row).getByText(/Last reported mode · Manual updates/),
    ).toBeVisible()
    expect(row).not.toHaveTextContent('Last confirmed · Aico 11')
    expect(within(row).queryByRole('button', { name: 'Update' })).toBeNull()
  })

  it('does not show the pre-update version or offer a second update while awaiting a fresh report', async () => {
    const linked = makeLinkedPeers()
    const standby = linked.peers[0]!
    standby.drift = 'checking'
    standby.canRemoteUpdate = false
    standby.detail = 'Waiting for the next version report.'
    standby.activeOp = {
      id: 'rem-1',
      startedAt: '2026-12-16T12:01:00Z',
      status: 'done',
      finishedAt: '2026-12-16T12:01:17Z',
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) =>
        Response.json(
          String(input) === '/api/collab/releases/peers'
            ? linked
            : makeGuestRelease(),
        ),
      ),
    )
    render(<AicoReleasePanel open />)
    const row = await screen.findByTestId('linked-peer-aico')
    expect(row).toHaveTextContent('Checking version')
    expect(row).not.toHaveTextContent(/Behind|11112222/)
    expect(within(row).queryByRole('button', { name: 'Update' })).toBeNull()
  })

  it('hides Available and Update now when state is Current or Pinned and available equals installed', async () => {
    const sha = 'abcd1234ef567890abcd1234ef567890abcd1234'
    let release = makeGuestRelease({
      state: 'Current',
      mode: 'manual',
      installed: '3-abcd1234ef56',
      installedCommit: sha,
      installedSequence: 3,
      available: '3-abcd1234ef56',
      availableCommit: sha,
    })

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === '/api/collab/release') {
          return Response.json(release)
        }
        return Response.json({}, { status: 404 })
      }),
    )

    const { rerender } = render(<AicoReleasePanel open refreshSignal={0} />)
    expect(await screen.findByTestId('aico-release-state')).toHaveTextContent(
      'Current',
    )
    expect(screen.getByTestId('aico-release-version')).toHaveTextContent(
      'Version 3 installed',
    )
    expect(screen.getByTestId('aico-release-version')).not.toHaveTextContent(
      /Available/,
    )
    expect(screen.queryByTestId('aico-release-update')).toBeNull()

    // Also omit "→ Available" and Update now when pinned on the already-current release.
    release = makeGuestRelease({
      state: 'Pinned',
      mode: 'pinned',
      installed: '3-abcd1234ef56',
      installedCommit: sha,
      installedSequence: 3,
      available: '3-abcd1234ef56',
      availableCommit: sha,
      pinnedVersion: '3-abcd1234ef56',
      pinReason: 'Demo freeze',
    })
    rerender(<AicoReleasePanel open refreshSignal={1} />)
    await waitFor(() =>
      expect(screen.getByTestId('aico-release-state')).toHaveTextContent(
        'Pinned',
      ),
    )
    expect(screen.getByTestId('aico-release-version')).not.toHaveTextContent(
      /Available/,
    )
    expect(screen.queryByTestId('aico-release-update')).toBeNull()
  })
})
