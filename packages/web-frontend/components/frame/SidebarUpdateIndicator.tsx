'use client'

import { ArrowUp, Check } from 'lucide-react'
import { lazy, Suspense, useState } from 'react'
import { combineUpdateIndicators } from '@/lib/api/aico-release'
import { useAicoRelease } from '@/lib/hooks/use-aico-release'
import { useOwnerQueries } from '@/lib/hooks/use-auth-session'
import { useProviderUpdates } from '@/lib/hooks/use-provider-updates'
import styles from './SidebarUpdateIndicator.module.css'

const LazyUpdateConfirmSheet = lazy(() =>
  import('./UpdateConfirmSheet').then((mod) => ({
    default: mod.UpdateConfirmSheet,
  })),
)

const RING_RADIUS = 12
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

/**
 * Owner-only footer `↑` button mounted in `SidebarFooter`'s `data-slot="footer-updates"`.
 * Guest owners can always check their signed release, including while pinned.
 */
export function SidebarUpdateIndicator({ rail = false }: { rail?: boolean }) {
  const enabled = useOwnerQueries()
  const updates = useProviderUpdates(enabled)
  const aico = useAicoRelease(enabled)
  const [sheetOpen, setSheetOpen] = useState(false)

  if (!enabled) return null
  const indicator = combineUpdateIndicators(updates.indicator, aico.status)
  const visible =
    indicator.kind !== 'hidden' || aico.status?.installKind === 'collab-guest'
  if (!visible && !sheetOpen) return null

  const progressRatio =
    indicator.kind === 'running'
      ? Math.max(0.15, indicator.completed / Math.max(indicator.total, 1))
      : 0
  const dashOffset = RING_CIRCUMFERENCE * (1 - progressRatio)

  const testId = rail ? 'rail-updates' : 'footer-updates'
  const label = indicator.kind === 'hidden' ? 'Updates' : indicator.label

  return (
    <>
      {visible && (
        <button
          type="button"
          className={styles.btn}
          aria-label={label}
          title={label}
          aria-haspopup="dialog"
          aria-expanded={sheetOpen}
          data-testid={testId}
          data-update-state={
            indicator.kind === 'hidden' ? 'idle' : indicator.kind
          }
          onClick={() => {
            setSheetOpen(true)
            if (!updates.isChecking && !updates.activeRun)
              void updates.refresh()
            if (
              !aico.unavailable &&
              !aico.isRefreshing &&
              aico.status?.activeOp?.status !== 'running'
            ) {
              void aico.refresh()
            }
          }}
        >
          {indicator.kind === 'running' && (
            <svg
              className={styles.ring}
              viewBox="0 0 28 28"
              aria-hidden="true"
              data-testid="update-progress-ring"
            >
              <circle
                className={styles.ringTrack}
                cx="14"
                cy="14"
                r={RING_RADIUS}
              />
              <circle
                className={styles.ringProgress}
                cx="14"
                cy="14"
                r={RING_RADIUS}
                strokeDasharray={RING_CIRCUMFERENCE}
                strokeDashoffset={dashOffset}
              />
            </svg>
          )}
          {indicator.kind === 'success' && (
            <svg
              className={styles.ring}
              viewBox="0 0 28 28"
              aria-hidden="true"
              data-testid="update-success-ring"
            >
              <circle
                className={styles.ringSuccess}
                cx="14"
                cy="14"
                r={RING_RADIUS}
              />
            </svg>
          )}
          {indicator.kind === 'attention' && (
            <svg
              className={styles.ring}
              viewBox="0 0 28 28"
              aria-hidden="true"
              data-testid="update-ember-ring"
            >
              <circle
                className={styles.ringEmber}
                cx="14"
                cy="14"
                r={RING_RADIUS}
              />
            </svg>
          )}
          {indicator.kind === 'success' ? (
            <Check
              className={`h-[16px] w-[16px] ${styles.iconSuccess}`}
              strokeWidth={2}
              aria-hidden="true"
            />
          ) : (
            <ArrowUp
              className={`h-[17px] w-[17px] ${indicator.kind === 'attention' ? styles.iconEmber : ''}`}
              strokeWidth={1.8}
              aria-hidden="true"
            />
          )}
          {indicator.kind === 'available' && (
            <span
              aria-hidden="true"
              className={styles.dot}
              data-testid="update-available-dot"
            />
          )}
        </button>
      )}

      {sheetOpen && (
        <Suspense fallback={null}>
          <LazyUpdateConfirmSheet
            open={sheetOpen}
            onOpenChange={setSheetOpen}
            status={updates.status}
            isChecking={updates.isChecking}
            needsAttention={updates.indicator?.kind === 'attention'}
            starting={updates.starting}
            error={updates.error}
            activeRun={updates.activeRun}
            lastRun={updates.lastRun}
            logLines={updates.logLines}
            onCheckNow={updates.checkNow}
            onStartUpdate={updates.startUpdate}
            onRetryFailed={updates.retryFailed}
            onDismissAttention={updates.dismissAttention}
          />
        </Suspense>
      )}
    </>
  )
}
