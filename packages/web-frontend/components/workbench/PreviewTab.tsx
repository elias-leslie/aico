'use client'

import { clsx } from 'clsx'
import {
  ArrowLeft,
  ExternalLink,
  Globe,
  RotateCcw,
  RotateCw,
} from 'lucide-react'
import { useSearchParams } from 'next/navigation'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  formatPreviewUrl,
  isSafePreviewUrl,
  PREVIEW_VIEWPORT_PRESETS,
  type PreviewViewportPreset,
  pickSelectedPreview,
  previewOwnerLabel,
  resolveViewportDimensions,
  sortPreviews,
} from '@/lib/api/previews'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import { useMediaQuery } from '@/lib/hooks/use-media-query'
import { usePreviews } from '@/lib/hooks/use-previews'
import { inWorkbenchWindow } from '@/lib/workbench'
import { HelpTip } from '../ui/HelpTip'
import styles from './PreviewTab.module.css'

const PREVIEW_SANDBOX =
  'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads'

export interface PreviewTabProps {
  /** Active session project scope; null/empty shows all accessible project previews. */
  projectId?: string | null
  /** Active session host (used to sort matching previews first). */
  preferredHost?: string | null
  /** Optional preview id or url to select initially (e.g. from URL query). */
  initialPreviewId?: string | null
  /** Hide desktop viewport presets on phone (the phone itself is the viewport). */
  isPhone?: boolean
}

/**
 * Workbench `Preview` tab:
 * - Lists live previews from `/api/previews` (scoped to the active session's project
 *   when docked, or all accessible projects when standalone) with owner badge, host,
 *   and branch/slug.
 * - Embeds the selected live preview URL in a sandboxed iframe with Back/Reload,
 *   URL display, Open in new tab, and desktop Viewport Presets (`Phone 390`,
 *   `Tablet 820`, `Desktop fill`, `Rotate` — hidden on phone).
 * - On owner (non-collaborator) hubs only, surfaces a subtle new-tab
 *   "Watch agent browser" link when a personal agent browser URL is configured
 *   (never embedded in an iframe, never shown to collaborators).
 */
