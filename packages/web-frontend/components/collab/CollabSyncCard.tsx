'use client'

import { GitBranch, KeyRound, RefreshCw, Settings2 } from 'lucide-react'
import { type FormEvent, useEffect, useState } from 'react'
import {
  type CollabStateSyncStatus,
  triggerCollabStateSync,
  updateCollabStateSync,
} from '@/lib/api/collab'
import { Actions, type Chip, Form, Notice, Quiet } from '../settings/kit'
import styles from './CollaboratorsPage.module.css'

export interface CollabSyncCardProps {
  status: CollabStateSyncStatus | null | undefined
  onUpdated: (status: CollabStateSyncStatus) => void
}

function syncChip(state: CollabStateSyncStatus['state']): {
  chip: Chip
  label: string
} {
  // Off is just off ([G:bfa865f3]): unconfigured/off/stale stay calm, never failed or late.
  if (state === 'synced') return { chip: 'ok', label: 'synced' }
  if (state === 'stale') return { chip: 'off', label: 'queued' }
  if (state === 'off') return { chip: 'off', label: 'off' }
  return { chip: 'off', label: 'unconfigured' }
}

function formatShortTime(iso: string | null): string {
  if (!iso) return 'not synced yet'
  const diffMs = Math.max(0, Date.now() - Date.parse(iso))
  const mins = Math.floor(diffMs / 60_000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}

export function CollabSyncCard({ status, onUpdated }: CollabSyncCardProps) {
  const [editing, setEditing] = useState(false)
  const [repoUrl, setRepoUrl] = useState(status?.repoUrl ?? '')
  const [branch, setBranch] = useState(status?.branch ?? 'main')
  const [patLoginName, setPatLoginName] = useState(
    status?.patLoginName ?? 'aico-collab-state-pat',
  )
  const [personId, setPersonId] = useState(status?.personId ?? '')
  const [busy, setBusy] = useState<'save' | 'sync' | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!status) return
    setRepoUrl(status.repoUrl ?? '')
    setBranch(status.branch)
    setPatLoginName(status.patLoginName)
    setPersonId(status.personId)
  }, [status])

  if (!status) return null

  const badge = syncChip(status.state)
  const isOk = status.state === 'synced'
  const attention =
    error ||
    (status.configured &&
      !isOk &&
      (status.pendingPush ||
        (status.repoUrl?.startsWith('https:') && !status.patConfigured)))

  const handleSave = async (event: FormEvent) => {
    event.preventDefault()
    setBusy('save')
    setError('')
    try {
      const res = await updateCollabStateSync({
        repoUrl: repoUrl.trim() || null,
        branch: branch.trim() || 'main',
        patLoginName: patLoginName.trim() || 'aico-collab-state-pat',
        personId: personId.trim() || undefined,
      })
      onUpdated(res.status)
      setEditing(false)
    } catch (err) {
      setError((err as Error).message || 'Could not save state sync settings')
    } finally {
      setBusy(null)
    }
  }

  const handleRunSync = async () => {
    setBusy('sync')
    setError('')
    try {
      const res = await triggerCollabStateSync()
      onUpdated(res.status)
    } catch (err) {
      setError((err as Error).message || 'Could not run sync')
    } finally {
      setBusy(null)
    }
  }

  return (
    <section className={styles.syncCard} aria-label="Collaboration state sync">
      <div className={styles.syncHead}>
        <span className={styles.syncTitle}>
          <GitBranch
            size={15}
            className={styles.syncTitleIcon}
            aria-hidden="true"
          />
          Sync between hubs
        </span>
        <span className={`status-chip ${badge.chip}`} title={status.detail}>
          {attention
            ? 'Sync needs attention'
            : !status.configured
              ? 'Local only'
              : status.lastSyncAt
                ? `Last synced ${formatShortTime(status.lastSyncAt)}`
                : badge.label}
        </span>

        <div className={styles.syncHeadActions}>
          {status.configured && (
            <button
              type="button"
              className="lantern-btn small"
              disabled={busy !== null}
              onClick={() => void handleRunSync()}
            >
              <RefreshCw size={13} aria-hidden="true" />
              {busy === 'sync' ? 'Syncing…' : 'Sync now'}
            </button>
          )}
          <button
            type="button"
            className="lantern-btn small"
            aria-expanded={editing}
            onClick={() => setEditing((v) => !v)}
          >
            <Settings2 size={13} aria-hidden="true" />
            {editing ? 'Close' : 'Configure'}
          </button>
        </div>
      </div>

      <Quiet>
        A separate private repository can share reviews, time, expenses,
        invoices, designs and encrypted project secrets.
      </Quiet>
      {editing && (
        <div className={styles.syncMeta}>
          <span>
            <span
              className={`${styles.syncDot} ${isOk ? styles.syncDotOk : styles.syncDotOff}`}
              aria-hidden="true"
            />
            {status.configured ? (
              <span className={styles.syncMono}>{status.repoUrl}</span>
            ) : (
              <span>No private state repo configured · local only</span>
            )}
          </span>
          {status.configured && (
            <>
              <span>
                Branch: <span className={styles.syncMono}>{status.branch}</span>
              </span>
              <span>Last sync: {formatShortTime(status.lastSyncAt)}</span>
              <span>
                <KeyRound
                  size={12}
                  className={styles.keyIcon}
                  aria-hidden="true"
                />
                {status.patConfigured
                  ? `PAT ready (${status.patLoginName})`
                  : `Store PAT "${status.patLoginName}" in Logins`}
              </span>
            </>
          )}
        </div>
      )}

      {status.configured && status.state !== 'synced' && (
        <Quiet role="status">{status.detail}</Quiet>
      )}

      {attention && status.lastSyncAt && (
        <Quiet>Last synced {formatShortTime(status.lastSyncAt)}</Quiet>
      )}
      {error && <Notice failed>{error}</Notice>}

      {editing && (
        <div className={styles.syncFormWrap}>
          <Form onSubmit={(e) => void handleSave(e)}>
            <label className={styles.fullSpan}>
              <span>Private state repository URL (HTTPS, no token in URL)</span>
              <input
                type="url"
                value={repoUrl}
                placeholder="https://github.com/org/aico-collab-state.git"
                onChange={(e) => setRepoUrl(e.target.value)}
              />
            </label>
            <label>
              <span>Branch</span>
              <input
                type="text"
                value={branch}
                placeholder="main"
                onChange={(e) => setBranch(e.target.value)}
              />
            </label>
            <label>
              <span>Your sync folder ID</span>
              <input
                type="text"
                value={personId}
                placeholder="kasadis"
                onChange={(e) => setPersonId(e.target.value)}
              />
            </label>
            <label className={styles.fullSpan}>
              <span>Token saved in Logins (PAT) · enter the login name</span>
              <input
                type="text"
                value={patLoginName}
                placeholder="aico-collab-state-pat"
                onChange={(e) => setPatLoginName(e.target.value)}
              />
            </label>
            <div className={styles.fullSpan}>
              <Actions>
                <button
                  type="submit"
                  className="lantern-btn primary small"
                  disabled={busy !== null}
                >
                  {busy === 'save' ? 'Saving…' : 'Save sync settings'}
                </button>
                <button
                  type="button"
                  className="lantern-btn small"
                  onClick={() => setEditing(false)}
                >
                  Cancel
                </button>
              </Actions>
            </div>
          </Form>
        </div>
      )}
    </section>
  )
}
