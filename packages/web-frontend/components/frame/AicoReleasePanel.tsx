'use client'

import { localTime } from '@aico/shared/time'
import { Pin, RefreshCw, RotateCcw } from 'lucide-react'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import {
  type AicoReleaseAction,
  type AicoReleaseStatus,
  formatAvailableVersion,
  formatInstalledVersion,
  type LinkedPeerRelease,
  PIN_REASON_MAX_LENGTH,
  peerDriftBadge,
  peerKindLabel,
  peerUpdateState,
  peerVersionText,
  releaseNumber,
  releaseStateBadge,
  sanitizePinReason,
  shortCommit,
  updateModeLabel,
} from '@/lib/api/aico-release'
import {
  type UseAicoReleaseResult,
  type UseLinkedReleasesResult,
  useAicoRelease,
  useLinkedReleases,
} from '@/lib/hooks/use-aico-release'
import styles from './AicoReleasePanel.module.css'

export interface AicoReleasePanelProps {
  /** Whether the enclosing sheet is open (gates polling and linked-peer reads). */
  open: boolean
  /** Incremented by the enclosing sheet when the owner clicks its refresh control. */
  refreshSignal?: number
}

function installKindNote(status: AicoReleaseStatus): string {
  if (status.mode === 'pinned') return 'Pinned'
  if (status.managedByWorkstation) return 'Updated by the workstation'
  if (status.installKind === 'standby') return 'Synced from workstation'
  if (status.installKind === 'workstation') return 'Primary workstation'
  return status.enabled ? 'Manual updates' : 'Release channel not configured'
}

function runningMessage(
  action: AicoReleaseAction | undefined,
  reconnecting: boolean,
): string {
  if (reconnecting) {
    return 'Reconnecting to Aico… Aico will come back once the restart finishes.'
  }
  if (action === 'check') {
    return 'Checking for Aico updates…'
  }
  if (action === 'rollback') {
    return 'Rolling back Aico… Aico will reconnect once restart finishes.'
  }
  if (action === 'install-when-idle') {
    return 'Preparing the selected Aico release…'
  }
  if (action === 'cancel-install') {
    return 'Canceling the scheduled install…'
  }
  return 'Updating Aico… Aico will reconnect once restart finishes.'
}

export function AicoReleasePanel({
  open,
  refreshSignal = 0,
}: AicoReleasePanelProps) {
  const aico = useAicoRelease(open)
  const linked = useLinkedReleases(open)
  const prevSignalRef = useRef(refreshSignal)

  useEffect(() => {
    if (refreshSignal !== prevSignalRef.current) {
      prevSignalRef.current = refreshSignal
      if (open) {
        if (!aico.unavailable) {
          const check = async () => {
            const status = aico.status ?? (await aico.refresh())
            if (
              aico.opBusy ||
              aico.modeBusy ||
              aico.reconnecting ||
              status?.activeOp?.status === 'running'
            )
              return
            if (status?.enabled) await aico.triggerOp('check')
            else if (aico.status) await aico.refresh()
          }
          void check()
        }
        if (!linked.unavailable) void linked.refresh()
      }
    }
  }, [refreshSignal, open, aico, linked])

  if (!open || aico.unavailable) return null
  return <AicoReleaseView aico={aico} linked={linked} />
}

type ReleaseControls = Pick<
  UseAicoReleaseResult,
  | 'status'
  | 'loadError'
  | 'actionError'
  | 'opBusy'
  | 'reconnecting'
  | 'refresh'
  | 'triggerOp'
> &
  Partial<
    Pick<UseAicoReleaseResult, 'setMode' | 'modeBusy' | 'clearActionError'>
  >

