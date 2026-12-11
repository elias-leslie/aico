'use client'

import { clsx } from 'clsx'
import { Globe } from 'lucide-react'
import { formatPreviewUrl } from '@/lib/api/previews'
import { usePreviews } from '@/lib/hooks/use-previews'
import styles from './PreviewPill.module.css'

export interface PreviewPillProps {
  projectId: string | null | undefined
  isMobile?: boolean
  onOpen: () => void
}

/**
 * Session header `Preview` pill: mounts in `data-slot="header-preview"` only
 * when the active session's project has at least one live preview. Clicking it
 * opens the Workbench directly to the `Preview` tab.
 */
export function PreviewPill({
  projectId,
  isMobile = false,
  onOpen,
}: PreviewPillProps) {
  const scope = projectId?.trim() || null
  const { items } = usePreviews({ project: scope, enabled: Boolean(scope) })

  if (!scope || items.length === 0) return null

  const first = items[0]
  const tip =
    items.length === 1 && first
      ? `Live preview · ${formatPreviewUrl(first.url)} · open in Workbench`
      : `${items.length} live previews · open in Workbench`

  return (
    <button
      type="button"
      data-testid="header-preview-pill"
      className={clsx(styles.pill, isMobile && styles.mobile)}
      title={tip}
      aria-label={tip}
      onClick={onOpen}
    >
      <span className={styles.dot} aria-hidden="true" />
      <Globe
        className="h-3.5 w-3.5 flex-none"
        strokeWidth={1.8}
        aria-hidden="true"
      />
      <span>Preview</span>
      {items.length > 1 && <span className={styles.count}>{items.length}</span>}
    </button>
  )
}
