'use client'

import {
  ArrowLeftRight,
  Camera,
  Clock,
  Images,
  Link2,
  MoreHorizontal,
  Paperclip,
  Pencil,
  RefreshCw,
  RotateCcw,
  Search,
  Square,
  StickyNote,
  Type,
  UserPlus,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useClickOutside } from '@/lib/hooks/use-click-outside'
import {
  TERMINAL_FONT_SIZES,
  type TerminalFontSize,
} from '@/lib/hooks/use-terminal-settings'
import { CheckInPanel } from './CheckInPanel'
import { ConfirmationDialog } from './ConfirmationDialog'
import { type JoinTarget, SessionJoinPanel } from './collab/SessionJoinPanel'
import { MenuItemButton } from './MenuItemButton'

export interface PaneOverflowMenuProps {
  linkSessionId?: string | null
  joinSession?: JoinTarget
  publicHost?: string
  onChooseMode?: () => void
  isModeSwitching?: boolean
  onFind?: () => void
  onImages?: () => void
  onCapture?: () => void
  captureWaiting?: number
  onCloseSession?: () => void
  onRefresh?: () => void
  onReset?: () => void
  onUpload?: () => void
  /** Notes on this session's project: optional when not already in Workbench. */
  onNotes?: () => void
  onRename?: () => void
  /** The session "Check in later" sets check-ins on; hidden without it. */
  checkInSessionId?: string | null
  /** Set for a shell: it can't report back, so Check in later stays listed
   * but unavailable, with this as its tooltip. */
  checkInUnavailable?: string
  /** Text size, the one type setting; shown as a stepper when given. */
  fontSize?: TerminalFontSize
  onFontSizeChange?: (size: TerminalFontSize) => void
  isMobile?: boolean
}

const ICON = 'h-[18px] w-[18px]'

/**
 * The session menu in the session bar: upload, text size, the session's own
 * actions, and End session last.
 */
