import { SCROLL_THRESHOLD } from '../constants/terminal'
import { openTappedLink } from '../terminal-path-links'
import { isNativeSelectionActive } from './mobile-native-selection'

type XtermTerminal = InstanceType<typeof import('@xterm/xterm').Terminal>

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const ARROW_UP = '\x1b[A'
export const ARROW_DOWN = '\x1b[B'
/** SGR (1006) mouse button codes for wheel up/down. */
const SGR_WHEEL_UP_BUTTON = 64
const SGR_WHEEL_DOWN_BUTTON = 65
const SGR_LEFT_BUTTON = 0
/** A touch counts as a tap when it ends this soon and moves this little. */
const TAP_MAX_DURATION_MS = 350
const TAP_MAX_MOVEMENT_PX = 10
/** Cap per scroll event so a fling cannot flood the session with reports. */
const MAX_MOUSE_WHEEL_TICKS_PER_EVENT = 12
/** WheelEvent.deltaMode values. */
const WHEEL_DELTA_MODE_LINE = 1
const WHEEL_DELTA_MODE_PAGE = 2
const MOBILE_TOUCH_SCROLL_SENSITIVITY = 2
const DESKTOP_WHEEL_LINE_HEIGHT_PX = 14
const SCROLL_SPEED_MULTIPLIER = 2
// Chromium reports ordinary wheel notches in pixels on some platforms.
const WHEEL_NOTCH_PX = new Set([100, 120])

/** Match the page gesture on touch. Line/page events and wheel detents
 * are discrete, while a continuous device may emit dozens of pixel events. */
export function codexPageStep(event: WheelEvent, height: number): number {
  if (event.deltaMode || WHEEL_NOTCH_PX.has(Math.abs(event.deltaY))) return 0
  return Math.max(SCROLL_THRESHOLD, height / SCROLL_SPEED_MULTIPLIER)
}

// ---------------------------------------------------------------------------
// Terminal state queries
// ---------------------------------------------------------------------------

export function isAlternateScreen(terminal: XtermTerminal): boolean {
  return terminal.buffer.active.type === 'alternate'
}

function isMouseTrackingActive(terminal: XtermTerminal): boolean {
  return terminal.modes.mouseTrackingMode !== 'none'
}

/**
 * Build an SGR mouse wheel report for a terminal cell.
 *
 * Full-screen TUIs that enable mouse tracking (Claude Code) own their own
 * scrollback: tmux keeps no history for the alternate screen, so the only way
 * to reach earlier output is to hand the wheel to the application. xterm.js
 * already does this for real wheel events; touch drags have to be translated
 * here.
 */
export function buildMouseWheelSequence(
  direction: 'up' | 'down',
  column = 1,
  row = 1,
): string {
  const button =
    direction === 'up' ? SGR_WHEEL_UP_BUTTON : SGR_WHEEL_DOWN_BUTTON
  return `\x1b[<${button};${clampCell(column)};${clampCell(row)}M`
}

/**
 * SGR press and release for a left click on a terminal cell.
 *
 * A program that tracks the mouse draws its own buttons (Claude Code's "Jump
 * to bottom"), and a finger tap is the only click a phone has. The browser's
 * own click never reaches the program because mouse reports are held back for
 * local text selection, so the tap is translated here.
 */
export function buildMouseClickSequence(column = 1, row = 1): string {
  const cell = `${clampCell(column)};${clampCell(row)}`
  return `\x1b[<${SGR_LEFT_BUTTON};${cell}M\x1b[<${SGR_LEFT_BUTTON};${cell}m`
}

function clampCell(value: number, max = Number.POSITIVE_INFINITY): number {
  if (!Number.isFinite(value)) return 1
  return Math.min(Math.max(Math.trunc(value), 1), Math.max(max, 1))
}

