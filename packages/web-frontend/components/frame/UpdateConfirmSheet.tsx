'use client'

import * as Dialog from '@radix-ui/react-dialog'
import { AlertTriangle, Check, RefreshCw } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  behindToolsOf,
  formatLiveSessionsLabel,
  offHostsOf,
  type ProviderUpdateRun,
  type ProviderUpdatesSnapshot,
  retryableToolsOf,
  type UpdateTargetOutcome,
  type UpdateTargetSelection,
} from '@/lib/api/provider-updates'
import { SheetHandle, SheetTitleBar } from '../SheetChrome'
import { AicoReleasePanel } from './AicoReleasePanel'
import styles from './UpdateConfirmSheet.module.css'

export interface UpdateConfirmSheetProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  status: ProviderUpdatesSnapshot | null
  isChecking: boolean
  needsAttention: boolean
  starting: boolean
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
    case 'unverified':
      return 'Not verified'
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
  needsAttention,
  starting,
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
  const disconnected =
    lastRun?.targets.filter(
      (target) =>
        target.outcome === 'unverified' &&
        offHosts.some((host) => host.host === target.host),
    ) ?? []
  const unavailable =
    status?.hosts.filter(
      (host) => host.owned && host.online && host.versionsUnavailable,
    ) ?? []

  const unverified =
    status?.hosts
      .filter((h) => h.owned && h.online && !h.versionsUnavailable)
      .flatMap((h) =>
        h.tools.filter(
          (t) =>
            t.latestPackage &&
            (!t.latestVersion ||
              !t.installedVersion ||
              (t.behind && !t.canUpdate)),
        ),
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
  const [logRun, setLogRun] = useState<string | null>(null)
  const logRef = useRef<HTMLPreElement>(null)

  // A refresh can finish after the owner has already changed the selection.
  useEffect(() => {
    if (!open) {
      setSelection(null)
      setLogRun(null)
    }
  }, [open])

  // Keep progress visible. Raw output is opt-in.
  const isRunning = activeRun?.status === 'running'
  const shownRun = activeRun ?? lastRun
  const showLog = logRun === shownRun?.runId

  useEffect(() => {
    if (showLog && logLines.length > 0 && logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight
    }
  }, [showLog, logLines.length])

  const selectedTools = behindTools.filter((item) =>
    selectedKeys.has(targetKey(item.host, item.tool)),
  )
  const retryTools = retryableToolsOf(status, lastRun)
  const hasAttention =
    needsAttention &&
    !isRunning &&
    retryTools.length > 0 &&
    lastRun?.status === 'done' &&
    (lastRun.outcome === 'failed' || lastRun.outcome === 'unchanged')
  const inPlaceNpmWarnings = (hasAttention ? retryTools : selectedTools).filter(
    (item) => item.warnInPlaceNpm,
  )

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
            <section className={styles.tools} aria-label="Agent tools">
              <h3 className={styles.heading}>Agent tools</h3>
              {!status && !error && (
                <p className={styles.quiet} role="status">
                  Checking tool versions…
                </p>
              )}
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
                            <span className={styles.host}>
                              {target.hostname}
                            </span>
                            <span className={styles.tool}>{target.name}</span>
                            {target.beforeVersion && (
                              <span className={styles.version}>
                                {target.beforeVersion}
                                {target.afterVersion
                                  ? ` → ${target.afterVersion}`
                                  : target.latestVersion &&
                                      (target.outcome === 'pending' ||
                                        target.outcome === 'running')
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
                    onClick={() => setLogRun(showLog ? null : shownRun.runId)}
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

              {!isRunning &&
                !hasAttention &&
                disconnected.map((target) => (
                  <p
                    key={targetKey(target.host, target.tool)}
                    className={styles.quiet}
                    role="status"
                  >
                    {target.name} update ran on {target.hostname}. Check the
                    version after it reconnects.
                  </p>
                ))}
              {unavailable.map((host) => (
                <p key={host.host} className={styles.quiet} role="status">
                  Couldn’t read tool versions on {host.hostname}. Check the
                  connection in Machines.
                </p>
              ))}
              {unverified.map((item) => (
                <p
                  key={targetKey(item.host, item.tool)}
                  className={styles.quiet}
                >
                  {item.name} on {item.hostname} ·{' '}
                  {item.behind ? 'Update manually' : 'Version check incomplete'}
                </p>
              ))}
              {behindTools.length === 0 &&
              !unverified.length &&
              !unavailable.length &&
              !disconnected.length &&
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
                  {isChecking
                    ? 'Checking tool versions…'
                    : 'No tool updates available.'}
                </p>
              ) : (
                !isRunning &&
                !hasAttention &&
                behindTools.length > 0 && (
                  <ul
                    className={styles.list}
                    aria-label="Available tool updates"
                  >
                    {behindTools.map((item) => {
                      const key = targetKey(item.host, item.tool)
                      const checked = selectedKeys.has(key)
                      const sessionsText =
                        status?.sessionsUnavailable ||
                        status?.hosts.find((host) => host.host === item.host)
                          ?.sessionsUnavailable
                          ? 'Session count unavailable'
                          : formatLiveSessionsLabel(item.liveSessions)
                      return (
                        <li
                          key={key}
                          className={styles.row}
                          data-testid={`update-row-${item.host}-${item.tool}`}
                        >
                          <label
                            className={styles.rowLabel}
                            title={`${sessionsText} · New sessions use the update`}
                          >
                            <input
                              type="checkbox"
                              className={styles.checkbox}
                              checked={checked}
                              disabled={isRunning || starting}
                              onChange={() => toggleKey(key)}
                              aria-label={`Update ${item.name} on ${item.hostname}`}
                            />
                            <span className={styles.rowMain}>
                              <span className={styles.rowTop}>
                                <span className={styles.tool}>{item.name}</span>
                                <span className={styles.host}>
                                  {item.hostname}
                                </span>
                                <span className={styles.version}>
                                  {item.installedVersion ||
                                    'Version unavailable'}{' '}
                                  → {item.latestVersion || 'Latest'}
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
                    {inPlaceNpmWarnings
                      .map((item) => `${item.name} on ${item.hostname}`)
                      .join(', ')}{' '}
                    may lose access to files in open sessions during the update.
                  </span>
                </div>
              )}

              {offHosts.length > 0 && (
                <details className={styles.skipped}>
                  <summary>
                    {offHosts.length}{' '}
                    {offHosts.length === 1 ? 'machine' : 'machines'} unavailable
                  </summary>
                  <ul className={styles.list} aria-label="Unavailable machines">
                    {offHosts.map((host) => (
                      <li
                        key={host.host}
                        className={`${styles.row} ${styles.offRow}`}
                        data-testid={`update-host-off-${host.host}`}
                      >
                        <span className={styles.rowMain}>
                          <span className={styles.rowTop}>
                            <span className={styles.host}>{host.hostname}</span>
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
                </details>
              )}
              <div className={styles.toolActions}>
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
                      disabled={
                        isRunning || starting || isChecking || Boolean(error)
                      }
                      data-testid="update-retry"
                      onClick={() => void onRetryFailed()}
                    >
                      {retryTools.length === 1
                        ? `Retry ${retryTools[0]?.name}`
                        : `Retry ${retryTools.length} tools`}
                    </button>
                  </>
                ) : (
                  behindTools.length > 0 &&
                  !isRunning && (
                    <button
                      type="button"
                      className="lantern-btn small primary"
                      disabled={
                        isChecking ||
                        starting ||
                        Boolean(error) ||
                        selectedTools.length === 0
                      }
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
                      {starting
                        ? 'Starting…'
                        : selectedTools.length === 1
                          ? `Update ${selectedTools[0]?.name}`
                          : selectedTools.length
                            ? `Update ${selectedTools.length} tools`
                            : 'Update selected'}
                    </button>
                  )
                )}
              </div>
            </section>
            <AicoReleasePanel open={open} refreshSignal={releaseCheck} />
          </div>

          <div className={styles.footer}>
            <button
              type="button"
              className="lantern-btn small"
              disabled={isChecking || isRunning || starting}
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

            <Dialog.Close asChild>
              <button type="button" className="lantern-btn small ghost">
                Done
              </button>
            </Dialog.Close>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
