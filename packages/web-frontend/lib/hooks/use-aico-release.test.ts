import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AicoReleaseStatus,
  LinkedPeersResponse,
} from '@/lib/api/aico-release'
import {
  ACTIVE_OP_POLL_MS,
  resetAicoReleaseForTest,
  useAicoRelease,
  useLinkedReleases,
} from './use-aico-release'

function makeStatus(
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
    available: '3-aaaaaabbbbbb',
    availableCommit: 'aaaaaabbbbbbccccccddddddeeeeeeffffff0000',
    availableDigest: null,
    queuedInstall: null,
    pinReason: null,
    pinnedVersion: null,
    canRollback: true,
    busySessions: 0,
    detail: 'Update available.',
    checkedAt: '2026-12-16T12:00:00Z',
    team: null,
    activeOp: null,
    ...overrides,
  }
}

describe('useAicoRelease and useLinkedReleases', () => {
  beforeEach(() => {
    resetAicoReleaseForTest()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    resetAicoReleaseForTest()
  })

  it('loads cached release once without polling when idle, and degrades cleanly on 403/404', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let calls = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === '/api/collab/release') {
          calls += 1
          return Response.json(
            makeStatus({ state: 'Current', available: null }),
          )
        }
        return Response.json({}, { status: 404 })
      }),
    )

    const { result, unmount } = renderHook(() => useAicoRelease(true))
    await waitFor(() => expect(result.current.status?.state).toBe('Current'))
    expect(calls).toBe(1)

    await act(async () => {
      vi.advanceTimersByTime(ACTIVE_OP_POLL_MS * 4)
    })
    expect(calls).toBe(1)
    unmount()

    resetAicoReleaseForTest()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({ detail: 'owner only' }, { status: 403 }),
      ),
    )
    const { result: forbidden } = renderHook(() => useAicoRelease(true))
    await waitFor(() => expect(forbidden.current.unavailable).toBe(true))
    expect(forbidden.current.status).toBeNull()
    expect(forbidden.current.loadError).toBeNull()
  })

  it('accepts a slow local update result across multiple poll ticks and refreshes on reopen', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const op = {
      id: 'local',
      action: 'update' as const,
      status: 'running' as const,
      startedAt: new Date().toISOString(),
    }
    let finish!: (res: Response) => void
    const pending = new Promise<Response>((resolve) => {
      finish = resolve
    })
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(makeStatus({ activeOp: op })))
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce(Response.json(makeStatus({ state: 'Current' })))
    vi.stubGlobal('fetch', fetch)
    const { result, rerender } = renderHook((open) => useAicoRelease(open), {
      initialProps: true,
    })
    await waitFor(() =>
      expect(result.current.status?.activeOp?.status).toBe('running'),
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_OP_POLL_MS * 3)
    })
    expect(fetch).toHaveBeenCalledTimes(2)
    await act(async () => {
      finish(Response.json(makeStatus({ activeOp: { ...op, status: 'done' } })))
    })
    expect(result.current.status?.activeOp?.status).toBe('done')
    rerender(false)
    rerender(true)
    await waitFor(() => expect(result.current.status?.state).toBe('Current'))
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('polls every 2.5s while activeOp is running, survives a web restart outage, and stops when settled', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let pollStep = 0
    let getCalls = 0
    const runningOp = {
      id: 'op-upd-1',
      action: 'update' as const,
      startedAt: '2026-12-16T12:01:00Z',
      status: 'running' as const,
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === '/api/collab/release/update' && init?.method === 'POST') {
          return Response.json({ op: runningOp }, { status: 202 })
        }
        if (url === '/api/collab/release') {
          getCalls += 1
          if (getCalls === 1) return Response.json(makeStatus())
          pollStep += 1
          if (pollStep === 1) {
            return Response.json(makeStatus({ activeOp: runningOp }))
          }
          if (pollStep === 2) {
            // Simulated aico-web.service restart connection drop.
            throw new TypeError('Failed to fetch')
          }
          return Response.json(
            makeStatus({
              state: 'Current',
              installed: '3-aaaaaabbbbbb',
              installedCommit: 'aaaaaabbbbbbccccccddddddeeeeeeffffff0000',
              installedSequence: 3,
              available: null,
              availableCommit: null,
              activeOp: {
                ...runningOp,
                status: 'done',
                finishedAt: '2026-12-16T12:01:12Z',
                detail: 'Updated to release #3.',
              },
            }),
          )
        }
        return Response.json({}, { status: 404 })
      }),
    )

    const { result } = renderHook(() => useAicoRelease(true))
    await waitFor(() =>
      expect(result.current.status?.state).toBe('Ready to update'),
    )

    await act(async () => {
      await result.current.triggerOp('update')
    })
    expect(result.current.status?.activeOp?.status).toBe('running')

    // Tick 1: still running
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_OP_POLL_MS)
    })
    expect(result.current.status?.activeOp?.status).toBe('running')
    expect(result.current.reconnecting).toBe(false)

    // Tick 2: server restarting -> calm reconnecting state, keeps previous status
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_OP_POLL_MS)
    })
    expect(result.current.reconnecting).toBe(true)
    expect(result.current.loadError).toBeNull()
    expect(result.current.status?.activeOp?.status).toBe('running')

    // Tick 3: server back -> settled, reconnecting cleared, polling stops
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_OP_POLL_MS)
    })
    expect(result.current.reconnecting).toBe(false)
    expect(result.current.status?.state).toBe('Current')
    expect(result.current.status?.installedSequence).toBe(3)
    expect(result.current.status?.activeOp?.status).toBe('done')

    const callsAtSettle = getCalls
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_OP_POLL_MS * 3)
    })
    expect(getCalls).toBe(callsAtSettle)
  })

  it('tracks linked peers, triggers owner peer updates with 2.5s polling, and surfaces 403/409 per-peer errors', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let peerPolls = 0
    const initial: LinkedPeersResponse = {
      local: {
        name: 'davion-sidarli',
        commit: 'aaaaaabbbbbbccccccddddddeeeeeeffffff0000',
        sequence: 3,
        teamVersion: 2,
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
          teamVersion: 1,
          mode: 'auto',
          pinReason: null,
          available: '3-aaaaaabbbbbb',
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
      ],
    }

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === '/api/collab/releases/peers') {
          peerPolls += 1
          if (peerPolls === 2) {
            return Response.json({
              ...initial,
              peers: [
                {
                  ...initial.peers[0]!,
                  drift: 'checking',
                  canRemoteUpdate: false,
                  activeOp: {
                    id: 'rem-1',
                    startedAt: '2026-12-16T12:05:00Z',
                    status: 'done',
                    finishedAt: '2026-12-16T12:05:17Z',
                  },
                },
                initial.peers[1]!,
              ],
            })
          }
          if (peerPolls >= 3) {
            return Response.json({
              ...initial,
              peers: [
                {
                  ...initial.peers[0]!,
                  drift: 'current',
                  installedCommit: 'aaaaaabbbbbbccccccddddddeeeeeeffffff0000',
                  installedSequence: 3,
                  activeOp: {
                    id: 'rem-1',
                    startedAt: '2026-12-16T12:05:00Z',
                    status: 'done',
                    detail: 'Updated.',
                  },
                },
                initial.peers[1]!,
              ],
            })
          }
          return Response.json(initial)
        }
        if (
          url === '/api/collab/releases/peers/aico/update' &&
          init?.method === 'POST'
        ) {
          return Response.json(
            {
              id: 'rem-1',
              host: 'aico',
              status: 'running',
              detail: 'Updating standby…',
            },
            { status: 202 },
          )
        }
        if (
          url === '/api/collab/releases/peers/collab-nate-mbp/update' &&
          init?.method === 'POST'
        ) {
          return Response.json(
            { detail: 'Independent collaborator installs update locally.' },
            { status: 403 },
          )
        }
        return Response.json({}, { status: 404 })
      }),
    )

    const { result } = renderHook(() => useLinkedReleases(true))
    await waitFor(() => expect(result.current.peers).toHaveLength(2))

    await act(async () => {
      const first = result.current.triggerPeerUpdate('aico')
      expect(await result.current.triggerPeerUpdate('aico')).toBe(false)
      expect(await first).toBe(true)
      expect(await result.current.triggerPeerUpdate('aico')).toBe(false)
    })
    expect(result.current.peers[0]?.activeOp?.status).toBe('running')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_OP_POLL_MS)
    })
    expect(result.current.peers[0]?.activeOp?.status).toBe('done')
    expect(result.current.peers[0]?.drift).toBe('checking')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_OP_POLL_MS)
    })
    expect(result.current.peers[0]?.drift).toBe('current')
    expect(result.current.peers[0]?.activeOp?.status).toBe('done')

    const settledPolls = peerPolls
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_OP_POLL_MS * 2)
    })
    expect(peerPolls).toBe(settledPolls)

    await act(async () => {
      const ok = await result.current.triggerPeerUpdate('collab-nate-mbp')
      expect(ok).toBe(false)
    })
    expect(result.current.peerErrors['collab-nate-mbp']).toMatch(
      /Independent collaborator/,
    )
  })

  it('ignores a stale in-flight peer refresh resolving after triggerPeerUpdate starts an op', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let peerGets = 0
    let resolveStaleGet!: (res: Response) => void
    const staleGetPromise = new Promise<Response>((resolve) => {
      resolveStaleGet = resolve
    })
    const initial: LinkedPeersResponse = {
      local: {
        name: 'davion-sidarli',
        commit: 'aaaaaabbbbbbccccccddddddeeeeeeffffff0000',
        sequence: 3,
        teamVersion: 2,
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
          teamVersion: 1,
          mode: 'auto',
          pinReason: null,
          available: '3-aaaaaabbbbbb',
          observedAt: '2026-12-16T12:00:00Z',
          detail: '',
          activeOp: null,
        },
      ],
    }

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === '/api/collab/releases/peers') {
          peerGets += 1
          if (peerGets === 1) return Response.json(initial)
          if (peerGets === 2) return staleGetPromise
          return Response.json({
            ...initial,
            peers: [
              {
                ...initial.peers[0]!,
                drift: 'current',
                installedCommit: 'aaaaaabbbbbbccccccddddddeeeeeeffffff0000',
                installedSequence: 3,
                activeOp: {
                  id: 'rem-race',
                  startedAt: '2026-12-16T12:05:00Z',
                  status: 'done',
                  detail: 'Updated.',
                },
              },
            ],
          })
        }
        if (
          url === '/api/collab/releases/peers/aico/update' &&
          init?.method === 'POST'
        ) {
          return Response.json(
            {
              id: 'rem-race',
              host: 'aico',
              status: 'running',
              detail: 'Updating standby…',
            },
            { status: 202 },
          )
        }
        return Response.json({}, { status: 404 })
      }),
    )

    const { result } = renderHook(() => useLinkedReleases(true))
    await waitFor(() => expect(result.current.peers).toHaveLength(1))

    // Start an in-flight GET refresh, then trigger a remote update before it resolves.
    const inFlightRefresh = result.current.refresh()
    const sameRefresh = result.current.refresh()
    expect(peerGets).toBe(2)
    await act(async () => {
      const ok = await result.current.triggerPeerUpdate('aico')
      expect(ok).toBe(true)
    })
    expect(result.current.peers[0]?.activeOp?.status).toBe('running')

    // Now the stale earlier GET (with activeOp: null) arrives — it must be ignored!
    await act(async () => {
      resolveStaleGet(Response.json(initial))
      await Promise.all([inFlightRefresh, sameRefresh])
    })
    expect(result.current.peers[0]?.activeOp?.status).toBe('running')

    // Polling continues and picks up the finished update on the next tick.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_OP_POLL_MS)
    })
    expect(result.current.peers[0]?.drift).toBe('current')
    expect(result.current.peers[0]?.activeOp?.status).toBe('done')
  })
})
