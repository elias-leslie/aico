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

function matchCheckout(
  items: readonly ChangeItem[],
  project: string,
  host: string | undefined,
  folder: string | null,
) {
  const dir = trimSlash(folder)
  if (!host || !dir) return null
  const matches = items.filter(
    (item) =>
      item.kind === 'wip' &&
      item.project_id === project &&
      item.host === host &&
      trimSlash(item.worktree_path) === dir,
  )
  return matches.length === 1 ? matches[0] : null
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
  viewChanges = true,
  onOpenChanges,
}: {
  session: ActiveSession
  isMobile?: boolean
  viewChanges?: boolean
  onOpenChanges?: (scope: WorkbenchChangesScope) => void
}) {
  const [result, setResult] = useState<{
    key: string
    host?: string
    item: ChangeItem | null
  } | null>(null)
  const projectId = session.projectId
  const host = session.host ?? null
  const workingDir = session.workingDir ?? null

  const key = JSON.stringify([
    session.sessionId,
    projectId,
    host,
    workingDir,
    viewChanges,
  ])
  const current = result?.key === key ? result : null
  const wip = current?.item
  useEffect(() => {
    setResult(null)
    if (!viewChanges || !projectId || typeof globalThis.fetch !== 'function') {
      return
    }
    let alive = true
    let controller: AbortController | null = null

    const load = async () => {
      controller?.abort()
      controller = new AbortController()
      const { signal } = controller
      try {
        const response = await fetchChanges(
          {
            project: projectId,
            host: host || undefined,
            state: 'wip',
            limit: 20,
          },
          signal,
        )
        if (!alive || signal.aborted) return
        const machine = host || response.localHost
        setResult({
          key,
          host: machine,
          item: matchCheckout(response.items, projectId, machine, workingDir),
        })
      } catch {
        if (alive && !signal.aborted) setResult(null)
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
  }, [projectId, host, workingDir, key, viewChanges])

  // Ad-hoc local sessions with no project have no checkout context to show.
  if (!projectId && !host) return null

  const hostLabel = sessionHostLabel(host ?? current?.host ?? null)
  const branch = wip?.branch ?? null
  const hasDiff = Boolean(wip && (wip.insertions > 0 || wip.deletions > 0))
  const labelText = branch ? `${hostLabel} · ${branch}` : `On ${hostLabel}`
  const tip = [
    `Runs on ${hostLabel}.`,
    branch && `Branch ${branch}.`,
    wip && `${wip.insertions} lines added, ${wip.deletions} removed.`,
    onOpenChanges &&
      (branch ? 'Open Changes.' : 'Open Changes. Choose branch.'),
  ]
    .filter(Boolean)
    .join(' ')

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
          host: host ?? current?.host ?? null,
          branch,
        })
      }
    >
      {content}
    </button>
  )
}
