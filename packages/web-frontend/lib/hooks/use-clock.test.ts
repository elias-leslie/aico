import { act, renderHook } from '@testing-library/react'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetClocksForTest, useClock } from './use-clock'

function setDocumentHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    value: hidden,
  })
}

describe('useClock', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-16T12:00:00Z'))
    setDocumentHidden(false)
    resetClocksForTest()
  })

  afterEach(() => {
    resetClocksForTest()
    setDocumentHidden(false)
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('shares a single interval across all subscribers of the same cadence and tears down cleanly', () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval')

    const a = renderHook(() => useClock(30_000))
    const b = renderHook(() => useClock(30_000))
    const c = renderHook(() => useClock(30_000))

    expect(setIntervalSpy).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(1)
    const t0 = a.result.current
    expect(b.result.current).toBe(t0)
    expect(c.result.current).toBe(t0)

    act(() => {
      vi.advanceTimersByTime(30_000)
    })
    expect(a.result.current).toBe(t0 + 30_000)
    expect(b.result.current).toBe(t0 + 30_000)
    expect(c.result.current).toBe(t0 + 30_000)

    // Unmounting two of three keeps the shared timer alive.
    a.unmount()
    b.unmount()
    expect(clearIntervalSpy).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(1)

    // Unmounting the final subscriber tears down timer & listeners completely.
    c.unmount()
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('pauses ticks while hidden and refreshes immediately on visibilitychange', () => {
    const { result, unmount } = renderHook(() => useClock(30_000))
    const start = result.current
    expect(vi.getTimerCount()).toBe(1)

    // Hide tab -> timer pauses.
    act(() => {
      setDocumentHidden(true)
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(vi.getTimerCount()).toBe(0)

    // Advance 5 minutes while hidden -> no interval fires, snapshot stays frozen.
    act(() => {
      vi.advanceTimersByTime(300_000)
    })
    expect(result.current).toBe(start)

    // Return to foreground -> immediately snaps to current Date.now() and resumes interval.
    act(() => {
      setDocumentHidden(false)
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(result.current).toBe(start + 300_000)
    expect(vi.getTimerCount()).toBe(1)

    act(() => {
      vi.advanceTimersByTime(30_000)
    })
    expect(result.current).toBe(start + 330_000)

    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not start a timer when mounted while hidden until the page becomes visible', () => {
    setDocumentHidden(true)
    const { result, unmount } = renderHook(() => useClock(30_000))
    const start = result.current
    expect(vi.getTimerCount()).toBe(0)

    act(() => {
      vi.advanceTimersByTime(90_000)
    })
    expect(result.current).toBe(start)

    act(() => {
      setDocumentHidden(false)
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(result.current).toBe(start + 90_000)
    expect(vi.getTimerCount()).toBe(1)

    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('returns a stable server snapshot during SSR without starting timers', () => {
    function ServerProbe() {
      const now = useClock(30_000)
      return createElement('span', null, String(now))
    }
    const html1 = renderToString(createElement(ServerProbe))
    const html2 = renderToString(createElement(ServerProbe))
    expect(html1).toBe('<span>0</span>')
    expect(html2).toBe('<span>0</span>')
    expect(vi.getTimerCount()).toBe(0)
  })
})
