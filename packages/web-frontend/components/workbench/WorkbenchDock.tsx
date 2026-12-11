'use client'

import { clsx } from 'clsx'
import { ChevronLeft, ChevronRight, ExternalLink, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ChangesView } from '@/components/changes/ChangesView'
import { useFrame } from '@/components/frame/FrameContext'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import type { TerminalFontSize } from '@/lib/hooks/use-terminal-settings'
import type { ActiveSession } from '@/lib/utils/slot'
import {
  groupedWorkbenchTabs,
  openWorkbench,
  type WorkbenchTab,
} from '@/lib/workbench'
import {
  clampDockWidth,
  closeDockedWorkbench,
  notifyWorkbenchDockOpen,
  setDockedWorkbenchTab,
  setDockedWorkbenchWidth,
  useWorkbenchDock,
  WORKBENCH_DEFAULT_WIDTH,
  WORKBENCH_MAX_WIDTH,
  WORKBENCH_MIN_WIDTH,
  workbenchSessionKey,
} from '@/lib/workbench-dock'
import { DockedDesignsTab } from './DockedDesignsTab'
import { DockedNotesTab } from './DockedNotesTab'
import { DockedFilesTab } from './FilesTab'
import { PreviewTab } from './PreviewTab'
import { ShellTab } from './ShellTab'
import { TAB_VIEWS } from './tab-views'
import styles from './WorkbenchDock.module.css'

const KEY_STEP = 40

export interface WorkbenchDockProps {
  session: ActiveSession | null
  allSessions?: readonly ActiveSession[]
  fontSize?: TerminalFontSize
  /** True while a Full-tier page covers the session and dock underneath. */
  inert?: boolean
  onInsertPath?: (path: string) => void
  onSwitchMainMode?: (mode: string) => void
}

/**
 * Resizable right-side docked Workbench beside the active session on desktop.
 * Session-scoped tabs (`Files · Changes · Preview · Shell`) are separated by a thin
 * vertical divider from global tabs (`Designs · Notes`). Collaborators see
 * `Changes · Preview · Designs`.
 */
