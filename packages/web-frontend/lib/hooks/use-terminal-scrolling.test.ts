import { renderHook } from '@testing-library/react'
import { setFilesOpener } from '../files-opener'

type XtermTerminal = InstanceType<typeof import('@xterm/xterm').Terminal>

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createWheelAccumulator,
  getMouseWheelTickCount,
} from './terminal-scrolling-utils'
import {
  getTouchScrollEffectiveCellHeight,
  getTouchScrollLineDelta,
  initializeTouchTracking,
  refreshTerminalViewport,
  useTerminalScrolling,
} from './use-terminal-scrolling'

function createTouchEvent(
  type: string,
  clientY: number,
  clientX = 0,
  touchCount = 1,
): Event {
  const event = new Event(type, {
    bubbles: true,
    cancelable: true,
  })

  // touchend and touchcancel list no touch once the last finger is up.
  const active = type === 'touchend' || type === 'touchcancel' ? 0 : touchCount
  Object.defineProperty(event, 'touches', {
    value: Array.from({ length: active }, () => ({ clientX, clientY })),
    configurable: true,
  })

  return event
}

afterEach(() => {
  vi.useRealTimers()
  setFilesOpener(null)
  vi.restoreAllMocks()
})

describe('getTouchScrollLineDelta', () => {
  it('uses natural touch direction when the finger moves upward', () => {
    expect(getTouchScrollLineDelta(36, 18)).toBe(8)
  })

  it('uses natural touch direction when the finger moves downward', () => {
    expect(getTouchScrollLineDelta(-27, 18)).toBe(-6)
  })

  it('returns zero when there is not enough information to compute a scroll', () => {
    expect(getTouchScrollLineDelta(0, 18)).toBe(0)
    expect(getTouchScrollLineDelta(20, 0)).toBe(0)
  })
})

describe('getMouseWheelTickCount', () => {
  it('sends one wheel tick per text row of drag', () => {
    expect(getMouseWheelTickCount(54, 18)).toBe(3)
    expect(getMouseWheelTickCount(-54, 18)).toBe(3)
  })

  it('holds a sub-row drag until it is worth a tick', () => {
    expect(getMouseWheelTickCount(10, 18)).toBe(0)
  })

  it('caps a fling so one event cannot flood the session', () => {
    expect(getMouseWheelTickCount(10_000, 18)).toBe(12)
  })

  it('falls back to the pixel threshold when the cell height is unknown', () => {
    expect(getMouseWheelTickCount(120, 0)).toBe(2)
  })
})

describe('getTouchScrollEffectiveCellHeight', () => {
  it('halves the current touch step size so scrolling is twice as fast', () => {
    expect(getTouchScrollEffectiveCellHeight(18)).toBe(4.5)
  })

  it('returns zero for invalid cell heights', () => {
    expect(getTouchScrollEffectiveCellHeight(0)).toBe(0)
  })
})

describe('refreshTerminalViewport', () => {
  it('uses the public xterm refresh API', () => {
    const refresh = vi.fn()

    refreshTerminalViewport({
      rows: 18,
      refresh,
    } as unknown as Parameters<typeof refreshTerminalViewport>[0])

    expect(refresh).toHaveBeenCalledWith(0, 17)
  })
})

describe('initializeTouchTracking', () => {
  it('boots touch tracking from the first observed move position', () => {
    expect(initializeTouchTracking(144)).toEqual({
      touchStartY: 144,
      lastSentY: 144,
    })
  })
})

describe('createWheelAccumulator', () => {
  it('keeps fractional pixels and drops the remainder on reversal or a change of units', () => {
    const rows = createWheelAccumulator()
    const wheel = (deltaY: number, deltaMode = 0, height = 20) =>
      rows(new WheelEvent('wheel', { deltaY, deltaMode }), height, 30)
    expect(wheel(119)).toBe(5)
    expect(wheel(1)).toBe(1)
    expect(wheel(19)).toBe(0)
    expect(wheel(-20)).toBe(-1)
    expect(wheel(-19)).toBe(-0)
    expect(wheel(-3, 1)).toBe(-3)
    expect(wheel(0.25, 1)).toBe(0)
    expect(wheel(0.75, 1)).toBe(1)
    expect(wheel(-1, 2)).toBe(-30)
    expect(wheel(-14, 0, 0)).toBe(-1)
  })
})