/** Both views use the same digest-bound controls. Only the local owner manages modes and rollback. */
export function AicoReleaseView({
  aico,
  linked,
  host,
}: {
  aico: ReleaseControls
  linked?: UseLinkedReleasesResult
  host?: string
}) {
  const [pinFormOpen, setPinFormOpen] = useState(false)
  const [pinDraft, setPinDraft] = useState('')
  const [confirmRollback, setConfirmRollback] = useState(false)
  const pinInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (pinFormOpen) pinInputRef.current?.focus()
  }, [pinFormOpen])

  if (!aico.status) {
    if (aico.loadError) {
      return (
        <div className={styles.quietRow} role="status">
          <p className={styles.quiet}>
            {host
              ? `${host} · ${aico.loadError}`
              : 'Couldn’t check the Aico release.'}
          </p>
          <button
            type="button"
            className="lantern-btn small"
            onClick={() => void aico.refresh()}
          >
            Try again
          </button>
        </div>
      )
    }
    return (
      <p className={styles.quiet} role="status">
        {host ? `Checking Aico on ${host}…` : 'Checking the Aico release…'}
      </p>
    )
  }

  const release = aico.status
  const badge = aico.loadError
    ? { tone: 'unknown', dataState: 'Stale', label: 'Last known version' }
    : releaseStateBadge(release)
  const installedText = formatInstalledVersion(release)
  const availableText =
    formatAvailableVersion(release) ??
    (release.availableCommit ? 'New build' : null)
  const hasNewerAvailable =
    availableText !== null &&
    (release.available
      ? release.available !== release.installed
      : release.availableCommit !== release.installedCommit)
  // A blocked rollback reports the installed version as "available" without a digest.
  const deferredUpdate =
    release.state === 'Deferred' &&
    (hasNewerAvailable || !!release.availableDigest)
  const showAvailable =
    availableText !== null &&
    (hasNewerAvailable || release.state === 'Ready to update' || deferredUpdate)
  const opRunning = release.activeOp?.status === 'running' || aico.reconnecting
  const showDetail =
    Boolean(host) ||
    ['Fault', 'Deferred', 'Offline'].includes(release.state) ||
    release.source === 'unconfigured' ||
    (showAvailable && !release.availableDigest)
  const controlsDisabled =
    opRunning || aico.modeBusy || aico.opBusy || Boolean(aico.loadError)
  const isPinned = release.mode === 'pinned' || release.state === 'Pinned'
  const showSegmentedModes =
    release.installKind === 'collab-guest' && release.enabled
  const showUpdateButton =
    release.enabled &&
    !release.queuedInstall &&
    (release.state === 'Ready to update' ||
      deferredUpdate ||
      (isPinned && hasNewerAvailable))
  const hasSessions = release.busySessions > 0
  const updateBlockedByBusy = hasSessions && !release.supportsLiveUpdate
  const updateDisabled =
    controlsDisabled ||
    isPinned ||
    updateBlockedByBusy ||
    !release.availableDigest
  const queueDigest = hasSessions && !isPinned && release.availableDigest
  const showRollbackButton = !host && release.canRollback && !isPinned

  const openPinForm = () => {
    setPinDraft(release.pinReason ?? '')
    setPinFormOpen(true)
    setConfirmRollback(false)
    aico.clearActionError?.()
  }

  const handlePinSubmit = async (event: FormEvent) => {
    event.preventDefault()
    const clean = sanitizePinReason(pinDraft)
    const updated = await aico.setMode?.('pinned', clean)
    if (updated) {
      setPinFormOpen(false)
    }
  }

  const handleUnpin = async () => {
    setPinFormOpen(false)
    const targetMode = release.enabled ? 'manual' : 'disabled'
    await aico.setMode?.(targetMode)
  }

  const handleModeClick = async (mode: 'auto' | 'manual' | 'pinned') => {
    setConfirmRollback(false)
    if (mode === 'pinned') {
      openPinForm()
      return
    }
    setPinFormOpen(false)
    if (release.mode === mode) return
    await aico.setMode?.(mode)
  }

  const teamParts: string[] = []
  if (release.team) {
    if (release.team.version !== null) {
      const latest =
        release.team.latestVersion !== null &&
        release.team.latestVersion !== release.team.version
          ? ` of v${release.team.latestVersion}`
          : ''
      teamParts.push(`Team rules v${release.team.version}${latest}`)
    }
    if (release.team.preservedCount > 0) {
      teamParts.push(
        `${release.team.preservedCount} ${release.team.preservedCount === 1 ? 'local edit' : 'local edits'} kept`,
      )
    }
    const toolkit = shortCommit(release.team.toolkitHash)
    if (toolkit) {
      teamParts.push(`toolkit ${toolkit}`)
    }
  }

  return (
    <section
      className={styles.panel}
      aria-label="Aico release"
      data-testid="aico-release-panel"
    >
      <div className={styles.head}>
        <strong className={styles.title}>
          Aico
          {host
            ? ` · ${host}`
            : linked?.local?.name
              ? ` · ${linked.local.name}`
              : ''}
        </strong>
        <span
          className={`status-chip ${badge.tone}`}
          data-state={badge.dataState}
          data-testid="aico-release-state"
        >
          {badge.dataState === 'Disabled' && release.managedByWorkstation
            ? 'Hosted'
            : badge.dataState === 'Disabled' &&
                release.installKind === 'workstation'
              ? 'Manual deployment'
              : badge.label}
        </span>
      </div>

      <div className={styles.metaBlock}>
        {(installedText || showAvailable) && (
          <div
            className={styles.versionLine}
            data-testid="aico-release-version"
          >
            {installedText && <span>Version {installedText} installed</span>}
            {installedText && showAvailable && ' '}
            {showAvailable && (
              <span className={styles.available}>
                {availableText === 'New build'
                  ? 'New build'
                  : `Version ${availableText}`}{' '}
                available
              </span>
            )}
          </div>
        )}
        {release.detail && !opRunning && !aico.loadError && showDetail && (
          <p className={styles.detailText}>{release.detail}</p>
        )}
        {host && isPinned && (
          <p className={styles.detailText}>
            Unpin this version in the VM’s local Aico to resume updates.
          </p>
        )}
        {release.checkedAt &&
          Number.isFinite(Date.parse(release.checkedAt)) && (
            <small className={styles.checkedAt}>
              Checked {localTime(release.checkedAt)}
            </small>
          )}
      </div>

      {aico.loadError && (
        <div className={styles.errorBanner} role="alert">
          Couldn’t refresh Aico. Showing the last result.{' '}
          <button
            className="lantern-btn small"
            type="button"
            onClick={() => void aico.refresh()}
          >
            Try again
          </button>
        </div>
      )}

      <details className={styles.details}>
        <summary>Version details</summary>
        <div className={styles.detailBody}>
          {release.installedCommit && (
            <span className={styles.mono}>
              Installed build {shortCommit(release.installedCommit)}
            </span>
          )}
          {release.toolsCommit && (
            <span>CLI tools · {shortCommit(release.toolsCommit)}</span>
          )}
          {release.syncCommit && (
            <span>Hub sync target · {shortCommit(release.syncCommit)}</span>
          )}
          {showAvailable && release.availableCommit && (
            <span>Available build {shortCommit(release.availableCommit)}</span>
          )}
          {release.platform && <span>Platform · {release.platform}</span>}
          {release.enabled && release.source === 'directory' && (
            <p className={styles.detailText}>
              Aico checks a local folder. New releases must be added to that
              folder.
            </p>
          )}
          {release.enabled && release.source === 'github' && (
            <p className={styles.detailText}>
              Signed releases from private GitHub
            </p>
          )}
          {release.source === 'unknown' && (
            <p className={styles.detailText}>
              Aico couldn’t identify the update source.
            </p>
          )}
          {release.detail && !showDetail && (
            <p className={styles.detailText}>{release.detail}</p>
          )}
          {release.activeOp?.status === 'done' &&
            release.activeOp.detail &&
            release.activeOp.detail !== release.detail && (
              <p className={styles.detailText}>{release.activeOp.detail}</p>
            )}
          {release.team && (
            <div className={styles.teamCard} data-testid="aico-team-baseline">
              <div className={styles.teamLine}>
                {teamParts.length > 0 ? (
                  <span>{teamParts.join(' · ')}</span>
                ) : (
                  <span>Team rules not yet reported</span>
                )}
              </div>
              <p className={styles.teamHint}>
                Personal memories and local edits stay on this machine.
              </p>
            </div>
          )}
        </div>
      </details>
      {opRunning && (
        <div
          className={styles.opBanner}
          role="status"
          aria-live="polite"
          data-testid="aico-release-op-banner"
        >
          <RefreshCw size={14} className={styles.opIcon} aria-hidden="true" />
          <span>
            {host && aico.reconnecting
              ? 'Reconnecting to the VM… Last reported version shown.'
              : runningMessage(release.activeOp?.action, aico.reconnecting)}
          </span>
        </div>
      )}

      {!opRunning &&
        release.activeOp?.status === 'done' &&
        release.activeOp.action !== 'install-when-idle' &&
        release.activeOp.detail !== release.detail &&
        release.activeOp.detail && (
          <p
            className={styles.opDone}
            role="status"
            data-testid="aico-release-op-done"
          >
            {release.activeOp.action === 'check'
              ? 'Check complete'
              : release.activeOp.action === 'rollback'
                ? 'Rollback complete'
                : release.activeOp.action === 'cancel-install'
                  ? 'Scheduled install canceled'
                  : 'Update complete'}
          </p>
        )}

      {!opRunning && release.activeOp?.status === 'failed' && (
        <div
          className={styles.errorBanner}
          role="alert"
          data-testid="aico-release-op-error"
        >
          {release.activeOp.detail ||
            (release.activeOp.action === 'check'
              ? 'The last Aico check didn’t finish.'
              : 'The last Aico update didn’t finish. Check the installed version before trying again.')}
        </div>
      )}

      {aico.actionError && (
        <div
          className={styles.errorBanner}
          role="alert"
          data-testid="aico-release-action-error"
        >
          {aico.actionError}
        </div>
      )}

      {release.queuedInstall && (
        <div className={styles.pinActive}>
          <div className={styles.pinActiveBody} role="status">
            <strong>
              Version {releaseNumber(release.queuedInstall.id)} scheduled
            </strong>
            <span className={styles.pinReasonText}>
              {isPinned
                ? 'Paused while updates are pinned.'
                : 'Aico will install this release once local sessions finish.'}
            </span>
          </div>
          <button
            type="button"
            className="lantern-btn small ghost"
            disabled={controlsDisabled}
            onClick={() =>
              void aico.triggerOp(
                'cancel-install',
                release.queuedInstall?.digest,
              )
            }
          >
            Cancel scheduled install
          </button>
        </div>
      )}

      <div className={styles.modeRow}>
        {(showSegmentedModes || host) && (
          <span className={styles.modeLabel}>Update mode</span>
        )}
        {host ? (
          <span className={styles.modeBadge}>
            {release.managedByWorkstation
              ? installKindNote(release)
              : updateModeLabel[release.mode]}
          </span>
        ) : showSegmentedModes ? (
          <div
            className={styles.seg}
            role="group"
            aria-label="Aico update mode"
            data-testid="aico-mode-selector"
          >
            {(
              [
                { id: 'auto', label: 'Auto' },
                { id: 'manual', label: 'Manual' },
                { id: 'pinned', label: 'Pinned' },
              ] as const
            ).map((option) => {
              const pressed =
                option.id === 'pinned'
                  ? isPinned
                  : !isPinned && release.mode === option.id
              return (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={pressed}
                  disabled={controlsDisabled}
                  data-testid={`aico-mode-${option.id}`}
                  className={`${styles.segBtn} ${pressed ? styles.segBtnActive : ''}`}
                  onClick={() => void handleModeClick(option.id)}
                >
                  {option.id === 'pinned' && (
                    <Pin size={11} aria-hidden="true" />
                  )}
                  {option.label}
                </button>
              )
            })}
          </div>
        ) : (
          <div className={styles.modeBadge} data-testid="aico-mode-badge">
            <span>{installKindNote(release)}</span>
            {isPinned ? (
              <button
                type="button"
                className="lantern-btn small"
                disabled={controlsDisabled}
                data-testid="aico-unpin-btn"
                onClick={() => void handleUnpin()}
              >
                Unpin
              </button>
            ) : (
              <button
                type="button"
                className="lantern-btn small"
                disabled={controlsDisabled}
                data-testid="aico-pin-btn"
                onClick={openPinForm}
              >
                <Pin size={12} aria-hidden="true" />
                Pin this version
              </button>
            )}
          </div>
        )}
      </div>

      {isPinned && !host && !pinFormOpen && (
        <div className={styles.pinActive} data-testid="aico-pin-summary">
          <div className={styles.pinActiveBody}>
            <strong>
              Pinned
              {release.pinnedVersion
                ? ` on version ${releaseNumber(release.pinnedVersion)}`
                : ''}
            </strong>
            {release.pinReason ? (
              <span className={styles.pinReasonText}>{release.pinReason}</span>
            ) : (
              <span className={styles.pinReasonText}>
                Automatic and remote updates stay paused until you unpin.
              </span>
            )}
          </div>
          <button
            type="button"
            className="lantern-btn small ghost"
            disabled={controlsDisabled}
            data-testid="aico-pin-edit-note"
            onClick={openPinForm}
          >
            {release.pinReason ? 'Edit note' : 'Add note'}
          </button>
        </div>
      )}

      {pinFormOpen && (
        <form
          className={styles.pinForm}
          data-testid="aico-pin-form"
          onSubmit={(event) => void handlePinSubmit(event)}
        >
          <label className={styles.pinFieldLabel}>
            <span className={styles.pinFieldHead}>
              <span>Pin reason (optional)</span>
              {pinDraft.length > 110 && (
                <span className={styles.charCount}>
                  {pinDraft.length}/{PIN_REASON_MAX_LENGTH}
                </span>
              )}
            </span>
            <input
              ref={pinInputRef}
              type="text"
              className={styles.pinInput}
              value={pinDraft}
              maxLength={PIN_REASON_MAX_LENGTH}
              placeholder="Staying on v3 during client demo"
              data-testid="aico-pin-reason-input"
              onChange={(event) => setPinDraft(event.target.value)}
            />
          </label>
          <p className={styles.teamHint}>
            Automatic and remote updates pause while pinned. This note stays on
            this machine.
          </p>
          <div className={styles.actions}>
            <button
              type="submit"
              className="lantern-btn small primary"
              disabled={controlsDisabled}
              data-testid="aico-pin-save"
            >
              {aico.modeBusy
                ? 'Saving…'
                : isPinned
                  ? 'Save note'
                  : 'Pin this version'}
            </button>
            <button
              type="button"
              className="lantern-btn small ghost"
              disabled={aico.modeBusy}
              onClick={() => setPinFormOpen(false)}
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {(release.enabled || showRollbackButton || host) && (
        <div className={styles.actions}>
          {host && (
            <button
              type="button"
              className="lantern-btn small"
              disabled={aico.opBusy}
              onClick={() => void aico.refresh()}
            >
              Refresh status
            </button>
          )}
          {release.enabled && (
            <button
              type="button"
              className="lantern-btn small"
              disabled={controlsDisabled}
              data-testid="aico-release-check"
              onClick={() => {
                setConfirmRollback(false)
                void aico.triggerOp('check')
              }}
            >
              <RefreshCw size={12} aria-hidden="true" />
              Check for Aico updates
            </button>
          )}

          {showUpdateButton && (
            <button
              type="button"
              className={`lantern-btn small ${
                release.state === 'Ready to update' &&
                !isPinned &&
                !updateBlockedByBusy
                  ? 'primary'
                  : ''
              }`}
              disabled={updateDisabled}
              data-testid="aico-release-update"
              onClick={() => {
                setConfirmRollback(false)
                void aico.triggerOp(
                  'update',
                  release.availableDigest ?? undefined,
                )
              }}
            >
              Update now
            </button>
          )}

          {showUpdateButton && queueDigest && (
            <button
              type="button"
              className={`lantern-btn small ${updateBlockedByBusy ? 'primary' : ''}`}
              disabled={controlsDisabled}
              onClick={() => {
                setConfirmRollback(false)
                void aico.triggerOp('install-when-idle', queueDigest)
              }}
            >
              Install when idle
            </button>
          )}

          {showRollbackButton && (
            <button
              type="button"
              className="lantern-btn small ghost"
              disabled={controlsDisabled || hasSessions}
              data-testid="aico-release-rollback"
              onClick={() => setConfirmRollback((prev) => !prev)}
            >
              <RotateCcw size={12} aria-hidden="true" />
              Roll back
            </button>
          )}
        </div>
      )}

      {hasSessions &&
        !release.queuedInstall &&
        !isPinned &&
        (showUpdateButton || showRollbackButton) && (
          <p className={styles.busyNote} data-testid="aico-release-busy-note">
            {release.busySessions} open{' '}
            {release.busySessions === 1 ? 'session' : 'sessions'} including idle
            ones.{' '}
            {showUpdateButton && queueDigest
              ? release.supportsLiveUpdate
                ? 'Aico checks that sessions can stay open before updating. You may reconnect briefly.'
                : 'Install when idle keeps them open and updates Aico after they close.'
              : showRollbackButton
                ? 'Roll back is available after they close.'
                : 'Aico can update after they close.'}
          </p>
        )}

      {confirmRollback && showRollbackButton && (
        <div
          className={styles.confirmBox}
          role="region"
          aria-label="Confirm Aico rollback"
          data-testid="aico-release-rollback-confirm"
        >
          <p>
            Roll back to the previous Aico version? Aico will briefly restart
            and reconnect.
          </p>
          <div className={styles.actions}>
            <button
              type="button"
              className="lantern-btn small danger"
              disabled={controlsDisabled || hasSessions}
              data-testid="aico-release-rollback-confirm-btn"
              onClick={() => {
                setConfirmRollback(false)
                void aico.triggerOp('rollback')
              }}
            >
              Confirm rollback
            </button>
            <button
              type="button"
              className="lantern-btn small ghost"
              onClick={() => setConfirmRollback(false)}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {linked &&
        !linked.unavailable &&
        (linked.peers.length > 0 || Boolean(linked.error)) && (
          <div className={styles.peersSection} data-testid="linked-installs">
            <h4 className="lantern-sec">
              Linked machines{' '}
              {linked.peers.length > 0 && (
                <span className="n">{linked.peers.length}</span>
              )}
            </h4>
            {linked.error && (
              <div
                className={styles.errorBanner}
                role="alert"
                data-testid="linked-installs-error"
              >
                {linked.error}{' '}
                <button
                  type="button"
                  className="lantern-btn small"
                  onClick={() => void linked.refresh()}
                >
                  Try again
                </button>
              </div>
            )}
            {linked.peers.length > 0 && (
              <ul className={styles.peerList} aria-label="Linked machines">
                {linked.peers.map((peer) => (
                  <LinkedMachine key={peer.name} peer={peer} linked={linked} />
                ))}
              </ul>
            )}
          </div>
        )}
    </section>
  )
}

function LinkedMachine({
  peer,
  linked,
}: {
  peer: LinkedPeerRelease
  linked: UseLinkedReleasesResult
}) {
  const drift = peerDriftBadge(peer)
  const update = peerUpdateState(
    peer,
    linked.busyHost,
    linked.peerErrors[peer.name],
  )
  const maintenance =
    peer.drift === 'current' && !update.updating && !update.error
  const showVersion =
    peer.drift !== 'checking' &&
    (peer.installedSequence !== null ||
      !!peer.installedCommit ||
      !!peer.health?.release.sequence ||
      !!peer.health?.release.commit)
  const noteId = `linked-peer-reason-${peer.name}`
  const action = update.show && (
    <button
      type="button"
      className={`lantern-btn small ${peer.drift === 'behind' && !update.reason ? 'primary' : ''}`}
      disabled={update.updating || Boolean(update.reason || linked.error)}
      aria-busy={update.updating || undefined}
      aria-describedby={update.reason ? noteId : undefined}
      data-testid={`linked-peer-update-${peer.name}`}
      onClick={() => void linked.triggerPeerUpdate(peer.name)}
    >
      {update.label}
    </button>
  )
  const lastMode =
    !peer.online &&
    !peer.mode &&
    peer.hostState !== 'identity_changed' &&
    peer.health?.release.mode
  const op = peer.activeOp
  return (
    <li
      className={`${styles.peerRow} ${!peer.online ? styles.peerOff : ''}`}
      data-testid={`linked-peer-${peer.name}`}
    >
      <div className={styles.peerMain}>
        <div className={styles.peerTop}>
          <span className={styles.peerName}>{peer.hostname || peer.name}</span>
          <span
            className={`status-chip ${drift.tone}`}
            title={drift.title}
            data-drift={drift.drift}
            data-testid={`linked-peer-drift-${peer.name}`}
          >
            {drift.label}
          </span>
        </div>
        <div className={styles.peerMeta}>
          <span>{peerKindLabel(peer.kind)}</span>
          {showVersion && <span>{peerVersionText(peer)}</span>}
          {peer.online &&
            peer.drift === 'behind' &&
            peer.available &&
            !peer.managedByOwner && (
              <span className={styles.available}>
                · Version {releaseNumber(peer.available)} available
              </span>
            )}
          {peer.managedByOwner && peer.pinReason && (
            <span>· {peer.pinReason}</span>
          )}
        </div>
        {peer.online && !peer.managedByOwner && peer.drift === 'behind' && (
          <p
            className={styles.peerNote}
            data-testid={`linked-peer-note-${peer.name}`}
          >
            Update from this machine’s own Aico.
          </p>
        )}
        {update.show && !maintenance && !update.updating && !update.reason && (
          <p className={styles.peerNote}>
            {peer.drift === 'different' && linked.local?.commit
              ? `Installs hub build ${shortCommit(linked.local.commit)} and tools. Aico may restart.`
              : 'Includes hub tools. Aico may restart.'}
          </p>
        )}
        {update.show && update.reason && (
          <p id={noteId} className={styles.peerNote}>
            {update.reason}
          </p>
        )}
        {update.updating && (
          <p
            className={styles.peerStatus}
            role="status"
            data-testid={`linked-peer-op-${peer.name}`}
          >
            {update.progress}
          </p>
        )}
        {update.error && (
          <p
            className={styles.peerError}
            role="alert"
            data-testid={`linked-peer-error-${peer.name}`}
          >
            {update.error}
          </p>
        )}
      </div>
      {!maintenance && action && (
        <div className={styles.peerRight}>{action}</div>
      )}
      <details className={styles.details}>
        <summary aria-label={`Details for ${peer.hostname || peer.name}`}>
          Details
        </summary>
        <div className={styles.detailBody}>
          {peer.installedCommit &&
            peer.installedSequence !== null &&
            peer.drift !== 'checking' && (
              <span>
                {peer.online ? 'Build' : 'Last build'}{' '}
                {shortCommit(peer.installedCommit)}
              </span>
            )}
          {peer.online &&
            !peer.installedCommit &&
            !showVersion &&
            peer.drift !== 'checking' && <span>{peerVersionText(peer)}</span>}
          {peer.mode && !(peer.managedByOwner && peer.mode === 'disabled') && (
            <span>{updateModeLabel[peer.mode]}</span>
          )}
          {lastMode && (
            <span>Last reported mode · {updateModeLabel[lastMode]}</span>
          )}
          {peer.teamVersion !== null && (
            <span>Team rules v{peer.teamVersion}</span>
          )}
          {peer.kind === 'worker' && <span>Tether only</span>}
          {!peer.managedByOwner && (
            <span data-testid={`linked-peer-note-details-${peer.name}`}>
              Managed on that machine
            </span>
          )}
          {peer.checkedAt && Number.isFinite(Date.parse(peer.checkedAt)) && (
            <span>Last release check · {localTime(peer.checkedAt)}</span>
          )}
          {peer.detail && <span>{peer.detail}</span>}
          {(op?.status === 'done' || op?.status === 'skipped') && op.detail && (
            <p
              className={styles.peerNote}
              data-testid={`linked-peer-op-done-${peer.name}`}
            >
              {op.status === 'skipped' ? 'Update skipped' : 'Last update'}
              {op.finishedAt ? ` · ${localTime(op.finishedAt)}` : ''} —{' '}
              {op.detail}
            </p>
          )}
          {maintenance && action && (
            <div className={styles.peerRight}>
              {action}
              <span>
                Applies the hub’s Aico build and tools. The machine’s Aico
                services may restart.
              </span>
            </div>
          )}
        </div>
      </details>
    </li>
  )
}