export function WorkbenchDock({
  session,
  allSessions = [],
  fontSize = 14,
  inert = false,
  onInsertPath,
  onSwitchMainMode,
}: WorkbenchDockProps) {
  const frame = useFrame()
  const { isCollaborator, permissions } = useAuthSession()
  const viewChanges = !isCollaborator || permissions?.viewChanges === true
  const sessionKey = workbenchSessionKey(session)
  const dock = useWorkbenchDock(sessionKey, {
    isCollaborator,
    viewChanges,
    isPhone: false,
  })
  const { session: sessionTabs, global: globalTabs } = groupedWorkbenchTabs({
    isCollaborator,
    viewChanges,
    isPhone: false,
  })
  const hasTabs = sessionTabs.length > 0 || globalTabs.length > 0

  const rootRef = useRef<HTMLElement>(null)
  const tabListRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{
    x: number
    start: number
    container: number
  } | null>(null)
  const lastDragWidth = useRef(0)
  const [dragWidth, setDragWidth] = useState<number | null>(null)
  const [popupBlocked, setPopupBlocked] = useState(false)
  const [tabOverflow, setTabOverflow] = useState({ left: false, right: false })

  // If a session restores with the dock open on a <1600px viewport, fold Panel -> Rail once.
  const visible = dock.open && hasTabs
  const shownWidth = dragWidth ?? dock.width

  const updateTabOverflow = useCallback(() => {
    const el = tabListRef.current
    if (!el) {
      setTabOverflow((prev) =>
        prev.left || prev.right ? { left: false, right: false } : prev,
      )
      return
    }
    const left = el.scrollLeft > 2
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2
    setTabOverflow((prev) =>
      prev.left === left && prev.right === right ? prev : { left, right },
    )
  }, [])

  useEffect(() => {
    if (!visible) return
    notifyWorkbenchDockOpen()
  }, [visible])

  // Clear pop-up notice when hiding the dock.
  useEffect(() => {
    if (!visible) setPopupBlocked(false)
  }, [visible])

  // Keep horizontal scroll cues synced as the dock resizes or tabs change.
  const tabCount = sessionTabs.length + globalTabs.length
  useEffect(() => {
    if (!visible || shownWidth <= 0 || tabCount === 0) return
    updateTabOverflow()
    const el = tabListRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(updateTabOverflow)
    observer.observe(el)
    return () => observer.disconnect()
  }, [visible, shownWidth, tabCount, updateTabOverflow])

  // Keep the selected tab visible when switching tabs in a narrowed dock.
  useEffect(() => {
    if (!visible) return
    const active = tabListRef.current?.querySelector<HTMLElement>(
      `#workbench-dock-tab-${dock.tab}`,
    )
    if (typeof active?.scrollIntoView === 'function') {
      active.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
    updateTabOverflow()
  }, [visible, dock.tab, updateTabOverflow])

  if (!visible) return null

  const containerWidth = () =>
    rootRef.current?.parentElement?.getBoundingClientRect().width ||
    (typeof window !== 'undefined' ? window.innerWidth : 1440)

  const scrollTabs = (delta: number) => {
    const el = tabListRef.current
    if (!el) return
    if (typeof el.scrollBy === 'function') {
      el.scrollBy({ left: delta, behavior: 'smooth' })
    } else {
      el.scrollLeft += delta
    }
    updateTabOverflow()
  }
  const shellCompanion =
    session && session.mode !== 'shell'
      ? session.companions.find((companion) => companion.mode === 'shell')
      : undefined

  const requested = dock.changesScope
  const checkout =
    requested &&
    requested.project === session?.projectId &&
    requested.workingDir === session?.workingDir &&
    requested.sessionHost === (session?.host ?? null)
      ? requested
      : null
  const handlePopOut = () => {
    const params: Record<string, string | null | undefined> = {
      project: session?.projectId ?? null,
      session: session?.sessionId ?? null,
      host: checkout?.host ?? session?.host ?? null,
      branch: checkout?.branch ?? null,
      shell: dock.tab === 'shell' ? shellCompanion?.sessionId : null,
    }
    if (openWorkbench(dock.tab, params)) {
      setPopupBlocked(false)
      closeDockedWorkbench(sessionKey)
    } else {
      setPopupBlocked(true)
    }
  }

  const sessionName = (prefix: string) => {
    const match = allSessions.find((candidate) =>
      candidate.sessionId?.startsWith(prefix),
    )
    return match ? match.title : null
  }

  const renderTabButton = (entry: { id: WorkbenchTab; label: string }) => {
    const Icon = TAB_VIEWS[entry.id].icon
    const active = dock.tab === entry.id
    return (
      <button
        key={entry.id}
        type="button"
        role="tab"
        id={`workbench-dock-tab-${entry.id}`}
        aria-selected={active}
        aria-controls="workbench-dock-panel"
        data-testid={`workbench-dock-tab-${entry.id}`}
        className={styles.tab}
        onClick={() => {
          setPopupBlocked(false)
          setDockedWorkbenchTab(sessionKey, entry.id, {
            isCollaborator,
            viewChanges,
            isPhone: false,
          })
        }}
      >
        <Icon className={clsx('h-3 w-3', styles.tabIcon)} strokeWidth={1.7} />
        {entry.label}
      </button>
    )
  }

  const renderBody = () => {
    switch (dock.tab) {
      case 'files':
        return (
          <DockedFilesTab
            session={session}
            request={dock.filesRequest}
            requestNonce={dock.filesRequestNonce}
            onInsertPath={onInsertPath}
            sessionName={sessionName}
          />
        )
      case 'changes':
        return (
          <ChangesView
            scopeProject={checkout?.project ?? session?.projectId ?? ''}
            scopeHost={checkout?.host ?? session?.host ?? ''}
            scopeBranch={checkout?.branch ?? ''}
            showAllChangesLink
            onOpenAllChanges={frame ? (href) => frame.open(href) : undefined}
          />
        )
      case 'preview':
        return (
          <PreviewTab
            projectId={session?.projectId ?? null}
            preferredHost={session?.host ?? null}
            isPhone={false}
          />
        )
      case 'shell':
        return (
          <ShellTab
            session={session}
            fontSize={fontSize}
            focusNonce={dock.shellFocusNonce}
            onSwitchMainMode={onSwitchMainMode}
          />
        )
      case 'designs':
        return <DockedDesignsTab preferProject={session?.projectId ?? null} />
      case 'notes':
        return <DockedNotesTab defaultProject={session?.projectId ?? null} />
    }
  }

  return (
    <aside
      ref={rootRef}
      aria-label="Workbench"
      data-testid="workbench-dock"
      data-tab={dock.tab}
      inert={inert}
      className={clsx(styles.dock, dragWidth !== null && styles.dragging)}
      style={{ width: shownWidth }}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize Workbench"
        aria-valuenow={shownWidth}
        aria-valuemin={WORKBENCH_MIN_WIDTH}
        aria-valuemax={WORKBENCH_MAX_WIDTH}
        tabIndex={0}
        title="Drag to resize Workbench; double-click to reset width"
        className={styles.handle}
        data-testid="workbench-dock-handle"
        onPointerDown={(event) => {
          if (event.button !== 0) return
          event.preventDefault()
          event.currentTarget.setPointerCapture?.(event.pointerId)
          const start =
            rootRef.current?.getBoundingClientRect().width || dock.width
          const total = containerWidth()
          dragRef.current = { x: event.clientX, start, container: total }
          lastDragWidth.current = start
        }}
        onPointerMove={(event) => {
          const drag = dragRef.current
          if (!drag) return
          // Left edge of a right-side dock: moving left widens, moving right narrows.
          const next = clampDockWidth(
            drag.start + (drag.x - event.clientX),
            drag.container,
          )
          lastDragWidth.current = next
          setDragWidth(next)
        }}
        onPointerUp={() => {
          const drag = dragRef.current
          dragRef.current = null
          setDragWidth(null)
          if (drag && lastDragWidth.current !== drag.start) {
            setDockedWorkbenchWidth(
              sessionKey,
              lastDragWidth.current,
              drag.container,
            )
          }
        }}
        onPointerCancel={() => {
          dragRef.current = null
          setDragWidth(null)
        }}
        onDoubleClick={() =>
          setDockedWorkbenchWidth(
            sessionKey,
            WORKBENCH_DEFAULT_WIDTH,
            containerWidth(),
          )
        }
        onKeyDown={(event) => {
          const total = containerWidth()
          if (event.key === 'ArrowLeft') {
            setDockedWorkbenchWidth(sessionKey, dock.width + KEY_STEP, total)
          } else if (event.key === 'ArrowRight') {
            setDockedWorkbenchWidth(sessionKey, dock.width - KEY_STEP, total)
          } else if (event.key === 'Home') {
            setDockedWorkbenchWidth(sessionKey, WORKBENCH_MIN_WIDTH, total)
          } else if (event.key === 'End') {
            setDockedWorkbenchWidth(sessionKey, WORKBENCH_MAX_WIDTH, total)
          } else {
            return
          }
          event.preventDefault()
        }}
      >
        <span className={styles.grip} aria-hidden="true" />
      </div>

      <div className={styles.tabBar}>
        <div className={styles.tabTrack}>
          {tabOverflow.left && (
            <button
              type="button"
              className={clsx(styles.scrollCue, styles.scrollCueLeft)}
              aria-label="Scroll tabs left"
              title="Scroll tabs left"
              data-testid="workbench-tabs-scroll-left"
              onClick={() => scrollTabs(-140)}
            >
              <ChevronLeft
                className="h-3.5 w-3.5"
                strokeWidth={1.8}
                aria-hidden="true"
              />
            </button>
          )}
          <div
            ref={tabListRef}
            role="tablist"
            aria-label="Workbench"
            className={styles.tabList}
            onScroll={updateTabOverflow}
          >
            <span className="contents" data-workbench-group="session">
              {sessionTabs.map(renderTabButton)}
            </span>
            {sessionTabs.length > 0 && globalTabs.length > 0 && (
              <span
                className={styles.vsep}
                aria-hidden="true"
                data-testid="workbench-group-divider"
              />
            )}
            <span className="contents" data-workbench-group="global">
              {globalTabs.map(renderTabButton)}
            </span>
          </div>
          {tabOverflow.right && (
            <button
              type="button"
              className={clsx(styles.scrollCue, styles.scrollCueRight)}
              aria-label="Scroll tabs right"
              title="Scroll tabs right"
              data-testid="workbench-tabs-scroll-right"
              onClick={() => scrollTabs(140)}
            >
              <ChevronRight
                className="h-3.5 w-3.5"
                strokeWidth={1.8}
                aria-hidden="true"
              />
            </button>
          )}
        </div>

        {popupBlocked && (
          <span role="alert" className={styles.blocked}>
            Pop-up blocked
          </span>
        )}

        <div className={styles.actions}>
          <button
            type="button"
            className="lantern-icon-btn compact"
            aria-label="Pop out Workbench"
            title="Pop out Workbench"
            data-testid="workbench-dock-popout"
            onClick={handlePopOut}
          >
            <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.7} />
          </button>
          <button
            type="button"
            className="lantern-icon-btn compact"
            aria-label="Hide Workbench"
            title="Hide Workbench"
            data-testid="workbench-dock-close"
            onClick={() => closeDockedWorkbench(sessionKey)}
          >
            <X className="h-3.5 w-3.5" strokeWidth={1.7} />
          </button>
        </div>
      </div>

      <div
        role="tabpanel"
        id="workbench-dock-panel"
        aria-labelledby={`workbench-dock-tab-${dock.tab}`}
        className={styles.body}
      >
        {renderBody()}
      </div>
    </aside>
  )
}