export function PreviewTab({
  projectId = null,
  preferredHost = null,
  initialPreviewId = null,
  isPhone = false,
}: PreviewTabProps) {
  const auth = useAuthSession()
  const scopeProject = projectId?.trim() || null
  const previews = usePreviews({ project: scopeProject })
  const [selectedId, setSelectedId] = useState<string | null>(initialPreviewId)
  const [history, setHistory] = useState<string[]>([])
  const [reloadNonce, setReloadNonce] = useState(0)
  const [preset, setPreset] = useState<PreviewViewportPreset>('fill')
  const [rotated, setRotated] = useState(false)
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const prevScopeRef = useRef<string | null>(scopeProject)

  const sorted = useMemo(
    () =>
      sortPreviews(previews.items, {
        preferredProject: scopeProject,
        preferredHost,
      }),
    [preferredHost, previews.items, scopeProject],
  )

  const selected = useMemo(
    () => pickSelectedPreview(sorted, selectedId),
    [selectedId, sorted],
  )

  // Reset local selection history when project scope or requested preview changes.
  useEffect(() => {
    if (prevScopeRef.current !== scopeProject) {
      prevScopeRef.current = scopeProject
      setSelectedId(initialPreviewId)
      setHistory([])
      return
    }
    setSelectedId(initialPreviewId)
  }, [initialPreviewId, scopeProject])

  const selectPreview = (nextId: string) => {
    if (selected && selected.id !== nextId) {
      setHistory((prev) => [...prev.slice(-19), selected.id])
    }
    setSelectedId(nextId)
  }

  const handleBack = () => {
    if (history.length > 0) {
      const previousId = history[history.length - 1]
      setHistory((prev) => prev.slice(0, -1))
      if (previousId) {
        setSelectedId(previousId)
        return
      }
    }
    try {
      iframeRef.current?.contentWindow?.history.back()
    } catch {
      // Cross-origin frame history access may be blocked by browser policy.
    }
  }

  const handleReload = () => {
    setReloadNonce((value) => value + 1)
  }

  const handlePreset = (next: PreviewViewportPreset) => {
    setPreset(next)
    if (next === 'fill') setRotated(false)
  }

  // Personal agent browser VM link: owner (non-collaborator) hubs only, new tab only, NEVER iframe.
  const agentBrowserUrl =
    !auth.isCollaborator && isSafePreviewUrl(previews.agentBrowserUrl)
      ? previews.agentBrowserUrl
      : null

  const dims = resolveViewportDimensions(preset, rotated, isPhone)
  const isFill = dims.width === null || dims.height === null
  const showProjectName =
    !scopeProject && new Set(sorted.map((item) => item.project_id)).size > 1

  const agentBrowserControl = agentBrowserUrl ? (
    <a
      href={agentBrowserUrl}
      target="_blank"
      rel="noopener noreferrer"
      data-testid="preview-agent-browser-link"
      className={styles.agentBrowserLink}
      title="Open the agent browser watch view in a new tab"
    >
      <ExternalLink
        className="h-3.5 w-3.5"
        strokeWidth={1.7}
        aria-hidden="true"
      />
      Watch agent browser
    </a>
  ) : null

  return (
    <div
      className={clsx(styles.root, isPhone && styles.phone)}
      data-testid="workbench-preview-tab"
    >
      {previews.isStale && (
        <div role="status" className={styles.staleBanner}>
          <span>Couldn’t refresh previews. Showing the last list.</span>
          <button
            type="button"
            className="lantern-btn small"
            onClick={previews.refetch}
          >
            Try again
          </button>
        </div>
      )}

      {previews.isLoading ? (
        <div className={styles.stateBox} role="status">
          <Globe className="h-5 w-5" strokeWidth={1.6} aria-hidden="true" />
          <p className="m-0">Checking previews…</p>
          {agentBrowserControl}
        </div>
      ) : previews.isError ? (
        <div className={styles.stateBox} role="alert">
          <p className={styles.errorText}>
            Couldn’t load previews
            {previews.error ? `: ${previews.error}` : ''}.
          </p>
          <div className={styles.stateActions}>
            <button
              type="button"
              className="lantern-btn small"
              onClick={previews.refetch}
            >
              Try again
            </button>
            {agentBrowserControl}
          </div>
        </div>
      ) : sorted.length === 0 || !selected ? (
        <div className={styles.stateBox} data-testid="preview-empty">
          <Globe className="h-5 w-5" strokeWidth={1.6} aria-hidden="true" />
          <p className="m-0">
            {scopeProject
              ? `No live preview for ${scopeProject}. Ask the agent to start and register one, then refresh.`
              : 'No live previews right now.'}
          </p>
          <div className={styles.stateActions}>
            <button
              type="button"
              className="lantern-btn small"
              onClick={previews.refetch}
            >
              Refresh
            </button>
            {agentBrowserControl}
          </div>
        </div>
      ) : (
        <>
          <div
            className={styles.pickerBar}
            aria-label="Live previews"
            data-testid="preview-list"
          >
            <div className={styles.pickerList}>
              {sorted.map((item) => {
                const ownerLabel = previewOwnerLabel(
                  item,
                  auth.email,
                  auth.isCollaborator,
                )
                const refLabel = item.branch || item.slug
                const active = item.id === selected.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={styles.previewChip}
                    aria-current={active ? 'true' : undefined}
                    data-testid={`preview-item-${item.id}`}
                    title={`${item.title || item.slug} · ${ownerLabel} · ${item.host} · ${refLabel}`}
                    onClick={() => selectPreview(item.id)}
                  >
                    <span className={styles.liveDot} aria-hidden="true" />
                    {showProjectName && (
                      <span className={styles.metaMono}>{item.project_id}</span>
                    )}
                    <span className={styles.chipTitle}>
                      {item.title || item.slug}
                    </span>
                    <span
                      className={styles.ownerBadge}
                      data-owner={ownerLabel === 'you' ? 'you' : 'other'}
                    >
                      {ownerLabel}
                    </span>
                    <span className={styles.metaMono}>
                      {item.host} · {refLabel}
                    </span>
                  </button>
                )
              })}
            </div>
            {agentBrowserControl}
          </div>

          <div className={styles.bar} data-testid="preview-controls">
            <div className={styles.navGroup}>
              <button
                type="button"
                className={styles.iconBtn}
                aria-label="Back"
                title="Back"
                data-testid="preview-back"
                onClick={handleBack}
              >
                <ArrowLeft className="h-4 w-4" strokeWidth={1.7} />
              </button>
              <button
                type="button"
                className={styles.iconBtn}
                aria-label="Reload preview"
                title="Reload preview"
                data-testid="preview-reload"
                onClick={handleReload}
              >
                <RotateCw className="h-3.5 w-3.5" strokeWidth={1.7} />
              </button>
            </div>

            <div
              className={styles.urlPill}
              data-testid="preview-url"
              title={`${selected.url} · ${selected.host}${selected.branch ? ` · ${selected.branch}` : ''}`}
            >
              <Globe
                className="h-3.5 w-3.5 flex-none"
                strokeWidth={1.7}
                aria-hidden="true"
              />
              <span className={styles.urlText}>
                {formatPreviewUrl(selected.url)}
              </span>
            </div>

            {!isPhone && (
              <div
                className={styles.viewportControls}
                data-testid="preview-viewport-controls"
              >
                <div
                  role="group"
                  aria-label="Preview size"
                  className={styles.segment}
                >
                  {PREVIEW_VIEWPORT_PRESETS.map((entry) => {
                    const active = preset === entry.id
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        className={styles.presetBtn}
                        aria-pressed={active}
                        data-testid={`preview-preset-${entry.id}`}
                        title={
                          entry.width && entry.height
                            ? `${entry.label} (${entry.width} × ${entry.height})`
                            : 'Fill the Workbench'
                        }
                        onClick={() => handlePreset(entry.id)}
                      >
                        {entry.label}
                      </button>
                    )
                  })}
                </div>
                <button
                  type="button"
                  className={styles.iconBtn}
                  aria-label="Rotate preview"
                  aria-pressed={dims.rotatable && rotated}
                  disabled={!dims.rotatable}
                  data-testid="preview-rotate"
                  title={
                    dims.rotatable
                      ? `Rotate preview (${dims.width} × ${dims.height})`
                      : 'Choose Phone 390 or Tablet 820 to rotate'
                  }
                  onClick={() => setRotated((value) => !value)}
                >
                  <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.7} />
                </button>
              </div>
            )}

            {!isPhone && (
              <HelpTip label="About preview size">
                Phone and Tablet change the frame size. They don’t test a real
                device.
              </HelpTip>
            )}
            <a
              href={selected.url}
              target="_blank"
              rel="noopener noreferrer"
              className={styles.iconBtn}
              aria-label="Open preview in new tab"
              title="Open preview in new tab"
              data-testid="preview-open-tab"
            >
              <ExternalLink className="h-4 w-4" strokeWidth={1.7} />
            </a>
          </div>

          <div
            className={clsx(styles.stage, isFill && styles.fill)}
            data-testid="preview-stage"
          >
            <div
              className={clsx(styles.frameShell, isFill && styles.fill)}
              data-testid="preview-frame-shell"
              data-viewport-preset={isPhone ? 'fill' : preset}
              data-viewport-width={dims.width ?? 'fill'}
              data-viewport-height={dims.height ?? 'fill'}
              style={
                isFill
                  ? undefined
                  : { width: `${dims.width}px`, height: `${dims.height}px` }
              }
            >
              <iframe
                key={`${selected.id}:${reloadNonce}`}
                ref={iframeRef}
                src={selected.url}
                title={`Preview: ${selected.title || selected.slug}`}
                sandbox={PREVIEW_SANDBOX}
                referrerPolicy="no-referrer"
                className={styles.iframe}
                data-testid="preview-iframe"
              />
            </div>
          </div>
        </>
      )}
    </div>
  )
}

/** Standalone `/workbench?tab=preview` wrapper reading query parameters and phone form factor. */
export function StandalonePreviewTab() {
  const params = useSearchParams()
  const desktop = useMediaQuery('(pointer: fine)')
  const narrowPhone = useMediaQuery('(max-width: 559px)')
  const own = typeof window !== 'undefined' && inWorkbenchWindow()
  const isPhone = !own && (!desktop || narrowPhone)
  return (
    <PreviewTab
      projectId={params.get('project')}
      preferredHost={params.get('host')}
      initialPreviewId={params.get('preview')}
      isPhone={isPhone}
    />
  )
}
