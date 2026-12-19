import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import {
  resetProviderUpdatesForTest,
  useProviderUpdates,
} from './use-provider-updates'

const run = { runId: 'r1', status: 'running', outcome: 'running', targets: [] }
const snapshot = { hosts: [], checking: false, activeRun: null, lastRun: null }

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  resetProviderUpdatesForTest()
})

it('keeps the explicit check when another view refreshes during it', async () => {
  let finish!: (response: Response) => void
  const checking = new Promise<Response>((resolve) => {
    finish = resolve
  })
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json(snapshot))
    .mockReturnValueOnce(checking)
    .mockRejectedValueOnce(new Error('refresh failed'))
  vi.stubGlobal('fetch', fetch)
  const { result } = renderHook(() => useProviderUpdates())
  await waitFor(() => expect(result.current.status).toBeTruthy())
  await act(async () => {
    const check = result.current.checkNow()
    const refresh = result.current.refresh()
    finish(Response.json({ ...snapshot, checkedAt: 42 }))
    await Promise.all([check, refresh])
  })
  expect(result.current.isChecking).toBe(false)
  expect(result.current.status?.checkedAt).toBe(42)
  expect(fetch).toHaveBeenCalledTimes(2)
})

it.each([false, true])(
  'replays logs once after a disconnect (status read also fails: %s)',
  async (fail) => {
    const sources: Source[] = []
    class Source extends EventTarget {
      constructor() {
        super()
        sources.push(this)
      }
      close = vi.fn()
      onerror?: () => void
      line(line: string) {
        this.dispatchEvent(
          new MessageEvent('log', { data: JSON.stringify({ line }) }),
        )
      }
    }
    vi.stubGlobal('EventSource', Source)
    const fetch = vi.fn(async () =>
      Response.json({ ...snapshot, activeRun: run }),
    )
    vi.stubGlobal('fetch', fetch)
    const { result } = renderHook(() => useProviderUpdates())
    await waitFor(() => expect(sources).toHaveLength(1))
    vi.useFakeTimers()
    if (fail) fetch.mockRejectedValueOnce(new Error('connection lost'))
    await act(async () => {
      sources[0]!.line('first')
      sources[0]!.onerror?.()
      await vi.advanceTimersByTimeAsync(30_000)
    })
    expect(sources).toHaveLength(2)
    const done = { ...run, status: 'done', outcome: 'updated' }
    fetch.mockResolvedValueOnce(Response.json({ ...snapshot, lastRun: done }))
    await act(async () => {
      sources[1]!.line('first')
      sources[1]!.line('again')
      sources[1]!.line('again')
      sources[1]!.dispatchEvent(
        new MessageEvent('done', { data: JSON.stringify({ run: done }) }),
      )
    })
    expect(result.current.logLines).toEqual(['first', 'again', 'again'])
    expect(result.current.activeRun).toBeNull()
    expect(result.current.lastRun?.outcome).toBe('updated')
  },
)