/** Translate a client point inside the terminal screen to 1-based cell coords. */
export function pointToCell(
  screen: HTMLElement | null,
  terminal: XtermTerminal,
  clientX: number,
  clientY: number,
): { column: number; row: number } {
  if (!screen) return { column: 1, row: 1 }
  const rect = screen.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return { column: 1, row: 1 }
  const column =
    Math.floor(((clientX - rect.left) / rect.width) * terminal.cols) + 1
  const row =
    Math.floor(((clientY - rect.top) / rect.height) * terminal.rows) + 1
  return {
    column: clampCell(column, terminal.cols),
    row: clampCell(row, terminal.rows),
  }
}

// ---------------------------------------------------------------------------
// Pure scroll math
// ---------------------------------------------------------------------------

export function getTouchScrollLineDelta(
  pixelDeltaY: number,
  cellHeight: number,
): number {
  if (cellHeight <= 0 || pixelDeltaY === 0) return 0
  const effectiveCellHeight = getTouchScrollEffectiveCellHeight(cellHeight)
  const lines = Math.max(
    1,
    Math.floor(Math.abs(pixelDeltaY) / effectiveCellHeight),
  )
  return pixelDeltaY > 0 ? lines : -lines
}

export function getTouchScrollEffectiveCellHeight(cellHeight: number): number {
  if (cellHeight <= 0) return 0
  return (
    cellHeight / (MOBILE_TOUCH_SCROLL_SENSITIVITY * SCROLL_SPEED_MULTIPLIER)
  )
}

export function refreshTerminalViewport(terminal: XtermTerminal): void {
  const start = 0
  const end = Math.max(terminal.rows - 1, 0)

  // xterm's public terminal.refresh() can leave touch-driven scrollLines()
  // visually stale on mobile — the buffer position changes but the rendered
  // rows don't update.  The internal refreshRows() forces a repaint of the
  // newly-selected viewport rows.
  const renderService = (
    terminal as XtermTerminal & {
      _core?: {
        _renderService?: {
          refreshRows?: (start: number, end: number) => void
        }
      }
    }
  )._core?._renderService

  if (typeof renderService?.refreshRows === 'function') {
    renderService.refreshRows(start, end)
    return
  }

  terminal.refresh(start, end)
}

export function initializeTouchTracking(currentY: number): {
  touchStartY: number
  lastSentY: number
} {
  return { touchStartY: currentY, lastSentY: currentY }
}

/** Wheel ticks a drag of `deltaY` pixels is worth, one tick per text row. */
export function getMouseWheelTickCount(
  deltaY: number,
  cellHeight: number,
): number {
  const step = cellHeight > 0 ? cellHeight : SCROLL_THRESHOLD
  const ticks = Math.trunc(Math.abs(deltaY) / step)
  return Math.min(ticks, MAX_MOUSE_WHEEL_TICKS_PER_EVENT)
}

/** Carry sub-row movement between events. A trackpad may deliver one pixel
 * at a time. Rounding each one to a row makes slow scrolling the fastest. */
export function wheelUnit(mode: number, height: number, rows: number) {
  const cell = height || DESKTOP_WHEEL_LINE_HEIGHT_PX
  if (mode === WHEEL_DELTA_MODE_PAGE) return rows * cell
  return mode === WHEEL_DELTA_MODE_LINE ? cell : 1
}

export function createWheelAccumulator() {
  let remainder = 0
  let mode = 0
  return (event: WheelEvent, cellHeight: number, rows: number) => {
    const { deltaY, deltaMode } = event
    if (deltaMode !== mode || Math.sign(remainder) !== Math.sign(deltaY))
      remainder = 0
    mode = deltaMode
    const height = cellHeight || DESKTOP_WHEEL_LINE_HEIGHT_PX
    remainder += deltaY * wheelUnit(mode, height, rows)
    const lines = Math.trunc(remainder / height)
    remainder -= lines * height
    return lines
  }
}

/** Pan an oversized shared grid locally before scrolling its history. */
export function panViewer(
  container: HTMLElement,
  terminal: XtermTerminal,
  deltaX: number,
  deltaY: number,
): boolean {
  if (deltaX && container.scrollWidth > container.clientWidth) {
    const left = container.scrollLeft
    container.scrollLeft += deltaX
    if (left !== container.scrollLeft && Math.abs(deltaX) > Math.abs(deltaY))
      return true
  }
  const buffer = terminal.buffer.active
  const inHistory = buffer.viewportY < buffer.baseY
  const maxTop = container.scrollHeight - container.clientHeight
  if (
    (deltaY < 0 && container.scrollTop > 0) ||
    (deltaY > 0 && container.scrollTop < maxTop && !inHistory)
  ) {
    const top = container.scrollTop
    container.scrollTop += deltaY
    return top !== container.scrollTop
  }
  return false
}

