'use client'

import { clsx } from 'clsx'
import { MoreHorizontal } from 'lucide-react'
import {
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import styles from './RowActionMenu.module.css'

const SHEET_QUERY = '(max-width: 767px), (hover: none) and (pointer: coarse)'

/** Safe media-query check for phone/touch action sheet mode (tolerates jsdom without matchMedia). */
export function useIsActionSheet(): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(SHEET_QUERY).matches
      : false,
  )
  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      typeof window.matchMedia !== 'function'
    )
      return
    const media = window.matchMedia(SHEET_QUERY)
    setMatches(media.matches)
    const onChange = (event: MediaQueryListEvent) => setMatches(event.matches)
    media.addEventListener('change', onChange)
    return () => media.removeEventListener('change', onChange)
  }, [])
  return matches
}

/** Touch long-press duration matching TouchTips so long-press opens the action sheet cleanly. */
const LONG_PRESS_MS = 450
const MOVE_CANCEL_PX = 10
const VIEWPORT_MARGIN = 8

export type MenuAnchor =
  | { kind: 'point'; x: number; y: number }
  | { kind: 'element'; element: HTMLElement }

export interface RowActionItem {
  id: string
  label: string
  icon?: ReactNode
  onSelect: () => void
  /** Destructive action: tinted with --ember only. */
  danger?: boolean
  disabled?: boolean
  unavailable?: string
  title?: string
  dividerBefore?: boolean
  /** Keep the menu open after running onSelect (e.g. entering a subview). */
  keepOpen?: boolean
}

/**
 * Shared trigger hook for interactive rows:
 * - Desktop right-click opens the floating context menu at the cursor.
 * - Touch long-press (450ms) opens the bottom action sheet without firing a click.
 * - Sets data-no-touch-tip and data-action-menu so TouchTips and Android's link menu never clash.
 */
export function useRowActionTrigger(
  onOpen: (anchor: MenuAnchor) => void,
  enabled = true,
) {
  const timerRef = useRef<number | undefined>(undefined)
  const startRef = useRef<{ x: number; y: number; target: HTMLElement } | null>(
    null,
  )
  const suppressClickRef = useRef(false)

  const clearHold = useCallback(() => {
    window.clearTimeout(timerRef.current)
    timerRef.current = undefined
    startRef.current = null
  }, [])

  useEffect(() => clearHold, [clearHold])

  const onContextMenu = useCallback(
    (event: MouseEvent<HTMLElement>) => {
      if (!enabled) return
      event.preventDefault()
      event.stopPropagation()
      // On touch devices, a long-press already opened the sheet via pointer timer.
      if (suppressClickRef.current) return
      if (startRef.current) {
        // Some phones dispatch contextmenu before the hold timer fires.
        clearHold()
        suppressClickRef.current = true
      }
      onOpen({ kind: 'point', x: event.clientX, y: event.clientY })
    },
    [clearHold, enabled, onOpen],
  )

  const onPointerDown = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      clearHold()
      // Suppression belongs to the gesture. The finger may stay down for
      // any length of time, and a browser may omit the release click.
      suppressClickRef.current = false
      if (!enabled || event.pointerType !== 'touch') return
      const target = event.currentTarget
      startRef.current = { x: event.clientX, y: event.clientY, target }
      timerRef.current = window.setTimeout(() => {
        const origin = startRef.current
        startRef.current = null
        timerRef.current = undefined
        if (!origin) return
        suppressClickRef.current = true
        onOpen({ kind: 'element', element: origin.target })
      }, LONG_PRESS_MS)
    },
    [clearHold, enabled, onOpen],
  )

  const onPointerMove = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      const origin = startRef.current
      if (!origin) return
      if (
        Math.hypot(event.clientX - origin.x, event.clientY - origin.y) >
        MOVE_CANCEL_PX
      ) {
        clearHold()
      }
    },
    [clearHold],
  )

  const onClickCapture = useCallback((event: MouseEvent<HTMLElement>) => {
    if (!suppressClickRef.current) return
    suppressClickRef.current = false
    event.preventDefault()
    event.stopPropagation()
  }, [])

  return {
    onContextMenu,
    onPointerDown,
    onPointerMove,
    onPointerUp: clearHold,
    onPointerCancel: clearHold,
    onKeyDownCapture: () => {
      suppressClickRef.current = false
    },
    onClickCapture,
    'data-no-touch-tip': '',
    'data-action-menu': '',
  } as const
}

/** Explicit ⋯ trigger button (accessible with keyboard, mouse, and 44px touch target on phone). */
export function RowActionButton({
  label,
  expanded,
  className,
  onOpen,
}: {
  label: string
  expanded: boolean
  className?: string
  onOpen: (anchor: MenuAnchor) => void
}) {
  return (
    <button
      type="button"
      className={clsx(styles.moreBtn, className)}
      aria-label={label}
      title={label}
      aria-haspopup="menu"
      aria-expanded={expanded}
      data-no-touch-tip=""
      data-action-menu=""
      onClick={(event) => {
        event.preventDefault()
        event.stopPropagation()
        onOpen({ kind: 'element', element: event.currentTarget })
      }}
    >
      <MoreHorizontal
        className="h-4 w-4"
        strokeWidth={1.7}
        aria-hidden="true"
      />
    </button>
  )
}

/**
 * Shared floating context menu (desktop) and bottom action sheet (phone).
 * Portals to document.body so scrollable sidebars never clip it.
 */