describe('useTerminalScrolling', () => {
  it.each([true, false])(
    'tracks fractional wheel motion without typing or repainting every pixel (watching %s)',
    (watching) => {
      const terminal = {
        buffer: { active: { type: 'normal', viewportY: 120, baseY: 120 } },
        modes: { mouseTrackingMode: 'none' },
        rows: 20,
        scrollLines: vi.fn(),
        refresh: vi.fn(),
      }
      const container = document.createElement('div')
      const screen = document.createElement('div')
      screen.className = 'xterm-screen'
      Object.defineProperty(screen, 'clientHeight', { value: 400 })
      container.appendChild(screen)
      const send = vi.fn()
      const { result } = renderHook(() =>
        useTerminalScrolling({
          wsRef: { current: { readyState: WebSocket.OPEN, send } } as never,
          terminalRef: { current: terminal } as never,
          isMobile: false,
          sessionMode: 'codex',
          isReadOnly: () => watching,
        }),
      )
      const clean = result.current.setupScrolling(container)
      const wheel = (deltaY: number, deltaMode = 0) =>
        container.dispatchEvent(new WheelEvent('wheel', { deltaY, deltaMode }))
      for (let i = 0; i < 40; i++) wheel(-1)
      expect(terminal.scrollLines.mock.calls).toEqual([[-1], [-1]])
      wheel(3, 1)
      wheel(-1, 2)
      expect(terminal.scrollLines.mock.calls.slice(-2)).toEqual([[3], [-20]])
      expect(send).not.toHaveBeenCalled()
      clean.wheelCleanup()
    },
  )

  it('pages an existing alternate-screen Codex only after Join and stops on revoke', () => {
    const terminal = {
      buffer: { active: { type: 'alternate' } },
      modes: { mouseTrackingMode: 'none' },
      rows: 20,
    }
    const send = vi.fn()
    const socket = { readyState: WebSocket.OPEN, send }
    let watching = true
    const container = document.createElement('div')
    Object.defineProperty(container, 'clientHeight', { value: 400 })
    const { result } = renderHook(() =>
      useTerminalScrolling({
        wsRef: { current: socket } as never,
        terminalRef: { current: terminal } as never,
        sessionMode: 'codex',
        isReadOnly: () => watching,
        isMobile: true,
      }),
    )
    const clean = result.current.setupScrolling(container)
    const wheel = (deltaY: number, options: WheelEventInit = {}) =>
      container.dispatchEvent(
        new WheelEvent('wheel', { deltaY, cancelable: true, ...options }),
      )
    wheel(-100)
    watching = false
    wheel(-100, { ctrlKey: true })
    wheel(-3)
    expect(send).not.toHaveBeenCalled()
    wheel(-97)
    expect(send).not.toHaveBeenCalled()
    wheel(-100)
    wheel(1, { deltaMode: 1 })
    container.dispatchEvent(createTouchEvent('touchstart', 100))
    container.dispatchEvent(createTouchEvent('touchmove', 320))
    watching = true
    wheel(-100)
    container.dispatchEvent(createTouchEvent('touchmove', 50))
    expect(send.mock.calls).toEqual([['\x1b[5~'], ['\x1b[6~'], ['\x1b[5~']])
    clean.wheelCleanup()
    clean.touchCleanup()
  })

  it('accumulates a smooth desktop Codex gesture in viewport units and keeps wheel clicks', () => {
    const send = vi.fn()
    const container = document.createElement('div')
    Object.defineProperty(container, 'clientHeight', { value: 400 })
    const terminal = {
      buffer: { active: { type: 'alternate' } },
      modes: { mouseTrackingMode: 'none' },
      rows: 20,
    }
    const { result } = renderHook(() =>
      useTerminalScrolling({
        wsRef: { current: { readyState: WebSocket.OPEN, send } } as never,
        terminalRef: { current: terminal } as never,
        sessionMode: 'codex',
        isMobile: false,
      }),
    )
    const clean = result.current.setupScrolling(container)
    const wheel = (deltaY: number, deltaMode = 0) =>
      container.dispatchEvent(new WheelEvent('wheel', { deltaY, deltaMode }))
    for (let i = 0; i < 20; i++) wheel(-20)
    expect(send.mock.calls).toEqual([['\x1b[5~'], ['\x1b[5~']])
    send.mockClear()
    wheel(-90)
    wheel(-90)
    wheel(30)
    expect(send).not.toHaveBeenCalled()
    wheel(100)
    wheel(120)
    wheel(-3, 1)
    wheel(1, 2)
    expect(send.mock.calls).toEqual([
      ['\x1b[6~'],
      ['\x1b[6~'],
      ['\x1b[5~'],
      ['\x1b[6~'],
    ])
    clean.wheelCleanup()
  })

  it('routes desktop wheel scrolling through xterm scrollLines on normal screen', () => {
    const terminal = {
      buffer: { active: { type: 'normal' } },
      modes: { mouseTrackingMode: 'none' },
      refresh: vi.fn(),
      rows: 18,
      scrollLines: vi.fn(),
    }
    const wsRef = {
      current: { readyState: WebSocket.OPEN, send: vi.fn() },
    }
    const terminalRef = { current: terminal }
    const container = document.createElement('div')
    const downstreamListener = vi.fn()
    container.addEventListener('wheel', downstreamListener)

    const { result } = renderHook(() =>
      useTerminalScrolling({
        wsRef: wsRef as never,
        terminalRef: terminalRef as unknown as {
          current: XtermTerminal | null
        },
        isMobile: false,
      }),
    )

    const { wheelCleanup } = result.current.setupScrolling(container)
    const event = new WheelEvent('wheel', {
      deltaY: 80,
      bubbles: true,
      cancelable: true,
    })

    container.dispatchEvent(event)

    expect(event.defaultPrevented).toBe(true)
    expect(terminal.scrollLines).toHaveBeenCalledWith(5)
    expect(terminal.refresh).not.toHaveBeenCalled()
    expect(downstreamListener).not.toHaveBeenCalled()

    wheelCleanup()
  })

  it('sends wheel reports instead of tmux copy-mode keys when the app tracks the mouse', () => {
    const terminal = {
      buffer: { active: { type: 'alternate' } },
      modes: { mouseTrackingMode: 'any' },
      cols: 80,
      refresh: vi.fn(),
      rows: 18,
      scrollLines: vi.fn(),
    }
    const send = vi.fn()
    const wsRef = { current: { readyState: WebSocket.OPEN, send } }
    const terminalRef = { current: terminal }
    const container = document.createElement('div')

    const { result } = renderHook(() =>
      useTerminalScrolling({
        wsRef: wsRef as never,
        terminalRef: terminalRef as unknown as {
          current: XtermTerminal | null
        },
        isMobile: true,
      }),
    )

    const { wheelCleanup, touchCleanup } =
      result.current.setupScrolling(container)

    container.dispatchEvent(createTouchEvent('touchstart', 260))
    container.dispatchEvent(createTouchEvent('touchmove', 320))

    // Never the tmux copy-mode prefix: that used to strand the pane in
    // copy-mode, where tmux swallows every later keystroke.
    const copyModePrefix = `${String.fromCharCode(2)}[`
    for (const [payload] of send.mock.calls) {
      expect(payload).not.toContain(copyModePrefix)
    }
    const wheelUpPrefix = `${String.fromCharCode(27)}[<64;`
    expect(send).toHaveBeenCalledTimes(1)
    expect(
      send.mock.calls.some(
        ([payload]) =>
          typeof payload === 'string' &&
          payload.startsWith(wheelUpPrefix) &&
          payload.endsWith('M'),
      ),
    ).toBe(true)

    touchCleanup()
    wheelCleanup()
  })
})

