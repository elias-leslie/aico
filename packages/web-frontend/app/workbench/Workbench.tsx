'use client'

import { ArrowLeft, ExternalLink } from 'lucide-react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { Suspense, useState } from 'react'
import { TAB_VIEWS } from '@/components/workbench/tab-views'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import { useMediaQuery } from '@/lib/hooks/use-media-query'
import { useVisualViewportHeight } from '@/lib/hooks/use-visual-viewport-height'
import {
  groupedWorkbenchTabs,
  inWorkbenchWindow,
  openWorkbench,
  readTab,
  resolveWorkbenchTab,
  splitOff,
  tabLabel,
  useHoldSplit,
  useSoloTab,
  useSplitTabs,
  visibleWorkbenchTabs,
  WORKBENCH_TITLE,
  type WorkbenchTab,
  workbenchHref,
} from '@/lib/workbench'
import { workbenchSession } from '@/lib/workbench-tabs'

const SPLIT_LABEL = 'Open in new window'

/**
 * Full-screen / popped-out Workbench:
 * - On phone (<560px or coarse pointer), shows full-screen Workbench with a
 *   back-to-session button and hides the Shell tab (ModeToggle covers it).
 * - On desktop pop-out windows, supports splitting individual tabs into their own windows.
 * - Session-scoped tabs (`Files · Changes · Preview · Shell`) are separated by a vertical
 *   divider from global tabs (`Designs · Notes`); collaborators see `Changes · Preview · Designs`.
 */