// ---------------------------------------------------------------------------
// Touch event handler setup
// ---------------------------------------------------------------------------

export interface TouchScrollDeps {
  terminalRef: React.RefObject<XtermTerminal | null>
  sendPage?: (up: boolean) => void
  sendArrowKey: (direction: 'up' | 'down') => void
  sendMouseWheel: (
    direction: 'up' | 'down',
    column: number,
    row: number,
    ticks: number,
  ) => void
  /** Report a left click at a cell to a program that tracks the mouse. */
  sendMouseClick?: (column: number, row: number) => void
  /** Whether the program asked for SGR mouse reports. */
  isSgrMouse?: () => boolean
  isReadOnly?: () => boolean
}

export function setupTouchHandlers(
  container: HTMLElement,
  deps: TouchScrollDeps,
): () => void {
  let touchStartY = 0
  let lastSentX = 0
  let lastSentY = 0
  let pendingNormalScrollDeltaY = 0
  let tap: { x: number; y: number; at: number } | null = null

  // Touch start must not send anything to the pane. Entering tmux copy-mode
  // here left the pane stuck in copy-mode once the drag finished, and tmux then
  // swallowed every later keystroke — the session looked like it had stopped
  // accepting input entirely.
  const handleTouchStart = (e: TouchEvent) => {
    if (e.target instanceof Element && e.target.closest('.scrollbar')) {
      tap = null
      return
    }
    const touch = e.touches[0]
    tap =
      e.touches.length === 1
        ? { x: touch.clientX, y: touch.clientY, at: Date.now() }
        : null
    touchStartY = e.touches[0].clientY
    lastSentX = touch.clientX
    lastSentY = touchStartY
    pendingNormalScrollDeltaY = 0
  }

  const handleTouchMove = (e: TouchEvent) => {
    if (e.target instanceof Element && e.target.closest('.scrollbar')) return
    const terminal = deps.terminalRef.current
    if (!terminal) return
    // Long-press then drag extends the browser's text selection.
    if (isNativeSelectionActive(container) || e.touches.length !== 1) {
      tap = null
      return
    }
    const currentY = e.touches[0].clientY
    if (
      tap &&
      Math.hypot(e.touches[0].clientX - tap.x, currentY - tap.y) >
        TAP_MAX_MOVEMENT_PX
    ) {
      tap = null
    }

    if (touchStartY === 0 && lastSentY === 0) {
      ;({ touchStartY, lastSentY } = initializeTouchTracking(currentY))
    }

    const readOnly = deps.isReadOnly?.()
    if (readOnly || container.dataset.viewSize) {
      e.preventDefault()
      e.stopPropagation()
      const deltaX = lastSentX - e.touches[0].clientX
      lastSentX = e.touches[0].clientX
      if (
        panViewer(container, terminal, deltaX, lastSentY - currentY) ||
        (readOnly && isAlternateScreen(terminal))
      ) {
        tap = null
        lastSentY = currentY
        return
      }
    }

    // Applications that track the mouse keep their own scrollback (Claude Code
    // draws in the alternate screen, where tmux stores no history at all), so
    // hand the drag to the application as wheel reports. That is what a wheel
    // does on a desktop terminal, and it is the only history these panes have.
    if (!readOnly && isMouseTrackingActive(terminal)) {
      e.preventDefault()
      e.stopPropagation()
      const screen = container.querySelector<HTMLElement>('.xterm-screen')
      const deltaY = lastSentY - currentY
      const cellHeight = screen
        ? screen.clientHeight / Math.max(terminal.rows, 1)
        : 0
      const ticks = getMouseWheelTickCount(deltaY, cellHeight)
      if (ticks > 0) {
        tap = null
        const touch = e.touches[0]
        const { column, row } = pointToCell(
          screen,
          terminal,
          touch.clientX,
          touch.clientY,
        )
        const direction = deltaY > 0 ? 'down' : 'up'
        deps.sendMouseWheel(direction, column, row, ticks)
        // Keep the sub-line remainder so a slow drag still tracks the content
        // one row at a time instead of snapping on every event.
        const consumed =
          ticks * (cellHeight > 0 ? cellHeight : SCROLL_THRESHOLD)
        lastSentY -= deltaY > 0 ? consumed : -consumed
      }
      return
    }

    if (isAlternateScreen(terminal)) {
      e.preventDefault()
      e.stopPropagation()
      const deltaY = lastSentY - currentY
      if (readOnly) return
      if (deps.sendPage) {
        if (
          Math.abs(deltaY) >=
          Math.max(
            SCROLL_THRESHOLD,
            container.clientHeight / MOBILE_TOUCH_SCROLL_SENSITIVITY,
          )
        ) {
          tap = null
          deps.sendPage(deltaY < 0)
          lastSentY = currentY
        }
        return
      }
      if (Math.abs(deltaY) >= SCROLL_THRESHOLD) {
        deps.sendArrowKey(deltaY > 0 ? 'down' : 'up')
        lastSentY = currentY
      }
      return
    }

    pendingNormalScrollDeltaY += lastSentY - currentY
    lastSentY = currentY

    const screen = container.querySelector<HTMLElement>('.xterm-screen')
    const cellHeight = screen
      ? screen.clientHeight / Math.max(terminal.rows, 1)
      : 0
    const lineDelta = getTouchScrollLineDelta(
      pendingNormalScrollDeltaY,
      cellHeight,
    )
    if (lineDelta === 0) return

    tap = null
    e.preventDefault()
    e.stopPropagation()
    terminal.scrollLines(lineDelta)
    refreshTerminalViewport(terminal)
    pendingNormalScrollDeltaY -=
      lineDelta * getTouchScrollEffectiveCellHeight(cellHeight)
  }

  const resetTouch = () => {
    tap = null
    touchStartY = 0
    lastSentY = 0
    pendingNormalScrollDeltaY = 0
  }

  // A short touch that stayed put is a click. The browser's own click on the
  // terminal is held back for local selection, so a program that tracks the
  // mouse only ever hears about it from here.
  const handleTouchEnd = (e: TouchEvent) => {
    const started = tap
    resetTouch()
    const terminal = deps.terminalRef.current
    if (
      !started ||
      !terminal ||
      e.touches.length > 0 ||
      Date.now() - started.at > TAP_MAX_DURATION_MS ||
      isNativeSelectionActive(container)
    ) {
      return
    }
    const screen = container.querySelector<HTMLElement>('.xterm-screen')
    const { column, row } = pointToCell(screen, terminal, started.x, started.y)
    if (screen && openTappedLink(terminal, column, row)) {
      // Don't let a compatibility mouse click open it a second time.
      e.preventDefault()
      return
    }
    if (
      !deps.isReadOnly?.() &&
      isMouseTrackingActive(terminal) &&
      deps.isSgrMouse?.()
    )
      deps.sendMouseClick?.(column, row)
  }

  container.addEventListener('touchstart', handleTouchStart, {
    passive: true,
    capture: true,
  })
  container.addEventListener('touchmove', handleTouchMove, {
    passive: false,
    capture: true,
  })
  container.addEventListener('touchend', handleTouchEnd, {
    passive: false,
    capture: true,
  })
  container.addEventListener('touchcancel', resetTouch, {
    passive: true,
    capture: true,
  })

  return () => {
    container.removeEventListener('touchstart', handleTouchStart, {
      capture: true,
    })
    container.removeEventListener('touchmove', handleTouchMove, {
      capture: true,
    })
    container.removeEventListener('touchend', handleTouchEnd, {
      capture: true,
    })
    container.removeEventListener('touchcancel', resetTouch, {
      capture: true,
    })
  }
}