describe('useTerminalScrolling touch taps', () => {
  const clickPrefix = `${String.fromCharCode(27)}[<0;`

  function setup(
    options: {
      tracking?: 'any' | 'none'
      sgr?: boolean
      readOnly?: boolean
      lines?: string[]
    } = {},
  ) {
    const { tracking = 'any', sgr = true } = options
    const terminal = {
      buffer: {
        active: {
          type: 'alternate',
          viewportY: 3,
          length: 53,
          getLine: (y: number) => ({
            isWrapped: y > 3 && y < 3 + (options.lines?.length ?? 0),
            translateToString: (_trim: boolean, start?: number, end?: number) =>
              (options.lines?.[y - 3] ?? '').slice(start, end),
          }),
        },
      },
      modes: { mouseTrackingMode: tracking },
      cols: 100,
      refresh: vi.fn(),
      rows: 50,
      scrollLines: vi.fn(),
    }
    const send = vi.fn()
    const wsRef = { current: { readyState: WebSocket.OPEN, send } }
    const container = document.createElement('div')
    const screen = document.createElement('div')
    screen.className = 'xterm-screen'
    screen.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 1000, height: 500 }) as DOMRect
    container.appendChild(screen)
    const { result } = renderHook(() =>
      useTerminalScrolling({
        wsRef: wsRef as never,
        terminalRef: { current: terminal } as unknown as {
          current: XtermTerminal | null
        },
        isMobile: true,
        isSgrMouse: () => sgr,
        isReadOnly: () => options.readOnly === true,
      }),
    )
    const cleanup = result.current.setupScrolling(container)
    return { container, send, cleanup }
  }

  it.each(['any', 'none'] as const)(
    'opens a tapped invoice label in scrolled output with %s mouse tracking',
    (tracking) => {
      const open = vi.fn()
      setFilesOpener(open)
      const link = '[Reviewed invoice](sandbox:/mnt/data/Review%20copy.pdf)'
      const line = ' '.repeat(92) + link
      const { container, send, cleanup } = setup({
        tracking,
        lines: [line.slice(0, 100), line.slice(100)],
      })
      container.dispatchEvent(createTouchEvent('touchstart', 15, 25))
      const end = createTouchEvent('touchend', 15, 25)
      container.dispatchEvent(end)
      expect(open).toHaveBeenCalledWith({
        kind: 'path',
        terminal: true,
        path: '/mnt/data/Review copy.pdf',
      })
      expect(open).toHaveBeenCalledTimes(1)
      expect(end.defaultPrevented).toBe(true)
      expect(send).not.toHaveBeenCalled()
      cleanup.touchCleanup()
      cleanup.wheelCleanup()
    },
  )

  it('opens the touched URL in a watched session without sending terminal input', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const { container, send, cleanup } = setup({
      readOnly: true,
      lines: ['Read https://example.com/guide?q=1.'],
    })
    container.dispatchEvent(createTouchEvent('touchstart', 5, 125))
    container.dispatchEvent(createTouchEvent('touchend', 5, 125))
    expect(open).toHaveBeenCalledWith(
      'https://example.com/guide?q=1',
      '_blank',
      'noopener,noreferrer',
    )
    expect(send).not.toHaveBeenCalled()
    cleanup.touchCleanup()
    cleanup.wheelCleanup()
  })

  it('pans an oversized watched screen without sending taps, wheel or arrow input', () => {
    const { container, send, cleanup } = setup({ readOnly: true })
    Object.defineProperties(container, {
      scrollWidth: { value: 1024 },
      clientWidth: { value: 360 },
      scrollHeight: { value: 900 },
      clientHeight: { value: 640 },
    })
    container.dispatchEvent(createTouchEvent('touchstart', 300, 290))
    container.dispatchEvent(createTouchEvent('touchmove', 300, 90))
    container.dispatchEvent(createTouchEvent('touchmove', 200, 90))
    container.dispatchEvent(createTouchEvent('touchend', 200, 90))
    expect(container.scrollLeft).toBe(200)
    expect(container.scrollTop).toBe(100)
    container.dispatchEvent(createTouchEvent('touchstart', 200, 90))
    container.dispatchEvent(createTouchEvent('touchend', 200, 90))
    container.dispatchEvent(new WheelEvent('wheel', { deltaY: 60 }))
    expect(container.scrollTop).toBe(160)
    expect(send).not.toHaveBeenCalled()
    cleanup.touchCleanup()
    cleanup.wheelCleanup()
  })

  it('leaves a touch on the scrollbar to xterm without sending mouse input', () => {
    const { container, send, cleanup } = setup()
    const bar = document.createElement('div')
    bar.className = 'scrollbar vertical'
    container.append(bar)
    bar.dispatchEvent(createTouchEvent('touchstart', 255, 345))
    bar.dispatchEvent(createTouchEvent('touchmove', 400, 345))
    bar.dispatchEvent(createTouchEvent('touchend', 400, 345))
    expect(send).not.toHaveBeenCalled()
    cleanup.touchCleanup()
    cleanup.wheelCleanup()
  })

  it('reports a tap as a left click to a program that tracks the mouse', () => {
    const { container, send, cleanup } = setup()

    container.dispatchEvent(createTouchEvent('touchstart', 255, 345))
    container.dispatchEvent(createTouchEvent('touchend', 255, 345))

    // Cell (column 35, row 26): the pixel point scaled to the 100x50 grid.
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith(
      `${clickPrefix}35;26M${clickPrefix}35;26m`,
    )
    cleanup.touchCleanup()
    cleanup.wheelCleanup()
  })

  it('does not click when the finger moved (a scroll)', () => {
    const { container, send, cleanup } = setup()

    container.dispatchEvent(createTouchEvent('touchstart', 255, 345))
    container.dispatchEvent(createTouchEvent('touchmove', 300, 345))
    container.dispatchEvent(createTouchEvent('touchend', 300, 345))

    expect(
      send.mock.calls.some(([payload]) => payload.startsWith(clickPrefix)),
    ).toBe(false)
    cleanup.touchCleanup()
    cleanup.wheelCleanup()
  })

  it('does not click after a long press', () => {
    vi.useFakeTimers()
    const { container, send, cleanup } = setup()

    container.dispatchEvent(createTouchEvent('touchstart', 255, 345))
    vi.advanceTimersByTime(600)
    container.dispatchEvent(createTouchEvent('touchend', 255, 345))

    expect(send).not.toHaveBeenCalled()
    cleanup.touchCleanup()
    cleanup.wheelCleanup()
  })

  it('does not click for a second finger, a cancelled touch, or a program that ignores the mouse', () => {
    const multi = setup()
    multi.container.dispatchEvent(createTouchEvent('touchstart', 255, 345, 2))
    multi.container.dispatchEvent(createTouchEvent('touchend', 255, 345))
    expect(multi.send).not.toHaveBeenCalled()

    const cancelled = setup()
    cancelled.container.dispatchEvent(createTouchEvent('touchstart', 255, 345))
    cancelled.container.dispatchEvent(createTouchEvent('touchcancel', 255, 345))
    cancelled.container.dispatchEvent(createTouchEvent('touchend', 255, 345))
    expect(cancelled.send).not.toHaveBeenCalled()

    const plain = setup({ tracking: 'none' })
    plain.container.dispatchEvent(createTouchEvent('touchstart', 255, 345))
    plain.container.dispatchEvent(createTouchEvent('touchend', 255, 345))
    expect(plain.send).not.toHaveBeenCalled()

    const notSgr = setup({ sgr: false })
    notSgr.container.dispatchEvent(createTouchEvent('touchstart', 255, 345))
    notSgr.container.dispatchEvent(createTouchEvent('touchend', 255, 345))
    expect(notSgr.send).not.toHaveBeenCalled()

    for (const run of [multi, cancelled, plain, notSgr]) {
      run.cleanup.touchCleanup()
      run.cleanup.wheelCleanup()
    }
  })
})

