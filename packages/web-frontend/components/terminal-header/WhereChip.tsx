'use client'

import { clsx } from 'clsx'
import { GitBranch } from 'lucide-react'
import { useEffect, useState } from 'react'
import { type CheckoutSummary, fetchCheckoutSummary } from '@/lib/api/changes'
import { sessionHostLabel } from '@/lib/machines'
import type { ActiveSession } from '@/lib/utils/slot'
import type { WorkbenchChangesScope } from '@/lib/workbench-dock'
import styles from './WhereChip.module.css'

const WIP_POLL_MS = 30_000

/** Opens Workbench Changes at the session’s exact checkout when known. */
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
    item: CheckoutSummary | null
  } | null>(null)
  const projectId = session.projectId
  const host = session.host ?? null
  const workingDir = session.workingDir?.replace(/\/+$/, '') ?? ''
  const canRead =
    viewChanges && (!session.hostState || session.hostState === 'connected')

  const key = JSON.stringify([projectId, host, workingDir, canRead])
  const checkout = result?.key === key ? result.item : null
  useEffect(() => {
    setResult(null)
    if (
      !canRead ||
      !projectId ||
      !workingDir ||
      typeof globalThis.fetch !== 'function'
    ) {
      return
    }
    let alive = true
    let controller: AbortController | null = null

    const load = async () => {
      controller?.abort()
      controller = new AbortController()
      const { signal } = controller
      try {
        const item = await fetchCheckoutSummary(
          projectId,
          workingDir,
          host,
          signal,
        )
        if (alive && !signal.aborted) setResult({ key, item })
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
  }, [projectId, host, workingDir, key, canRead])

  // Ad-hoc local sessions with no project have no checkout context to show.
  if (!projectId && !host) return null

  const hostLabel = sessionHostLabel(host ?? checkout?.host ?? null)
  const branch = checkout?.branch ?? null
  const hasDiff = Boolean(
    checkout && (checkout.insertions > 0 || checkout.deletions > 0),
  )
  const labelText = branch ? `${hostLabel} · ${branch}` : `On ${hostLabel}`
  const tip = [
    `Runs on ${hostLabel}.`,
    branch && `Branch ${branch}.`,
    checkout &&
      `${checkout.insertions} lines added, ${checkout.deletions} removed.`,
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
      {hasDiff && checkout && (
        <span className={styles.stat} aria-hidden="true">
          <span>·</span>
          <span className={styles.add}>+{checkout.insertions}</span>
          <span className={styles.del}>−{checkout.deletions}</span>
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
          host: host ?? checkout?.host ?? null,
          branch,
        })
      }
    >
      {content}
    </button>
  )
}
