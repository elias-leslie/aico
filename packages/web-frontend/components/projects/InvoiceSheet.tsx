'use client'

import { AlertTriangle, FileText, RefreshCw, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  type BehindPeer,
  formatDateLong,
  formatSyncTimestamp,
  type InvoicePreviewResult,
  type InvoiceSnapshot,
  type TimePerson,
} from '@/lib/api/time'
import { useIssueInvoice, usePreviewInvoice } from '@/lib/hooks/use-time'
import { InvoiceView } from './InvoiceView'
import styles from './ProjectTimeTab.module.css'

/**
 * Slide-over sheet for creating & previewing a new frozen-snapshot invoice
 * (with peer watermark validation) or viewing/printing an already-issued invoice.
 */
export function InvoiceSheet({
  projectId,
  projectName,
  defaultClient,
  initialStart,
  initialEnd,
  people,
  existingInvoice = null,
  onClose,
}: {
  projectId: string
  projectName: string
  defaultClient: string | null
  initialStart: string
  initialEnd: string
  people: readonly TimePerson[]
  existingInvoice?: InvoiceSnapshot | null
  onClose: () => void
}) {
  const [rangeStart, setRangeStart] = useState(initialStart)
  const [rangeEnd, setRangeEnd] = useState(initialEnd)
  const [selectedPeople, setSelectedPeople] = useState<string[]>(() =>
    people.map((p) => p.email),
  )
  const [includeDrafts, setIncludeDrafts] = useState(true)
  const [clientName, setClientName] = useState(defaultClient ?? projectName)
  const [preview, setPreview] = useState<InvoicePreviewResult | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [issued, setIssued] = useState<InvoiceSnapshot | null>(existingInvoice)
  const [issueError, setIssueError] = useState<string | null>(null)
  const [issueBehindPeers, setIssueBehindPeers] = useState<BehindPeer[] | null>(
    null,
  )

  const previewMut = usePreviewInvoice(projectId)
  const issueMut = useIssueInvoice(projectId)
  const panelRef = useRef<HTMLDivElement>(null)

  const runPreview = useCallback(
    async (opts: {
      start: string
      end: string
      emails: string[]
      drafts: boolean
      client: string
    }) => {
      setPreviewError(null)
      setIssueError(null)
      setIssueBehindPeers(null)
      if (people.length > 1 && opts.emails.length === 0) {
        setPreview({ ok: false, error: 'no_billable_entries' })
        return
      }
      try {
        const res = await previewMut.mutateAsync({
          range_start: opts.start,
          range_end: opts.end,
          ...(people.length > 1 && opts.emails.length < people.length
            ? { people: opts.emails }
            : {}),
          include_drafts: opts.drafts,
          client: { name: opts.client.trim() || projectName },
        })
        setPreview(res)
      } catch (err) {
        setPreview(null)
        setPreviewError(
          err instanceof Error ? err.message : 'Couldn’t preview invoice',
        )
      }
    },
    [people.length, previewMut.mutateAsync, projectName],
  )

  useEffect(() => {
    panelRef.current?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !issueMut.isPending) {
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose, issueMut.isPending])

  useEffect(() => {
    if (issued) return
    void runPreview({
      start: rangeStart,
      end: rangeEnd,
      emails: selectedPeople,
      drafts: includeDrafts,
      client: clientName,
    })
  }, [
    issued,
    rangeStart,
    rangeEnd,
    selectedPeople,
    includeDrafts,
    clientName,
    runPreview,
  ])

  const togglePerson = (email: string) => {
    setSelectedPeople((prev) =>
      prev.includes(email) ? prev.filter((e) => e !== email) : [...prev, email],
    )
  }

  const handleIssue = async () => {
    setIssueError(null)
    setIssueBehindPeers(null)
    if (people.length > 1 && selectedPeople.length === 0) return
    const res = await issueMut.mutateAsync({
      range_start: rangeStart,
      range_end: rangeEnd,
      ...(people.length > 1 && selectedPeople.length < people.length
        ? { people: selectedPeople }
        : {}),
      include_drafts: includeDrafts,
      client: { name: clientName.trim() || projectName },
    })
    if (res.ok) {
      setIssued(res.invoice)
      return
    }
    if (res.error === 'peer_watermark_behind' && res.peers) {
      setIssueBehindPeers(res.peers)
    }
    setIssueError(res.detail)
  }

  const behindPeers =
    issueBehindPeers ??
    (preview && !preview.ok && preview.error === 'peer_watermark_behind'
      ? preview.peers
      : null)

  const noPeopleSelected = people.length > 1 && selectedPeople.length === 0

  const canIssue =
    !issued &&
    !noPeopleSelected &&
    !previewMut.isPending &&
    !issueMut.isPending &&
    Boolean(preview?.ok) &&
    !behindPeers

  return (
    <div
      className={styles.sheetScrim}
      onClick={(e) => {
        if (e.target === e.currentTarget && !issueMut.isPending) onClose()
      }}
    >
      <div
        ref={panelRef}
        className={styles.sheetPanel}
        role="dialog"
        aria-modal="true"
        aria-label={issued ? `Invoice ${issued.number}` : 'Create invoice'}
        tabIndex={-1}
      >
        <div className={styles.sheetHead} data-no-print="true">
          <h2 className={styles.sheetTitle}>
            <FileText size={17} aria-hidden="true" />
            {issued ? issued.number : 'Create invoice'}
          </h2>
          <button
            type="button"
            className="lantern-btn small ghost"
            aria-label="Close invoice sheet"
            onClick={onClose}
            disabled={issueMut.isPending}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className={styles.sheetBody}>
          {issued ? (
            <InvoiceView invoice={issued} showStandaloneLink />
          ) : (
            <>
              <div className={styles.configBox} data-no-print="true">
                <div className={styles.addGrid}>
                  <label className={styles.field}>
                    <span className={styles.fieldLabel}>Period start</span>
                    <input
                      type="date"
                      className={styles.input}
                      value={rangeStart}
                      onChange={(e) => setRangeStart(e.target.value)}
                    />
                  </label>
                  <label className={styles.field}>
                    <span className={styles.fieldLabel}>Period end</span>
                    <input
                      type="date"
                      className={styles.input}
                      value={rangeEnd}
                      onChange={(e) => setRangeEnd(e.target.value)}
                    />
                  </label>
                  <label className={styles.field}>
                    <span className={styles.fieldLabel}>Client</span>
                    <input
                      type="text"
                      className={styles.input}
                      value={clientName}
                      onChange={(e) => setClientName(e.target.value)}
                      placeholder={projectName}
                    />
                  </label>
                </div>

                {people.length > 1 && (
                  <div className={styles.field}>
                    <span className={styles.fieldLabel}>People included</span>
                    <div className={styles.peopleBar}>
                      {people.map((person) => {
                        const checked = selectedPeople.includes(person.email)
                        return (
                          <label
                            key={person.email}
                            className={styles.checkLabel}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => togglePerson(person.email)}
                            />
                            {person.name}
                          </label>
                        )
                      })}
                    </div>
                  </div>
                )}

                <div className={styles.addFoot}>
                  <label className={styles.checkLabel}>
                    <input
                      type="checkbox"
                      checked={includeDrafts}
                      onChange={(e) => setIncludeDrafts(e.target.checked)}
                    />
                    Include draft entries
                  </label>
                  <span className={styles.spacer} />
                  <button
                    type="button"
                    className="lantern-btn small ghost"
                    onClick={() =>
                      void runPreview({
                        start: rangeStart,
                        end: rangeEnd,
                        emails: selectedPeople,
                        drafts: includeDrafts,
                        client: clientName,
                      })
                    }
                    disabled={previewMut.isPending}
                  >
                    <RefreshCw size={12} aria-hidden="true" />
                    Refresh check
                  </button>
                </div>
              </div>

              {behindPeers && behindPeers.length > 0 && (
                <div className={styles.watermarkWarn} role="alert">
                  <div className={styles.watermarkWarnTitle}>
                    <AlertTriangle size={15} aria-hidden="true" />
                    Waiting for collaborator sync past{' '}
                    {formatDateLong(rangeEnd)}
                  </div>
                  <span>
                    One or more contributors haven’t synced past the end of this
                    period yet (their device may be off). Wait for sync before
                    closing the period.
                  </span>
                  <ul className={styles.watermarkList}>
                    {behindPeers.map((peer) => (
                      <li key={peer.email ?? peer.id}>
                        <strong>{peer.name || peer.email || peer.id}</strong> —{' '}
                        {peer.synced_at
                          ? `last synced ${formatSyncTimestamp(peer.synced_at)}`
                          : 'not synced yet'}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {previewError && (
                <p className={styles.errorText} role="alert">
                  {previewError}
                </p>
              )}

              {issueError && !behindPeers && (
                <p className={styles.errorText} role="alert">
                  {issueError}
                </p>
              )}

              {previewMut.isPending && (
                <p className={styles.totalsMuted}>Checking entries and sync…</p>
              )}

              {noPeopleSelected && (
                <div className={styles.emptyBox}>
                  <span>
                    Select at least one person to include on this invoice.
                  </span>
                </div>
              )}

              {!noPeopleSelected &&
                preview &&
                !preview.ok &&
                preview.error === 'no_billable_entries' && (
                  <div className={styles.emptyBox}>
                    <span>No billable entries found in this period.</span>
                  </div>
                )}

              {preview && !preview.ok && preview.error === 'invalid_range' && (
                <p className={styles.errorText} role="alert">
                  {preview.detail}
                </p>
              )}

              {preview?.ok && (
                <InvoiceView invoice={preview.invoice} isPreview />
              )}
            </>
          )}
        </div>

        <div className={styles.sheetFoot} data-no-print="true">
          <button
            type="button"
            className="lantern-btn small ghost"
            onClick={onClose}
            disabled={issueMut.isPending}
          >
            {issued ? 'Done' : 'Cancel'}
          </button>
          {!issued && (
            <button
              type="button"
              className="lantern-btn small primary"
              onClick={() => void handleIssue()}
              disabled={!canIssue}
            >
              {issueMut.isPending ? 'Issuing…' : 'Issue invoice'}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
