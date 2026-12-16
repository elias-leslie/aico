'use client'

import { localTime } from '@aico/shared/time'
import * as Dialog from '@radix-ui/react-dialog'
import { AlertTriangle, Check, RefreshCw } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  behindToolsOf,
  formatLiveSessionsLabel,
  offHostsOf,
  type ProviderUpdateRun,
  type ProviderUpdatesSnapshot,
  type UpdateTargetOutcome,
  type UpdateTargetSelection,
} from '@/lib/api/provider-updates'
import { ApiError, apiFetch } from '@/lib/api-fetch'
import { SheetHandle, SheetTitleBar } from '../SheetChrome'
import styles from './UpdateConfirmSheet.module.css'

interface Release {
  state: 'Disabled' | 'Current' | 'Ready to update' | 'Offline' | 'Fault'
  installed: string | null
  available: string | null
  detail: string
  checkedAt: string | null
  platform: string
  enabled: boolean
}

function ReleaseSummary() {
  const [release, setRelease] = useState<Release | null>()
  const [error, setError] = useState(false)
  useEffect(() => {
    const request = new AbortController()
    void apiFetch<Release>('/api/collab/release', {
      signal: request.signal,
      cache: 'no-store',
    })
      .then(setRelease)
      .catch((failure) => {
        if (request.signal.aborted) return
        if (failure instanceof ApiError && [403, 404].includes(failure.status))
          setRelease(null)
        else setError(true)
      })
    return () => request.abort()
  }, [])
  if (release === null) return null
  if (!release)
    return (
      <p className={styles.quiet} role="status">
        {error
          ? 'Couldn’t check the Aico release.'
          : 'Checking the Aico release…'}
      </p>
    )
  const { state, platform, installed, available, checkedAt, detail } = release
  return (
    <section className={styles.release} aria-label="Aico release">
      <div className={styles.rowTop}>
        <strong>Aico · {platform}</strong>
        <span data-state={state}>{state}</span>
      </div>
      {(installed || available) && (
        <div className={styles.version}>
          {[
            installed && `Installed ${installed}`,
            available && `Available ${available}`,
          ]
            .filter(Boolean)
            .join(' · ')}
        </div>
      )}
      {detail && <p>{detail}</p>}
      {checkedAt && Number.isFinite(Date.parse(checkedAt)) && (
        <small>Checked {localTime(checkedAt)}</small>
      )}
    </section>
  )
}

export interface UpdateConfirmSheetProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  status: ProviderUpdatesSnapshot | null
  isChecking: boolean
  error: string | null
  activeRun: ProviderUpdateRun | null
  lastRun: ProviderUpdateRun | null
  logLines: string[]
  /** Optional pre-selected `(host, tool)` list (e.g. from ProviderSignIn's per-tool Update button). */
  initialSelection?: UpdateTargetSelection[] | null
  onCheckNow: () => void | Promise<void>
  onStartUpdate: (targets: UpdateTargetSelection[]) => void | Promise<void>
  onRetryFailed: () => void | Promise<void>
  onDismissAttention: () => void
}

function targetKey(host: string, tool: string): string {
  return `${host}:${tool}`
}

function outcomeLabel(outcome: UpdateTargetOutcome): string {
  switch (outcome) {
    case 'updated':
      return 'Updated'
    case 'unchanged':
      return 'Unchanged'
    case 'failed':
      return 'Failed'
    case 'skipped_off':
      return 'Off · skipped'
    case 'running':
      return 'Updating…'
    default:
      return 'Queued'
  }
}

function outcomeClass(outcome: UpdateTargetOutcome): string {
  switch (outcome) {
    case 'updated':
      return styles.outcomeUpdated
    case 'failed':
      return styles.outcomeFailed
    case 'unchanged':
      return styles.outcomeUnchanged
    case 'running':
      return styles.outcomeRunning
    default:
      return styles.offTag
  }
}

