'use client'

import { useCallback } from 'react'
import { controlWheelAction } from '../terminal/control-view'
import {
  ARROW_DOWN,
  ARROW_UP,
  buildMouseClickSequence,
  buildMouseWheelSequence,
  computeWheelLineDelta,
  getWheelMouseTickCount,
  isAlternateScreen,
  panViewer,
  pointToCell,
  refreshTerminalViewport,
  setupTouchHandlers,
} from './terminal-scrolling-utils'

type XtermTerminal = InstanceType<typeof import('@xterm/xterm').Terminal>

// Re-export public API used by tests
export {
  getTouchScrollEffectiveCellHeight,
  getTouchScrollLineDelta,
  initializeTouchTracking,
  refreshTerminalViewport,
} from './terminal-scrolling-utils'

interface UseTerminalScrollingOptions {
  wsRef: React.RefObject<WebSocket | null>
  terminalRef: React.RefObject<XtermTerminal | null>
  isMobile: boolean
  /** Whether the program asked for SGR mouse reports. */
  isSgrMouse?: () => boolean
  isReadOnly?: () => boolean
  sessionMode?: string
}

interface ScrollingSetupResult {
  wheelCleanup: () => void
  touchCleanup: () => void
}

interface UseTerminalScrollingReturn {
  setupScrolling: (container: HTMLElement) => ScrollingSetupResult
}

export function useTerminalScrolling({
  wsRef,
  terminalRef,
  isMobile,
  isSgrMouse,
  isReadOnly,
  sessionMode,
}: UseTerminalScrollingOptions): UseTerminalScrollingReturn {
  const sendArrowKey = useCallback(
    (direction: 'up' | 'down') => {
      if (wsRef.current?.readyState !== WebSocket.OPEN) return
      wsRef.current.send(direction === 'up' ? ARROW_UP : ARROW_DOWN)
    },
    [wsRef],
  )

  const sendMouseWheel = useCallback(
    (direction: 'up' | 'down', column: number, row: number) => {
      if (wsRef.current?.readyState !== WebSocket.OPEN) return
      wsRef.current.send(buildMouseWheelSequence(direction, column, row))
    },
    [wsRef],
  )

  const sendMouseClick = useCallback(
    (column: number, row: number) => {
      if (wsRef.current?.readyState !== WebSocket.OPEN) return
      wsRef.current.send(buildMouseClickSequence(column, row))
    },
    [wsRef],
  )

  const setupScrolling = useCallback(
    (container: HTMLElement): ScrollingSetupResult => {
      // Older live Codex panes draw a full screen with no tmux history and
      // no mouse reporting. Page keys scroll that shared display. A wheel
      // must never send arrows (which select prompts) or type while watching.
      const page =
        sessionMode === 'codex'
          ? (up: boolean) => {
              const ws = wsRef.current
              if (!isReadOnly?.() && ws?.readyState === WebSocket.OPEN)
                ws.send(up ? '\x1b[5~' : '\x1b[6~')
            }
          : undefined
      let pixels = 0
      const sendWheelReports = (terminal: XtermTerminal, e: WheelEvent) => {
        const screen = container.querySelector<HTMLElement>('.xterm-screen')
        const cellHeight = screen
          ? screen.clientHeight / Math.max(terminal.rows, 1)
          : 0
        const ticks = getWheelMouseTickCount(
          e.deltaY,
          e.deltaMode,
          cellHeight,
          terminal.rows,
        )
        if (ticks === 0) return
        const { column, row } = pointToCell(
          screen,
          terminal,
          e.clientX,
          e.clientY,
        )
        const direction = e.deltaY > 0 ? 'down' : 'up'
        for (let tick = 0; tick < ticks; tick += 1) {
          sendMouseWheel(direction, column, row)
        }
      }

      // The wheel is routed here, ahead of xterm, whose own viewport would
      // otherwise scroll it (and skip any custom handler). Only a non-SGR
      // mouse report is left to xterm, which encodes it.
      const handleWheel = (e: WheelEvent) => {
        const terminal = terminalRef.current
        if (!terminal) return
        if (e.ctrlKey || e.metaKey) return
        if (isReadOnly?.()) {
          pixels = 0
          e.preventDefault()
          e.stopImmediatePropagation()
          if (!panViewer(container, terminal, e.deltaX, e.deltaY) && e.deltaY) {
            terminal.scrollLines(computeWheelLineDelta(e.deltaY))
            refreshTerminalViewport(terminal)
          }
          return
        }
        if (e.deltaY === 0) return
        const action = controlWheelAction({
          mouseTracking: terminal.modes.mouseTrackingMode !== 'none',
          sgrMouse: isSgrMouse?.() ?? false,
          alternateScreen: isAlternateScreen(terminal),
        })
        if (action !== 'consume') pixels = 0
        if (action === 'xterm-report') return
        e.preventDefault()
        e.stopPropagation()
        e.stopImmediatePropagation()
        if (action === 'forward-sgr') sendWheelReports(terminal, e)
        else if (action === 'consume' && page) {
          if (e.shiftKey || e.altKey || Math.abs(e.deltaX) > Math.abs(e.deltaY))
            return
          // A trackpad emits many small pixel deltas in a single gesture.
          // Accumulate them instead of sending a whole page for each pixel.
          pixels =
            Math.sign(pixels) === Math.sign(e.deltaY)
              ? pixels + e.deltaY
              : e.deltaY
          if (
            e.deltaMode ||
            Math.abs(pixels) >=
              Math.max(1, container.clientHeight / Math.max(terminal.rows, 1))
          ) {
            page(pixels < 0)
            pixels = 0
          }
        } else if (action === 'scroll') {
          terminal.scrollLines(computeWheelLineDelta(e.deltaY))
          refreshTerminalViewport(terminal)
        }
      }

      container.addEventListener('wheel', handleWheel, {
        passive: false,
        capture: true,
      })

      const wheelCleanup = () => {
        container.removeEventListener('wheel', handleWheel, { capture: true })
      }

      let touchCleanup = () => {}
      if (isMobile) {
        touchCleanup = setupTouchHandlers(container, {
          terminalRef,
          sendPage: page,
          sendArrowKey,
          sendMouseWheel,
          sendMouseClick,
          isSgrMouse,
          isReadOnly,
        })
      }

      return { wheelCleanup, touchCleanup }
    },
    [
      terminalRef,
      sessionMode,
      wsRef,
      isSgrMouse,
      isReadOnly,
      isMobile,
      sendArrowKey,
      sendMouseClick,
      sendMouseWheel,
    ],
  )

  return { setupScrolling }
}