describe('useTerminalScrolling wheel routing', () => {
  function setup(
    screen: 'normal' | 'alternate',
    mouseTrackingMode: string,
    sgr: boolean,
  ) {
    const terminal = {
      buffer: { active: { type: screen } },
      cols: 80,
      modes: { mouseTrackingMode },
      refresh: vi.fn(),
      rows: 30,
      scrollLines: vi.fn(),
    }
    const send = vi.fn()
    const container = document.createElement('div')
    const { result } = renderHook(() =>
      useTerminalScrolling({
        wsRef: { current: { readyState: WebSocket.OPEN, send } } as never,
        terminalRef: { current: terminal } as unknown as {
          current: XtermTerminal | null
        },
        isMobile: false,
        isSgrMouse: () => sgr,
      }),
    )
    const { wheelCleanup } = result.current.setupScrolling(container)
    const event = new WheelEvent('wheel', {
      deltaY: -100,
      bubbles: true,
      cancelable: true,
    })
    container.dispatchEvent(event)
    wheelCleanup()
    return { terminal, send, event }
  }

  it('scrolls xterm history by the distance of the wheel movement', () => {
    const { terminal, send, event } = setup('normal', 'none', false)
    expect(terminal.scrollLines).toHaveBeenCalledWith(-7)
    expect(send).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(true)
  })

  it('sends SGR wheel reports to a program that reads SGR', () => {
    const { terminal, send } = setup('alternate', 'any', true)
    expect(send).toHaveBeenCalledExactlyOnceWith('\x1b[<64;1;1M'.repeat(7))
    expect(terminal.scrollLines).not.toHaveBeenCalled()
  })

  it('leaves a non-SGR mouse report to xterm', () => {
    const { send, event } = setup('alternate', 'vt200', false)
    expect(send).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
  })

  it('consumes the wheel on a full-screen program without mouse tracking', () => {
    const { terminal, send, event } = setup('alternate', 'none', false)
    expect(send).not.toHaveBeenCalled()
    expect(terminal.scrollLines).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(true)
  })
})
