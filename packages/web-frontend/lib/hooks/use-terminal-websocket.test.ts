import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CONNECTION_TIMEOUT } from '../constants/terminal'
import {
  markAnswered,
  markFailed,
  resetServerReachForTest,
} from '../frame/server-reach'
import { useTerminalWebSocket } from './use-terminal-websocket'

const sockets: MockWebSocket[] = []

class MockWebSocket extends EventTarget {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3

  binaryType: BinaryType = 'blob'
  onclose: ((event: CloseEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onopen: ((event: Event) => void) | null = null
  readyState = MockWebSocket.CONNECTING

  constructor(readonly url: string) {
    super()
    sockets.push(this)
  }

  close() {
    this.readyState = MockWebSocket.CLOSED
  }

  emitOpen() {
    this.readyState = MockWebSocket.OPEN
    this.onopen?.(new Event('open'))
  }

  send() {}
}

beforeEach(() => {
  sockets.length = 0
  vi.stubGlobal('WebSocket', MockWebSocket)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  resetServerReachForTest()
})

describe('useTerminalWebSocket network changes', () => {
  it.each([true, false])(
    'checks an open socket once when Aico answers again (responsive: %s)',
    (responsive) => {
      vi.useFakeTimers()
      const { result } = renderHook(() =>
        useTerminalWebSocket({ sessionId: 's1' }),
      )
      act(() => result.current.connect())
      const ws = sockets[0]
      act(() => ws.emitOpen())
      const send = vi.spyOn(ws, 'send')
      act(() => {
        markAnswered()
        markFailed()
        markAnswered()
        markAnswered()
        if (responsive) ws.dispatchEvent(new MessageEvent('message'))
        vi.advanceTimersByTime(3000)
      })
      expect(send).toHaveBeenCalledExactlyOnceWith(
        JSON.stringify({ __ctrl: true, ping: true, probe: true }),
      )
      expect(sockets).toHaveLength(responsive ? 1 : 2)
      expect(result.current.status).toBe(
        responsive ? 'connected' : 'connecting',
      )
    },
  )

  it('resumes a lost terminal immediately after the server answers, leaving hidden terminals alone', () => {
    vi.useFakeTimers()
    const { result } = renderHook(() =>
      useTerminalWebSocket({ sessionId: 's1' }),
    )
    act(() => result.current.connect())
    act(() => sockets[0].emitOpen())
    act(() => {
      markFailed()
      sockets[0].onerror?.(new Event('error'))
      markAnswered()
    })
    expect(sockets).toHaveLength(2)
    act(() => {
      sockets[1].emitOpen()
      result.current.disconnect()
      markFailed()
      markAnswered()
      vi.advanceTimersByTime(3000)
    })
    expect(sockets).toHaveLength(2)
  })

  it('releases the connecting flag after a stalled handshake so the next socket opens', () => {
    vi.useFakeTimers()
    const { result } = renderHook(() =>
      useTerminalWebSocket({ sessionId: 's1' }),
    )
    act(() => result.current.connect())
    act(() => vi.advanceTimersByTime(CONNECTION_TIMEOUT + 250))
    expect(sockets[0]?.readyState).toBe(MockWebSocket.CLOSED)
    expect(sockets).toHaveLength(2)
    act(() => sockets[1]?.emitOpen())
    expect(result.current.status).toBe('connected')
  })

  it('refreshes the viewer and reconnects when the owner edits permissions', async () => {
    vi.useFakeTimers()
    const refresh = vi
      .fn()
      .mockResolvedValue(Response.json({ enabled: true, role: 'collaborator' }))
    vi.stubGlobal('fetch', refresh)
    const { result } = renderHook(() =>
      useTerminalWebSocket({ sessionId: 's1' }),
    )
    act(() => result.current.connect())
    act(() => sockets[0]?.emitOpen())
    await act(async () => {
      sockets[0]?.onclose?.(
        new CloseEvent('close', {
          code: 4003,
          reason: JSON.stringify({ error: 'permissions_changed' }),
        }),
      )
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(refresh).toHaveBeenCalledWith('/api/auth/session', {
      credentials: 'include',
    })
    expect(sockets).toHaveLength(2)
  })

  it('rechecks denied access only on manual reconnect, even after phone resume', () => {
    vi.useFakeTimers()
    const { result } = renderHook(() =>
      useTerminalWebSocket({ sessionId: 's1' }),
    )
    act(() => result.current.connect())
    act(() => sockets[0]?.emitOpen())
    act(() => {
      sockets[0]?.onclose?.(new CloseEvent('close', { code: 4003 }))
      window.dispatchEvent(new Event('offline'))
    })
    expect(result.current.status).toBe('access_denied')
    act(() => {
      markFailed()
      markAnswered()
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(new Event('online'))
      vi.advanceTimersByTime(60_000)
    })
    expect(sockets).toHaveLength(1)
    act(() => result.current.reconnect())
    expect(sockets).toHaveLength(2)
    act(() => sockets[1]?.emitOpen())
    expect(result.current.status).toBe('connected')
  })

  it('keeps a local handshake and terminal input intact across internet loss and recovery', () => {
    vi.stubGlobal('location', new URL('http://127.0.0.1:3002'))
    const { result } = renderHook(() =>
      useTerminalWebSocket({ sessionId: 's1', sendInitialResize: false }),
    )
    act(() => result.current.connect())
    act(() => {
      window.dispatchEvent(new Event('offline'))
    })
    expect(sockets).toHaveLength(1)
    act(() => sockets[0].emitOpen())
    const send = vi.spyOn(sockets[0], 'send')
    for (const event of ['online', 'offline']) {
      act(() => {
        window.dispatchEvent(new Event(event))
        result.current.sendInput('x')
      })
      expect(result.current.status).toBe('connected')
    }
    expect(send).toHaveBeenCalledTimes(2)
    expect(sockets).toHaveLength(1)
    act(() => {
      sockets[0].onerror?.(new Event('error'))
      window.dispatchEvent(new Event('online'))
    })
    expect(sockets).toHaveLength(2)
  })

  it('replaces a remote socket immediately when the device goes offline', () => {
    vi.stubGlobal('location', new URL('https://aico.example.org'))
    const { result } = renderHook(() =>
      useTerminalWebSocket({ sessionId: 's1', sendInitialResize: false }),
    )
    act(() => result.current.connect())
    act(() => sockets[0]?.emitOpen())
    expect(result.current.status).toBe('connected')

    act(() => {
      window.dispatchEvent(new Event('offline'))
    })
    expect(result.current.status).toBe('connecting')
    expect(sockets[0]?.readyState).toBe(MockWebSocket.CLOSED)
    expect(sockets).toHaveLength(2)
    act(() => sockets[1]?.emitOpen())
    expect(result.current.status).toBe('connected')
  })

  it('keeps retrying after offline while the network is really gone, and retries at once when it is back', () => {
    vi.stubGlobal('location', new URL('https://aico.example.org'))
    vi.useFakeTimers()
    try {
      const { result } = renderHook(() =>
        useTerminalWebSocket({ sessionId: 's1', sendInitialResize: false }),
      )
      act(() => result.current.connect())
      act(() => sockets[0]?.emitOpen())
      act(() => {
        window.dispatchEvent(new Event('offline'))
      })
      expect(sockets).toHaveLength(2)
      act(() => sockets[1]?.onerror?.(new Event('error')))
      expect(result.current.status).toBe('connecting')
      act(() => {
        vi.advanceTimersByTime(60_000)
      })
      expect(sockets.length).toBeGreaterThan(2)
      const before = sockets.length
      act(() => {
        window.dispatchEvent(new Event('online'))
      })
      expect(sockets).toHaveLength(before + 1)
      act(() => sockets[before]?.emitOpen())
      expect(result.current.status).toBe('connected')
    } finally {
      vi.useRealTimers()
    }
  })
})