function Workbench() {
  useVisualViewportHeight()
  const router = useRouter()
  const params = useSearchParams()
  const { isCollaborator, permissions } = useAuthSession()
  const viewChanges = !isCollaborator || permissions?.viewChanges === true
  const solo = useSoloTab()
  const split = useSplitTabs()
  const desktop = useMediaQuery('(pointer: fine)')
  const narrowPhone = useMediaQuery('(max-width: 559px)')
  const [blocked, setBlocked] = useState(false)
  useHoldSplit(solo)

  // In a window of the Workbench's own there is no session to go back to, and it is desktop even when narrow.
  const own = inWorkbenchWindow()
  const isPhone = !own && (!desktop || narrowPhone)
  const filter = { isCollaborator, viewChanges, isPhone }

  const visible = visibleWorkbenchTabs(filter)
  const grouped = groupedWorkbenchTabs(filter)
  const wanted = readTab(params.get('tab'))
  const soloAllowed =
    solo && visible.some((entry) => entry.id === solo) ? solo : null
  const tab: WorkbenchTab = soloAllowed ?? resolveWorkbenchTab(wanted, filter)

  const sessionTabs = soloAllowed
    ? grouped.session.filter((entry) => entry.id === soloAllowed)
    : grouped.session
  const globalTabs = soloAllowed
    ? grouped.global.filter((entry) => entry.id === soloAllowed)
    : grouped.global

  const apart = !soloAllowed && split.includes(tab)
  const { Content } = TAB_VIEWS[tab]

  const keepParams = {
    project: params.get('project'),
    ...workbenchSession(params),
  }
  const sessionParam = keepParams.session
  const backHref = sessionParam
    ? `/?session=${encodeURIComponent(sessionParam)}`
    : '/'
  const backLabel = sessionParam ? 'Back to session' : 'Back to sessions'

  const goTo = (next: WorkbenchTab) =>
    router.replace(workbenchHref(next, keepParams))

  const moveOut = (from: WorkbenchTab) => {
    if (!splitOff(from, from === tab ? params : keepParams)) {
      setBlocked(true)
      return
    }
    setBlocked(false)
    if (from === tab) TAB_VIEWS[from].onSplit?.(params)
    // The tab left stays shown until its window has said it is there; then move to one that is here.
    const rest = visible.find(
      (entry) => entry.id !== from && !split.includes(entry.id),
    )
    if (from === tab && rest) goTo(rest.id)
  }

  const renderTab = (entry: { id: WorkbenchTab; label: string }) => {
    const Icon = TAB_VIEWS[entry.id].icon
    const active = entry.id === tab
    const apartTab = !soloAllowed && split.includes(entry.id)
    return (
      <div
        key={entry.id}
        className={
          isPhone ? 'flex min-w-11 flex-1' : 'flex flex-none items-center'
        }
      >
        <button
          type="button"
          role="tab"
          id={`workbench-tab-${entry.id}`}
          aria-selected={active}
          aria-controls="workbench-panel"
          data-testid={`workbench-tab-${entry.id}`}
          className="lantern-btn ghost"
          style={{
            height: isPhone ? 44 : 34,
            padding: isPhone ? '0 1px' : '0 10px',
            ...(isPhone && {
              width: '100%',
              flexDirection: 'column',
              gap: 3,
              fontSize: 'clamp(11px, 3.2vw, 12px)',
            }),
            color: active ? 'var(--lantern)' : undefined,
            boxShadow: active ? 'inset 0 -2px 0 var(--lantern)' : undefined,
            borderRadius: 0,
          }}
          onClick={() => goTo(entry.id)}
        >
          <Icon className="h-4 w-4" strokeWidth={1.7} />
          {entry.label}
        </button>
        {desktop && !isPhone && !soloAllowed && !apartTab && (
          <button
            type="button"
            className="lantern-icon-btn compact"
            aria-label={`${SPLIT_LABEL}: ${entry.label}`}
            title={`${SPLIT_LABEL}: ${entry.label}`}
            data-testid={`workbench-split-${entry.id}`}
            onClick={() => moveOut(entry.id)}
          >
            <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.7} />
          </button>
        )}
      </div>
    )
  }

  return (
    <div
      className="flex h-full min-h-0 flex-col"
      style={{ color: 'var(--bone)' }}
    >
      <h1 className="sr-only">{WORKBENCH_TITLE}</h1>
      <div
        className="flex flex-none items-center gap-1 px-2 pt-2 pb-1"
        style={{ borderBottom: '1px solid rgb(var(--glass-rgb) / 0.06)' }}
      >
        {!own && (
          <Link
            href={backHref}
            className="lantern-icon-btn"
            aria-label={backLabel}
            title={backLabel}
            data-testid="workbench-back"
          >
            <ArrowLeft className="h-[18px] w-[18px]" strokeWidth={1.7} />
          </Link>
        )}
        <div
          role="tablist"
          aria-label="Workbench"
          className={`flex min-w-0 flex-1 items-center overflow-x-auto ${isPhone ? '' : 'gap-1'}`}
        >
          {sessionTabs.map(renderTab)}
          {sessionTabs.length > 0 && globalTabs.length > 0 && (
            <span
              aria-hidden="true"
              data-testid="workbench-group-divider"
              className={`h-[18px] w-px flex-none ${isPhone ? '' : 'mx-1'}`}
              style={{ backgroundColor: 'rgb(var(--glass-rgb) / 0.12)' }}
            />
          )}
          {globalTabs.map(renderTab)}
        </div>
        {blocked && (
          <span
            role="alert"
            className="text-[12px]"
            style={{ color: 'var(--beacon)' }}
          >
            Pop-up blocked
          </span>
        )}
      </div>
      <div
        role="tabpanel"
        id="workbench-panel"
        aria-labelledby={`workbench-tab-${tab}`}
        className={`flex min-h-0 flex-1 flex-col ${tab === 'files' ? 'overflow-y-auto' : ''}`}
      >
        {apart ? (
          <div className="files-state" data-testid="workbench-apart">
            <p>{tabLabel(tab)} is open in its own window.</p>
            <button
              type="button"
              className="lantern-btn mt-2"
              onClick={() => openWorkbench(tab, params)}
            >
              Show {tabLabel(tab)}
            </button>
          </div>
        ) : (
          <Content key={tab} />
        )}
      </div>
    </div>
  )
}

/** The page body: tabs over the tab's view. */
export function WorkbenchScreen() {
  return (
    <div
      className="h-dvh"
      style={{
        backgroundColor: 'var(--term-bg-deep)',
        height: 'var(--terminal-viewport-height, 100dvh)',
        padding:
          'env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)',
      }}
    >
      <Suspense fallback={null}>
        <Workbench />
      </Suspense>
    </div>
  )
}