export function PaneOverflowMenu({
  linkSessionId,
  joinSession,
  publicHost,
  onChooseMode,
  isModeSwitching,
  onFind,
  onImages,
  onCapture,
  captureWaiting = 0,
  onCloseSession,
  onRefresh,
  onReset,
  onUpload,
  onNotes,
  onRename,
  checkInSessionId,
  checkInUnavailable,
  fontSize,
  onFontSizeChange,
  isMobile = false,
}: PaneOverflowMenuProps) {
  const [confirmReset, setConfirmReset] = useState(false)
  const [isOpen, setIsOpen] = useState(false)
  const [copied, setCopied] = useState<'ok' | 'manual' | null>(null)
  const sessionLink =
    linkSessionId && typeof window !== 'undefined'
      ? new URL(
          `/?session=${encodeURIComponent(linkSessionId)}`,
          publicHost ? `https://${publicHost}` : window.location.origin,
        ).href
      : null
  const copyLink = async () => {
    if (!sessionLink) return
    try {
      await navigator.clipboard.writeText(sessionLink)
      setCopied('ok')
    } catch {
      setCopied('manual')
    }
  }
  const [view, setView] = useState<'menu' | 'check-in' | 'join'>('menu')
  const menuRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)

  const closeMenu = useCallback(() => {
    setIsOpen(false)
    setCopied(null)
    setView('menu')
  }, [])
  const clickOutsideRefs = useMemo(() => [buttonRef, menuRef], [])
  useClickOutside(clickOutsideRefs, closeMenu, isOpen)

  useEffect(() => {
    if (!isOpen) return
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        closeMenu()
        buttonRef.current?.focus()
      }
    }
    document.addEventListener('keydown', handleEscape)
    return () => document.removeEventListener('keydown', handleEscape)
  }, [isOpen, closeMenu])

  const run = useCallback(
    (action?: () => void) => () => {
      action?.()
      closeMenu()
    },
    [closeMenu],
  )

  const sizeIndex =
    fontSize === undefined ? -1 : TERMINAL_FONT_SIZES.indexOf(fontSize)
  const stepSize = (step: number) => {
    const next = TERMINAL_FONT_SIZES[sizeIndex + step]
    if (next !== undefined) onFontSizeChange?.(next)
  }
  const hasSessionActions = !!(onRename || onReset || onRefresh)

  return (
    <div className="relative">
      <button
        ref={buttonRef}
        type="button"
        data-testid="pane-overflow-menu"
        onClick={() => (isOpen ? closeMenu() : setIsOpen(true))}
        className={isMobile ? 'lantern-icon-btn' : 'lantern-icon-btn compact'}
        title="Session menu"
        aria-label="Session menu"
        aria-haspopup="menu"
        aria-expanded={isOpen}
      >
        <MoreHorizontal className={ICON} strokeWidth={1.7} />
      </button>

      {onReset && confirmReset && (
        <ConfirmationDialog
          isOpen
          title="Reset this session?"
          message="This stops the current work and restarts the session everywhere it’s open. To refresh the screen without interrupting work, use Redraw."
          confirmText="Reset session"
          onCancel={() => setConfirmReset(false)}
          onConfirm={() => {
            setConfirmReset(false)
            onReset()
          }}
        />
      )}
      {isOpen && (
        <div
          ref={menuRef}
          role={view === 'join' ? 'dialog' : 'menu'}
          aria-label={view === 'join' ? 'Allow Join' : 'Session menu'}
          data-testid="pane-overflow-menu-items"
          className={`lantern-sheet lantern-enter absolute right-0 top-full z-50 mt-1.5 max-h-[calc(var(--terminal-viewport-height,100dvh)-4rem)] overflow-y-auto overscroll-contain rounded-xl p-1.5 ${view === 'join' ? 'w-[min(340px,calc(100vw-16px))]' : view === 'check-in' || isMobile ? 'w-[min(300px,calc(100vw-16px))]' : 'min-w-[232px]'}`}
        >
          {view === 'join' && joinSession ? (
            <SessionJoinPanel
              key={JSON.stringify([joinSession.id, joinSession.generation])}
              session={joinSession}
              onBack={() => setView('menu')}
            />
          ) : view === 'check-in' && checkInSessionId ? (
            <CheckInPanel
              sessionId={checkInSessionId}
              isMobile={isMobile}
              onBack={() => setView('menu')}
              onDone={closeMenu}
            />
          ) : (
            <>
              {onChooseMode && (
                <MenuItemButton
                  icon={<ArrowLeftRight className={ICON} strokeWidth={1.7} />}
                  label="Shell and agents"
                  onClick={run(() => {
                    buttonRef.current?.focus()
                    onChooseMode()
                  })}
                  isMobile
                  unavailable={isModeSwitching ? 'Switching…' : undefined}
                />
              )}
              {onFind && (
                <MenuItemButton
                  icon={<Search className={ICON} strokeWidth={1.7} />}
                  label="Find in output"
                  onClick={run(onFind)}
                  isMobile={isMobile}
                  title={isMobile ? 'Find in output' : 'Find in output · Alt+F'}
                />
              )}
              {onImages && (
                <MenuItemButton
                  icon={<Images className={ICON} strokeWidth={1.7} />}
                  label="Chat images"
                  onClick={run(onImages)}
                  isMobile={isMobile}
                />
              )}
              {sessionLink && (
                <>
                  <MenuItemButton
                    icon={<Link2 className={ICON} strokeWidth={1.7} />}
                    label={
                      copied === 'ok'
                        ? 'Session link copied'
                        : 'Copy session link'
                    }
                    title="Only people who already have access can open this link"
                    onClick={() => void copyLink()}
                    isMobile={isMobile}
                  />
                  {copied === 'manual' && (
                    <label className="block px-2 py-1 text-xs">
                      Select and copy this link
                      <input
                        aria-label="Session link"
                        className="block w-full"
                        value={sessionLink}
                        readOnly
                        onFocus={(e) => e.currentTarget.select()}
                      />
                    </label>
                  )}
                  {copied && (
                    <p role="status" className="px-2 pb-1 text-xs">
                      Only people with access can open it.
                    </p>
                  )}
                </>
              )}
              {joinSession && (
                <MenuItemButton
                  icon={<UserPlus className={ICON} strokeWidth={1.7} />}
                  label="Allow Join"
                  title="Choose who can type in this session or stop sharing"
                  onClick={() => setView('join')}
                  isMobile={isMobile}
                />
              )}
              {onNotes && (
                <MenuItemButton
                  icon={<StickyNote className={ICON} strokeWidth={1.7} />}
                  label="Notes"
                  onClick={run(onNotes)}
                  isMobile={isMobile}
                />
              )}
              {onCapture && (
                <MenuItemButton
                  icon={<Camera className={ICON} strokeWidth={1.7} />}
                  label={
                    captureWaiting > 0
                      ? `Capture (${captureWaiting} waiting)`
                      : 'Capture'
                  }
                  onClick={run(onCapture)}
                  isMobile={isMobile}
                  title="Capture: take a photo or send files"
                />
              )}
              {onUpload && (
                <MenuItemButton
                  icon={<Paperclip className={ICON} strokeWidth={1.7} />}
                  label="Upload a file"
                  onClick={run(onUpload)}
                  isMobile={isMobile}
                />
              )}
              {fontSize !== undefined && onFontSizeChange && (
                <div
                  role="group"
                  aria-label="Text size"
                  className="lantern-menu-item"
                  style={{ minHeight: isMobile ? 44 : 38 }}
                >
                  <Type className={ICON} strokeWidth={1.7} aria-hidden="true" />
                  Text size
                  <span className="ml-auto inline-flex items-center gap-0.5">
                    <button
                      type="button"
                      className="lantern-btn"
                      style={{ width: 30, height: 30, padding: 0 }}
                      aria-label="Smaller text"
                      disabled={sizeIndex <= 0}
                      onClick={() => stepSize(-1)}
                    >
                      −
                    </button>
                    <span
                      aria-live="polite"
                      className="w-[30px] text-center text-xs"
                      style={{
                        fontFamily: 'var(--font-mono)',
                        color: 'var(--mist)',
                      }}
                    >
                      {fontSize}
                    </span>
                    <button
                      type="button"
                      className="lantern-btn"
                      style={{ width: 30, height: 30, padding: 0 }}
                      aria-label="Larger text"
                      disabled={sizeIndex >= TERMINAL_FONT_SIZES.length - 1}
                      onClick={() => stepSize(1)}
                    >
                      +
                    </button>
                  </span>
                </div>
              )}
              {onRename && (
                <MenuItemButton
                  icon={<Pencil className={ICON} strokeWidth={1.7} />}
                  label="Rename"
                  onClick={run(onRename)}
                  isMobile={isMobile}
                  title="Rename this session"
                />
              )}
              {checkInSessionId && (
                <MenuItemButton
                  icon={<Clock className={ICON} strokeWidth={1.7} />}
                  label="Check in later"
                  onClick={() => setView('check-in')}
                  isMobile={isMobile}
                  title={
                    checkInUnavailable ??
                    'Have the agent report back at a time you pick'
                  }
                  unavailable={checkInUnavailable ? 'Agents only' : undefined}
                />
              )}
              {onReset && (
                <MenuItemButton
                  icon={<RotateCcw className={ICON} strokeWidth={1.7} />}
                  label="Reset session"
                  variant="danger"
                  onClick={run(() => {
                    buttonRef.current?.focus()
                    setConfirmReset(true)
                  })}
                  isMobile={isMobile}
                />
              )}
              {onRefresh && (
                <MenuItemButton
                  icon={<RefreshCw className={ICON} strokeWidth={1.7} />}
                  label="Redraw"
                  onClick={run(onRefresh)}
                  isMobile={isMobile}
                  title="Redraw this session's screen without restarting it"
                />
              )}
              {onCloseSession && (
                <>
                  {(onFind ||
                    onCapture ||
                    onUpload ||
                    onFontSizeChange ||
                    hasSessionActions) && (
                    <hr
                      className="mx-1.5 my-1 border-0 border-t"
                      style={{ borderColor: 'rgb(var(--glass-rgb) / 0.06)' }}
                    />
                  )}
                  <MenuItemButton
                    icon={<Square className={ICON} strokeWidth={1.7} />}
                    label="End session"
                    onClick={run(onCloseSession)}
                    isMobile={isMobile}
                    variant="danger"
                    title="End session: stop its process everywhere it is open."
                  />
                </>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}