export function UpdateConfirmSheet({
  open,
  onOpenChange,
  status,
  isChecking,
  error,
  activeRun,
  lastRun,
  logLines,
  initialSelection,
  onCheckNow,
  onStartUpdate,
  onRetryFailed,
  onDismissAttention,
}: UpdateConfirmSheetProps) {
  const behindTools = useMemo(() => behindToolsOf(status), [status])
  const offHosts = useMemo(() => offHostsOf(status), [status])
  const unavailable =
    status?.hosts.filter(
      (host) => host.owned && host.online && host.versionsUnavailable,
    ) ?? []

  const [selection, setSelection] = useState<Set<string> | null>(null)
  const selectedKeys =
    selection ??
    new Set(
      (initialSelection?.length ? initialSelection : behindTools).map((item) =>
        targetKey(item.host, item.tool),
      ),
    )
  const [releaseCheck, checkRelease] = useState(0)
  const [showLog, setShowLog] = useState(false)
  const logRef = useRef<HTMLPreElement>(null)

  // A refresh can finish after the owner has already changed the selection.
  useEffect(() => {
    if (!open) setSelection(null)
  }, [open])

  // Auto-open log viewer while running and keep scrolled to bottom.
  const isRunning = activeRun?.status === 'running'
  useEffect(() => {
    if (isRunning) setShowLog(true)
  }, [isRunning])

  useEffect(() => {
    if (showLog && logLines.length > 0 && logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight
    }
  }, [showLog, logLines.length])

  const selectedTools = behindTools.filter((item) =>
    selectedKeys.has(targetKey(item.host, item.tool)),
  )
  const inPlaceNpmWarnings = selectedTools.filter((item) => item.warnInPlaceNpm)
  const shownRun = activeRun ?? lastRun
  const hasAttention =
    !isRunning &&
    lastRun?.status === 'done' &&
    (lastRun.outcome === 'failed' || lastRun.outcome === 'unchanged')

  const toggleKey = (key: string) => {
    const next = new Set(selectedKeys)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    setSelection(next)
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className={styles.overlay} />
        <Dialog.Content
          data-testid="update-confirm-sheet"
          aria-describedby={undefined}
          className={`lantern-sheet lantern-enter ${styles.sheet}`}
          onEscapeKeyDown={(event) => {
            event.stopPropagation()
          }}
        >
          <SheetHandle />
          <SheetTitleBar title="Updates" />

          <div className={styles.body}>
            <ReleaseSummary key={releaseCheck} />
            <h3 className={styles.tool}>Tool updates</h3>
            {error && (
              <div className={styles.errorBanner} role="alert">
                {error}
              </div>
            )}

            {shownRun && (isRunning || hasAttention) && (
              <div
                className={styles.progressBox}
                data-testid="update-run-status"
                role="status"
                aria-live="polite"
              >
                <div className={styles.progressHead}>
                  <strong>
                    {isRunning
                      ? `Updating (${shownRun.completed} of ${shownRun.total})…`
                      : shownRun.outcome === 'failed'
                        ? 'Update failed'
                        : 'Update finished unchanged'}
                  </strong>
                  <span
                    className={`${styles.outcomeChip} ${
                      isRunning
                        ? styles.outcomeRunning
                        : shownRun.outcome === 'failed'
                          ? styles.outcomeFailed
                          : styles.outcomeUnchanged
                    }`}
                  >
                    {isRunning
                      ? `${shownRun.completed}/${shownRun.total}`
                      : shownRun.outcome === 'failed'
                        ? 'Failed'
                        : 'Unchanged'}
                  </span>
                </div>

                <ul className={styles.list}>
                  {shownRun.targets.map((target) => (
                    <li
                      key={`${target.host}:${target.tool}`}
                      className={`${styles.row} ${target.outcome === 'skipped_off' ? styles.offRow : ''}`}
                    >
                      <div className={styles.rowMain}>
                        <div className={styles.rowTop}>
                          <span className={styles.host}>{target.hostname}</span>
                          <span className={styles.tool}>{target.name}</span>
                          {target.beforeVersion && (
                            <span className={styles.version}>
                              {target.beforeVersion}
                              {target.afterVersion
                                ? ` → ${target.afterVersion}`
                                : target.latestVersion
                                  ? ` → ${target.latestVersion}`
                                  : ''}
                            </span>
                          )}
                        </div>
                        {target.error && (
                          <span className={styles.sessions}>
                            {target.error}
                          </span>
                        )}
                      </div>
                      <span
                        className={`${styles.outcomeChip} ${outcomeClass(target.outcome)}`}
                      >
                        {outcomeLabel(target.outcome)}
                      </span>
                    </li>
                  ))}
                </ul>

                <button
                  type="button"
                  className={styles.logToggle}
                  aria-expanded={showLog}
                  data-testid="update-log-toggle"
                  onClick={() => setShowLog((prev) => !prev)}
                >
                  {showLog ? 'Hide log' : 'Show log'}
                </button>

                {showLog && (
                  <pre
                    ref={logRef}
                    className={styles.logPre}
                    data-testid="update-log-output"
                  >
                    {logLines.length > 0
                      ? logLines.join('\n')
                      : isRunning
                        ? 'Waiting for output…'
                        : 'No log output recorded.'}
                  </pre>
                )}
              </div>
            )}

            {unavailable.map((host) => (
              <p key={host.host} className={styles.quiet} role="status">
                Couldn’t read tool versions on {host.hostname}. Check the
                connection in Machines.
              </p>
            ))}
            {behindTools.length === 0 &&
            !unavailable.length &&
            !error &&
            status &&
            !isRunning &&
            !hasAttention ? (
              <p className={styles.quiet} data-testid="updates-all-current">
                <Check
                  size={14}
                  aria-hidden="true"
                  style={{
                    display: 'inline',
                    verticalAlign: '-2px',
                    marginRight: 6,
                    color: 'var(--jade)',
                  }}
                />
                All online tools are up to date.
              </p>
            ) : (
              behindTools.length > 0 && (
                <ul className={styles.list} aria-label="Available tool updates">
                  {behindTools.map((item) => {
                    const key = targetKey(item.host, item.tool)
                    const checked = selectedKeys.has(key)
                    const sessionsText = formatLiveSessionsLabel(
                      item.liveSessions,
                    )
                    return (
                      <li
                        key={key}
                        className={styles.row}
                        data-testid={`update-row-${item.host}-${item.tool}`}
                      >
                        <label
                          className={styles.rowLabel}
                          title={`${sessionsText} · running sessions keep their process; new sessions use the update`}
                        >
                          <input
                            type="checkbox"
                            className={styles.checkbox}
                            checked={checked}
                            disabled={isRunning}
                            onChange={() => toggleKey(key)}
                            aria-label={`Update ${item.name} on ${item.hostname}`}
                          />
                          <span className={styles.rowMain}>
                            <span className={styles.rowTop}>
                              <span className={styles.host}>
                                {item.hostname}
                              </span>
                              <span className={styles.tool}>{item.name}</span>
                              <span className={styles.version}>
                                {item.installedVersion} → {item.latestVersion}
                              </span>
                            </span>
                          </span>
                          <span className={styles.sessions}>
                            {sessionsText}
                          </span>
                        </label>
                      </li>
                    )
                  })}
                </ul>
              )
            )}

            {inPlaceNpmWarnings.length > 0 && !isRunning && (
              <div
                className={styles.warnBanner}
                role="note"
                data-testid="inplace-npm-warning"
              >
                <AlertTriangle
                  size={15}
                  className={styles.warnIcon}
                  aria-hidden="true"
                />
                <span>
                  Running sessions keep their process.{' '}
                  {inPlaceNpmWarnings
                    .map((item) => `${item.name} on ${item.hostname}`)
                    .join(', ')}{' '}
                  updates an in-place npm install while live sessions are open;
                  new sessions use the update, and active ones may hit a missing
                  file if they load new modules.
                </span>
              </div>
            )}

            {offHosts.length > 0 && (
              <ul className={styles.list} aria-label="Skipped machines">
                {offHosts.map((host) => (
                  <li
                    key={host.host}
                    className={`${styles.row} ${styles.offRow}`}
                    data-testid={`update-host-off-${host.host}`}
                  >
                    <input
                      type="checkbox"
                      className={styles.checkbox}
                      checked={false}
                      disabled
                      aria-label={`${host.hostname} skipped`}
                    />
                    <span className={styles.rowMain}>
                      <span className={styles.rowTop}>
                        <span className={styles.host}>{host.hostname}</span>
                        <span className={styles.sessions}>Skipped</span>
                      </span>
                    </span>
                    <span className={styles.offTag}>
                      {host.state === 'connecting'
                        ? 'Connecting'
                        : host.state === 'identity_changed'
                          ? 'Identity changed'
                          : host.rawState === 'offline'
                            ? 'Offline'
                            : 'Off'}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className={styles.footer}>
            <button
              type="button"
              className="lantern-btn small"
              disabled={isChecking || isRunning}
              data-testid="update-check-now"
              onClick={() => {
                checkRelease((n) => n + 1)
                void onCheckNow()
              }}
            >
              <RefreshCw size={13} aria-hidden="true" />
              {isChecking ? 'Checking…' : 'Check now'}
            </button>

            <span className={styles.spacer} />

            {hasAttention ? (
              <>
                <button
                  type="button"
                  className="lantern-btn small ghost"
                  data-testid="update-dismiss"
                  onClick={() => {
                    onDismissAttention()
                    onOpenChange(false)
                  }}
                >
                  Dismiss
                </button>
                <button
                  type="button"
                  className="lantern-btn small primary"
                  disabled={isRunning}
                  data-testid="update-retry"
                  onClick={() => void onRetryFailed()}
                >
                  Retry
                </button>
              </>
            ) : (
              <>
                <Dialog.Close asChild>
                  <button type="button" className="lantern-btn small ghost">
                    Not now
                  </button>
                </Dialog.Close>
                <button
                  type="button"
                  className="lantern-btn small primary"
                  disabled={isRunning || selectedTools.length === 0}
                  data-testid="update-confirm-run"
                  onClick={() =>
                    void onStartUpdate(
                      selectedTools.map((item) => ({
                        host: item.host,
                        tool: item.tool,
                      })),
                    )
                  }
                >
                  {isRunning
                    ? 'Updating…'
                    : selectedTools.length > 0
                      ? `Update ${selectedTools.length}`
                      : 'Update tools'}
                </button>
              </>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