export function RowActionMenu({
  open,
  anchor,
  label,
  title,
  items,
  feedback,
  subview,
  tooltipId,
  onClose,
}: {
  open: boolean
  anchor: MenuAnchor | null
  label: string
  title?: string
  items: readonly RowActionItem[]
  feedback?: string
  /** Optional inline subview (e.g. Check in later panel) shown in place of items. */
  subview?: ReactNode
  /** A passive preview beside the row. Keep keyboard focus on the trigger. */
  tooltipId?: string
  onClose: () => void
}) {
  const isSheet = useIsActionSheet()
  const menuRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<CSSProperties | undefined>()

  useLayoutEffect(() => {
    if (!open || isSheet || !anchor) {
      setPos(undefined)
      return
    }
    const el = menuRef.current
    if (!el) return
    const position = () => {
      const width = el.offsetWidth || 210
      const height = el.offsetHeight || 200
      const vw = window.innerWidth
      const vh = window.innerHeight
      let x: number
      let y: number
      if (anchor.kind === 'point') {
        x = anchor.x
        y = anchor.y
      } else {
        const rect = anchor.element.getBoundingClientRect()
        x = rect.right - width
        y = rect.bottom + 4
        if (y + height > vh - VIEWPORT_MARGIN) y = rect.top - height - 4
        if (tooltipId && rect.right + width + VIEWPORT_MARGIN <= vw) {
          x = rect.right
          y =
            rect.bottom + height < vh - VIEWPORT_MARGIN
              ? rect.bottom
              : rect.top - height
        }
      }
      const left = Math.max(
        VIEWPORT_MARGIN,
        Math.min(x, vw - width - VIEWPORT_MARGIN),
      )
      const top = Math.max(
        VIEWPORT_MARGIN,
        Math.min(y, vh - height - VIEWPORT_MARGIN),
      )
      setPos({ left, top })
    }
    position()
    // The sharing panel changes size after loading people and after each action.
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(position)
    observer.observe(el)
    return () => observer.disconnect()
  }, [open, isSheet, anchor, tooltipId])

  useEffect(() => {
    if (!open) return
    const first = menuRef.current?.querySelector<HTMLElement>(
      '[role="menuitem"]:not([disabled]), button:not([disabled])',
    )
    if (!tooltipId) first?.focus()

    const onDown = (event: globalThis.MouseEvent | globalThis.TouchEvent) => {
      const target = event.target as Node | null
      if (menuRef.current && target && !menuRef.current.contains(target)) {
        onClose()
      }
    }
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }
    }
    const onScroll = (event: Event) => {
      if (
        !isSheet &&
        event.target instanceof Node &&
        menuRef.current &&
        !menuRef.current.contains(event.target)
      ) {
        onClose()
      }
    }
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('scroll', onScroll, true)
    // The phone sheet follows the viewport when a keyboard opens. A
    // pointer-anchored desktop menu loses its anchor on resize.
    if (!isSheet) window.addEventListener('resize', onClose)
    return () => {
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onClose)
    }
  }, [open, isSheet, onClose, tooltipId])

  if (!open || typeof document === 'undefined') return null

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key]
    if (!step) return
    const list = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>(
        '[role="menuitem"]:not([disabled])',
      ) ?? [],
    )
    if (list.length === 0) return
    event.preventDefault()
    const current = list.indexOf(document.activeElement as HTMLElement)
    list[(current + step + list.length) % list.length]?.focus()
  }

  return createPortal(
    <>
      {isSheet && (
        <div
          className={styles.scrim}
          aria-hidden="true"
          onClick={(event) => {
            event.stopPropagation()
            onClose()
          }}
        />
      )}
      {/* biome-ignore lint/a11y/noNoninteractiveElementInteractions: menu keyboard navigation */}
      <div
        ref={menuRef}
        id={tooltipId}
        role={tooltipId ? 'tooltip' : subview ? 'dialog' : 'menu'}
        aria-label={tooltipId ? undefined : label}
        data-testid="row-action-menu"
        className={clsx(
          'lantern-sheet',
          isSheet
            ? `lantern-rise ${styles.sheet}`
            : `lantern-enter ${styles.popover}`,
        )}
        style={isSheet ? undefined : pos}
        onKeyDown={subview ? undefined : onMenuKeyDown}
        onClick={(event) => event.stopPropagation()}
      >
        {subview ? (
          subview
        ) : (
          <>
            {title && <div className={styles.head}>{title}</div>}
            {items.map((item) => (
              <div key={item.id}>
                {item.dividerBefore && <hr className={styles.divider} />}
                <button
                  type="button"
                  role="menuitem"
                  className={clsx(styles.item, item.danger && styles.danger)}
                  disabled={item.disabled || Boolean(item.unavailable)}
                  title={item.title}
                  onClick={() => {
                    if (item.disabled || item.unavailable) return
                    item.onSelect()
                    if (!item.keepOpen) onClose()
                  }}
                >
                  {item.icon}
                  <span>{item.label}</span>
                  {item.unavailable && (
                    <span className={styles.unavailable}>
                      {item.unavailable}
                    </span>
                  )}
                </button>
              </div>
            ))}
            {feedback && (
              <div className={styles.feedback} role="status">
                {feedback}
              </div>
            )}
          </>
        )}
      </div>
    </>,
    document.body,
  )
}
