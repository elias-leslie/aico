'use client'

import { clsx } from 'clsx'
import { GitBranch } from 'lucide-react'
import { useEffect, useState } from 'react'
import { type ChangeItem, fetchChanges } from '@/lib/api/changes'
import { sessionHostLabel } from '@/lib/machines'
import type { ActiveSession } from '@/lib/utils/slot'
import type { WorkbenchChangesScope } from '@/lib/workbench-dock'
import styles from './WhereChip.module.css'

const WIP_POLL_MS = 30_000

function trimSlash(path: string | null | undefined): string {
  return path ? path.replace(/\/+$/, '') : ''
}

/** Pick the WIP checkout item that best matches the active session. */
function pickSessionWipChange(
  items: readonly ChangeItem[],
  session: Pick<ActiveSession, 'projectId' | 'host' | 'workingDir'>,
): ChangeItem | null {
  const wip = items.filter(
    (item) =>
      item.kind === 'wip' &&
      (!session.projectId || item.project_id === session.projectId),
  )
  if (wip.length === 0) return null
  const dir = trimSlash(session.workingDir)
  if (dir) {
    const byPath = wip.find((item) => trimSlash(item.worktree_path) === dir)
    if (byPath) return byPath
  }
  if (session.host) {
    const byHost = wip.find((item) => item.host === session.host)
    if (byHost) return byHost
  }
  return wip[0] ?? null
}

/**
 * Read-only `where chip` for the slim session header: displays host, branch,
 * and `+N −M` dirty summary from `/api/changes?project=…&state=wip`.
 * Clicking opens Workbench -> Changes scoped to this checkout.
 * Never renders Commit/Push/Branch/Script action controls.
 */
export function WhereChip({
  session,
  isMobile = false,
  onOpenChanges,
}: {
  session: ActiveSession
  isMobile?: boolean
  onOpenChanges?: (scope: WorkbenchChangesScope) => void
}) {
  const [wip, setWip] = useState<ChangeItem | null>(null)
  const projectId = session.projectId
  const host = session.host ?? null
  const workingDir = session.workingDir ?? null

  useEffect(() => {
    if (!projectId || typeof globalThis.fetch !== 'function') {
      setWip(null)
      return
    }
    let alive = true
    let controller: AbortController | null = null

    const load = async () => {
      controller?.abort()
      controller = new AbortController()
      try {
        const response = await fetchChanges(
          {
            project: projectId,
            host: host || undefined,
            state: 'wip',
            limit: 20,
          },
          controller.signal,
        )
        if (!alive) return
        setWip(
          pickSessionWipChange(response.items, {
            projectId,
            host: host ?? undefined,
            workingDir,
          }),
        )
      } catch {
        // Offline, 403, or aborted: keep the host chip calm without raising noise.
      }
    }

    void load()
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load()
    }, WIP_POLL_MS)

    return () => {
      alive = false
      controller?.abort()
      window.clearInterval(timer)
    }
  }, [projectId, host, workingDir])

  // Ad-hoc local sessions with no project have no checkout context to show.
  if (!projectId && !host) return null

  const hostLabel = sessionHostLabel(host ?? wip?.host ?? null)
  const branch = wip?.branch ?? null
  const hasDiff = Boolean(wip && (wip.insertions > 0 || wip.deletions > 0))
  const labelText = [hostLabel, branch].filter(Boolean).join(' · ')
  const tip = onOpenChanges
    ? hasDiff && wip
      ? `${labelText} (+${wip.insertions} −${wip.deletions}) · open Changes in Workbench`
      : `${labelText} · open Changes in Workbench`
    : labelText

  const content = (
    <>
      {projectId && (
        <GitBranch
          className="h-3 w-3 flex-none"
          strokeWidth={1.8}
          aria-hidden="true"
        />
      )}
      <span className={styles.text}>{labelText}</span>
      {hasDiff && wip && (
        <span className={styles.stat} aria-hidden="true">
          <span>·</span>
          <span className={styles.add}>+{wip.insertions}</span>
          <span className={styles.del}>−{wip.deletions}</span>
        </span>
      )}
    </>
  )

  if (!projectId || !onOpenChanges) {
    return (
      <span
        data-testid="session-where-chip"
        className={clsx(styles.where, isMobile && styles.mobile)}
        title={tip}
      >
        {content}
      </span>
    )
  }

  return (
    <button
      type="button"
      data-testid="session-where-chip"
      className={clsx(styles.where, isMobile && styles.mobile)}
      title={tip}
      aria-label={tip}
      onClick={() =>
        onOpenChanges({
          project: projectId,
          host,
          branch,
        })
      }
    >
      {content}
    </button>
  )
}
