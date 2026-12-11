'use client'

import {
  Activity,
  Bot,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  FileDiff,
  FileText,
  GitCommitHorizontal,
  MessageSquare,
  Minus,
  Pencil,
  Plus,
  Settings,
  Trash2,
} from 'lucide-react'
import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react'
import {
  type ActivityEventKind,
  type AgentHoursDay,
  formatDayShort,
  formatDuration,
  formatMoney,
  formatTimeSpan,
  type InvoiceSnapshot,
  personInitials,
  type TimeEntryView,
  weekRange,
} from '@/lib/api/time'
import {
  useCreateTimeEntry,
  useDeleteTimeEntry,
  useProjectInvoices,
  useProjectTime,
  useUpdateTimeEntry,
} from '@/lib/hooks/use-time'
import { formatHourlyRate, type ProjectDetail } from '@/lib/projects'
import { InvoiceSheet } from './InvoiceSheet'
import styles from './ProjectTimeTab.module.css'

function SourceIcon({ kind }: { kind: ActivityEventKind }) {
  switch (kind) {
    case 'ws_input':
    case 'ws_visible':
      return (
        <span title="Session activity">
          <Activity size={13} aria-hidden="true" />
        </span>
      )
    case 'git_commit':
      return (
        <span title="Authored commits">
          <GitCommitHorizontal size={13} aria-hidden="true" />
        </span>
      )
    case 'change_review':
      return (
        <span title="Changes reviewed">
          <FileDiff size={13} aria-hidden="true" />
        </span>
      )
    case 'ask_answered':
    case 'chat_send':
      return (
        <span
          title={kind === 'ask_answered' ? 'Asks answered' : 'Chat messages'}
        >
          <MessageSquare size={13} aria-hidden="true" />
        </span>
      )
  }
}

function EntryRow({
  entry,
  roundMin,
  showPerson,
  canEdit,
  onAdjust,
  onToggleBillable,
  onToggleApprove,
  onSaveNote,
  onDelete,
  busy,
}: {
  entry: TimeEntryView
  roundMin: number
  showPerson: boolean
  canEdit: boolean
  onAdjust: (delta: number) => void
  onToggleBillable: () => void
  onToggleApprove: () => void
  onSaveNote: (note: string) => void
  onDelete: () => void
  busy: boolean
}) {
  const [editingNote, setEditingNote] = useState(false)
  const [draftNote, setDraftNote] = useState(entry.note)
  const noteInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (editingNote) noteInputRef.current?.focus()
  }, [editingNote])

  const locked = entry.status === 'invoiced' || entry.invoice_id !== null
  const editable = canEdit && !locked
  const statusClass =
    entry.status === 'approved'
      ? `${styles.chip} ${styles.chipApproved}`
      : entry.status === 'invoiced'
        ? `${styles.chip} ${styles.chipInvoiced}`
        : styles.chip

  const durTip = [
    `${entry.raw_minutes}m raw`,
    `${entry.billable_minutes}m rounded`,
    entry.adjustment_min !== 0
      ? `${entry.adjustment_min > 0 ? '+' : ''}${entry.adjustment_min}m adjusted`
      : null,
  ]
    .filter(Boolean)
    .join(' · ')

  const submitNote = (e: FormEvent) => {
    e.preventDefault()
    setEditingNote(false)
    if (draftNote.trim() !== entry.note) {
      onSaveNote(draftNote.trim())
    }
  }

  return (
    <div
      className={styles.entryRow}
      data-billable={entry.billable ? 'true' : 'false'}
      data-testid={`time-entry-${entry.id}`}
    >
      <div className={styles.entryMain}>
        <span className={styles.entryDate}>
          {formatDayShort(entry.started_at)}
        </span>
        <span className={styles.entryRange}>
          {formatTimeSpan(entry.started_at, entry.ended_at)}
        </span>
        <span className={styles.entryDur} title={durTip}>
          {formatDuration(entry.effective_minutes)}
        </span>
        <div className={styles.entryNoteCell}>
          {showPerson && (
            <span
              className={styles.avatar}
              title={entry.user_name || entry.user_email}
            >
              {personInitials(entry.user_name || entry.user_email)}
            </span>
          )}
          <span className={styles.sources}>
            {entry.source === 'agent' ? (
              <span title="Included agent time">
                <Bot size={13} aria-hidden="true" />
              </span>
            ) : entry.source === 'manual' ? (
              <span title="Manual entry">
                <Pencil size={12} aria-hidden="true" />
              </span>
            ) : (
              entry.sources.map((kind) => <SourceIcon key={kind} kind={kind} />)
            )}
          </span>
          {editingNote && editable ? (
            <form className={styles.noteEditForm} onSubmit={submitNote}>
              <input
                ref={noteInputRef}
                type="text"
                className={styles.noteInput}
                value={draftNote}
                onChange={(e) => setDraftNote(e.target.value)}
                placeholder="What did you work on?"
                aria-label="Time entry note"
                onBlur={submitNote}
              />
            </form>
          ) : (
            <button
              type="button"
              className={styles.noteBtn}
              disabled={!editable}
              onClick={() => {
                if (!editable) return
                setDraftNote(entry.note)
                setEditingNote(true)
              }}
              title={entry.note || (editable ? 'Add a note' : undefined)}
            >
              {entry.note ? (
                entry.note
              ) : (
                <span className={styles.notePlaceholder}>
                  {editable ? 'Add note…' : 'No note'}
                </span>
              )}
            </button>
          )}
        </div>
        <span
          className={statusClass}
          title={
            locked
              ? `Invoiced on ${entry.invoice_id ?? 'invoice'} · locked`
              : entry.status === 'approved'
                ? 'Approved for invoicing'
                : `Draft · rounded up to ${roundMin} minutes`
          }
        >
          {entry.status}
        </span>
      </div>

      <div className={styles.entryControls}>
        {editable && (
          <>
            <button
              type="button"
              className={styles.miniBtn}
              onClick={() => onAdjust(-roundMin)}
              disabled={busy || entry.effective_minutes - roundMin < 0}
              aria-label={`Subtract ${roundMin} minutes`}
            >
              <Minus size={11} aria-hidden="true" />
              {roundMin}m
            </button>
            <button
              type="button"
              className={styles.miniBtn}
              onClick={() => onAdjust(roundMin)}
              disabled={busy}
              aria-label={`Add ${roundMin} minutes`}
            >
              <Plus size={11} aria-hidden="true" />
              {roundMin}m
            </button>
            <button
              type="button"
              className={`${styles.miniBtn} ${entry.billable ? styles.miniBtnActive : ''}`}
              aria-pressed={entry.billable}
              onClick={onToggleBillable}
              disabled={busy}
            >
              {entry.billable ? 'Billable' : 'Non-billable'}
            </button>
            <button
              type="button"
              className={`${styles.miniBtn} ${entry.status === 'approved' ? styles.miniBtnActive : ''}`}
              onClick={onToggleApprove}
              disabled={busy}
            >
              <Check size={12} aria-hidden="true" />
              {entry.status === 'approved' ? 'Approved' : 'Approve'}
            </button>
            <button
              type="button"
              className={`${styles.miniBtn} ${styles.miniBtnDanger}`}
              onClick={onDelete}
              disabled={busy}
              aria-label="Delete time entry"
            >
              <Trash2 size={12} aria-hidden="true" />
            </button>
          </>
        )}
        {locked && (
          <span className={styles.totalsMuted}>
            Invoiced{entry.invoice_id ? ` · ${entry.invoice_id}` : ''}
          </span>
        )}
        <span className={styles.entryAmount}>
          {entry.billable ? formatMoney(entry.amount_cents) : 'Non-billable'}
        </span>
      </div>
    </div>
  )
}

/**
 * Project Time tab: week work blocks, unattended agent hours inclusion,
 * manual time logging, collaborator isolation, and owner invoicing.
 */
export function ProjectTimeTab({
  project,
  isOwner,
  onOpenSettings,
}: {
  project: ProjectDetail
  isOwner: boolean
  onOpenSettings: () => void
}) {
  const [weekOffset, setWeekOffset] = useState(0)
  const [personFilter, setPersonFilter] = useState<string>('')
  const [addingManual, setAddingManual] = useState(false)
  const [manualDate, setManualDate] = useState(() =>
    new Date().toISOString().slice(0, 10),
  )
  const [manualStart, setManualStart] = useState('09:00')
  const [manualMinutes, setManualMinutes] = useState('30')
  const [manualNote, setManualNote] = useState('')
  const [manualBillable, setManualBillable] = useState(true)
  const [manualError, setManualError] = useState<string | null>(null)
  const [invoiceSheetMode, setInvoiceSheetMode] = useState<
    null | { kind: 'create' } | { kind: 'view'; invoice: InvoiceSnapshot }
  >(null)

  const week = useMemo(() => weekRange(weekOffset), [weekOffset])

  const timeQuery = useProjectTime(project.id, {
    from: week.fromDate,
    to: week.toDate,
    person: isOwner && personFilter ? personFilter : undefined,
  })
  const invoicesQuery = useProjectInvoices(project.id, isOwner)
  const createMut = useCreateTimeEntry(project.id)
  const updateMut = useUpdateTimeEntry(project.id)
  const deleteMut = useDeleteTimeEntry(project.id)

  const billing = project.settings?.billing
  const summary = project.billingSummary
  const client =
    timeQuery.data?.billing.client ?? billing?.client ?? summary?.client ?? null
  const defaultRate =
    typeof timeQuery.data?.billing.rates.default === 'number'
      ? timeQuery.data.billing.rates.default
      : typeof billing?.rates.default === 'number'
        ? billing.rates.default
        : (summary?.defaultRate ?? null)
  const roundMin =
    timeQuery.data?.billing.round_min ??
    billing?.roundMin ??
    summary?.roundMin ??
    15
  const idleMin =
    timeQuery.data?.billing.idle_min ??
    billing?.idleMin ??
    summary?.idleMin ??
    5
  const rateText = formatHourlyRate(defaultRate)

  const data = timeQuery.data
  const entries = data?.entries ?? []
  const agentHours = data?.agent_hours ?? []
  const people = data?.people ?? []
  const invoices = invoicesQuery.data?.invoices ?? []
  const currentEmail = data?.current_user.email.toLowerCase() ?? ''
  const showPerson = isOwner && people.length > 1

  const handleManualSubmit = async (e: FormEvent) => {
    e.preventDefault()
    setManualError(null)
    const mins = Number(manualMinutes)
    if (!Number.isInteger(mins) || mins < 1 || mins > 1440) {
      setManualError('Enter duration in minutes (1–1440).')
      return
    }
    const isoStart = `${manualDate}T${manualStart || '09:00'}:00.000Z`
    if (Number.isNaN(Date.parse(isoStart))) {
      setManualError('Enter a valid date and start time.')
      return
    }
    try {
      await createMut.mutateAsync({
        started_at: isoStart,
        raw_minutes: mins,
        billable: manualBillable,
        source: 'manual',
        note: manualNote.trim(),
      })
      setManualNote('')
      setAddingManual(false)
    } catch (err) {
      setManualError(
        err instanceof Error ? err.message : 'Couldn’t save time entry',
      )
    }
  }

  const handleIncludeAgent = (item: AgentHoursDay) => {
    void createMut.mutateAsync({
      started_at: item.started_at,
      ended_at: item.ended_at,
      raw_minutes: item.unattended_minutes,
      source: 'agent',
      source_ref: `agent:${item.day}`,
      note: `Unattended agent work (${item.session_count} ${item.session_count === 1 ? 'run' : 'runs'})`,
      user_email: item.user_email,
    })
  }

  const busy = createMut.isPending || updateMut.isPending || deleteMut.isPending

  return (
    <section className={styles.wrap} aria-label="Time">
      <div className={styles.metaBar}>
        {client && <span className={styles.metaClient}>{client}</span>}
        {rateText && <span>{rateText}</span>}
        <span>{roundMin} min round-up</span>
        <span>{idleMin} min idle</span>
        {isOwner && (
          <button
            type="button"
            className="lantern-btn small ghost"
            onClick={onOpenSettings}
          >
            <Settings size={13} aria-hidden="true" />
            Billing settings
          </button>
        )}
      </div>

      <div className={styles.toolbar}>
        <div className={styles.seg} role="group" aria-label="Week range">
          <button
            type="button"
            className={styles.navBtn}
            aria-label="Previous week"
            onClick={() => setWeekOffset((w) => w - 1)}
          >
            <ChevronLeft size={15} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={styles.segBtn}
            data-active={weekOffset === 0 ? 'true' : undefined}
            onClick={() => setWeekOffset(0)}
          >
            This week
          </button>
          <button
            type="button"
            className={styles.segBtn}
            data-active={weekOffset === -1 ? 'true' : undefined}
            onClick={() => setWeekOffset(-1)}
          >
            Last week
          </button>
          <button
            type="button"
            className={styles.navBtn}
            aria-label="Next week"
            onClick={() => setWeekOffset((w) => w + 1)}
          >
            <ChevronRight size={15} aria-hidden="true" />
          </button>
        </div>

        <span className={styles.rangeLabel}>{week.label}</span>

        {data && (
          <span className={styles.totals}>
            {formatDuration(data.totals.billable_minutes)}
            {' · '}
            <span className={styles.totalsMuted}>
              {formatMoney(data.totals.billable_cents)}
            </span>
          </span>
        )}

        <span className={styles.spacer} />

        <div className={styles.actions}>
          <button
            type="button"
            className="lantern-btn small"
            onClick={() => setAddingManual((v) => !v)}
          >
            <Plus size={13} aria-hidden="true" />
            Add time
          </button>
          {isOwner && (
            <button
              type="button"
              className="lantern-btn small primary"
              onClick={() => setInvoiceSheetMode({ kind: 'create' })}
            >
              <FileText size={13} aria-hidden="true" />
              Create invoice
            </button>
          )}
        </div>
      </div>

      {isOwner && people.length > 1 && (
        <div
          className={styles.peopleBar}
          role="group"
          aria-label="Filter by person"
        >
          <button
            type="button"
            className={styles.personPill}
            data-active={personFilter === '' ? 'true' : undefined}
            onClick={() => setPersonFilter('')}
          >
            Everyone
          </button>
          {people.map((person) => (
            <button
              key={person.email}
              type="button"
              className={styles.personPill}
              data-active={personFilter === person.email ? 'true' : undefined}
              onClick={() => setPersonFilter(person.email)}
            >
              <span className={styles.avatar}>
                {personInitials(person.name)}
              </span>
              {person.name}
            </button>
          ))}
        </div>
      )}

      {addingManual && (
        <form
          className={styles.addForm}
          onSubmit={(e) => void handleManualSubmit(e)}
          aria-label="Add manual time entry"
        >
          <div className={styles.addGrid}>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>Date</span>
              <input
                type="date"
                className={styles.input}
                value={manualDate}
                onChange={(e) => setManualDate(e.target.value)}
                required
              />
            </label>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>Start (UTC)</span>
              <input
                type="time"
                className={styles.input}
                value={manualStart}
                onChange={(e) => setManualStart(e.target.value)}
                required
              />
            </label>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>
                Minutes (rounds up to {roundMin}m)
              </span>
              <input
                type="number"
                min={1}
                max={1440}
                step={1}
                className={styles.input}
                value={manualMinutes}
                onChange={(e) => setManualMinutes(e.target.value)}
                required
              />
            </label>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>Note</span>
              <input
                type="text"
                className={styles.input}
                value={manualNote}
                onChange={(e) => setManualNote(e.target.value)}
                placeholder="Client call, review, design…"
              />
            </label>
          </div>
          {manualError && (
            <p className={styles.errorText} role="alert">
              {manualError}
            </p>
          )}
          <div className={styles.addFoot}>
            <label className={styles.checkLabel}>
              <input
                type="checkbox"
                checked={manualBillable}
                onChange={(e) => setManualBillable(e.target.checked)}
              />
              Billable
            </label>
            <span className={styles.spacer} />
            <button
              type="button"
              className="lantern-btn small ghost"
              onClick={() => setAddingManual(false)}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="lantern-btn small primary"
              disabled={createMut.isPending}
            >
              {createMut.isPending ? 'Saving…' : 'Save entry'}
            </button>
          </div>
        </form>
      )}

      <div className={styles.workspace}>
        <div className={styles.entriesCol}>
          {timeQuery.isPending && !data && (
            <div className={styles.emptyBox} role="status">
              <Clock size={20} aria-hidden="true" />
              <span>Loading time entries…</span>
            </div>
          )}

          {timeQuery.isError && !data && (
            <div className={styles.emptyBox} role="alert">
              <span>Couldn’t load time entries.</span>
              <button
                type="button"
                className="lantern-btn small"
                onClick={() => void timeQuery.refetch()}
              >
                Retry
              </button>
            </div>
          )}

          {data && entries.length === 0 && (
            <div className={styles.emptyBox}>
              <Clock size={20} aria-hidden="true" />
              <span>No time logged in this week yet.</span>
            </div>
          )}

          {entries.map((entry) => {
            const canEdit =
              isOwner || entry.user_email.toLowerCase() === currentEmail
            return (
              <EntryRow
                key={entry.id}
                entry={entry}
                roundMin={roundMin}
                showPerson={showPerson}
                canEdit={canEdit}
                busy={busy}
                onAdjust={(delta) =>
                  void updateMut.mutateAsync({
                    entryId: entry.id,
                    patch: { adjustment_min: entry.adjustment_min + delta },
                  })
                }
                onToggleBillable={() =>
                  void updateMut.mutateAsync({
                    entryId: entry.id,
                    patch: { billable: !entry.billable },
                  })
                }
                onToggleApprove={() =>
                  void updateMut.mutateAsync({
                    entryId: entry.id,
                    patch: {
                      status:
                        entry.status === 'approved' ? 'draft' : 'approved',
                    },
                  })
                }
                onSaveNote={(note) =>
                  void updateMut.mutateAsync({
                    entryId: entry.id,
                    patch: { note },
                  })
                }
                onDelete={() => void deleteMut.mutateAsync(entry.id)}
              />
            )
          })}
        </div>

        <aside className={styles.sideCol} aria-label="Agent time and invoices">
          <div className={styles.sideCard}>
            <h3 className={styles.sideHead}>
              <Bot size={15} aria-hidden="true" />
              Unattended agent time
            </h3>
            {agentHours.length === 0 ? (
              <span className={styles.agentMeta}>
                No unattended agent runs in this week.
              </span>
            ) : (
              agentHours.map((item) => (
                <div
                  key={`${item.user_email}:${item.day}`}
                  className={styles.agentRow}
                >
                  <div className={styles.agentInfo}>
                    <span className={styles.agentDay}>
                      {formatDayShort(item.day)} ·{' '}
                      {formatDuration(item.unattended_minutes)}
                    </span>
                    <span className={styles.agentMeta}>
                      {item.session_count}{' '}
                      {item.session_count === 1 ? 'agent run' : 'agent runs'} ·
                      rounds to {formatDuration(item.rounded_minutes)}
                    </span>
                  </div>
                  {item.included ? (
                    <span className={`${styles.chip} ${styles.chipApproved}`}>
                      <Check size={11} aria-hidden="true" />
                      Included
                    </span>
                  ) : (
                    <button
                      type="button"
                      className={styles.miniBtn}
                      onClick={() => handleIncludeAgent(item)}
                      disabled={createMut.isPending}
                    >
                      <Plus size={12} aria-hidden="true" />
                      Include as time entry
                    </button>
                  )}
                </div>
              ))
            )}
          </div>

          {isOwner && (
            <div className={styles.sideCard}>
              <h3 className={styles.sideHead}>
                <FileText size={15} aria-hidden="true" />
                Issued invoices
              </h3>
              {invoices.length === 0 ? (
                <span className={styles.agentMeta}>
                  No invoices issued for this project yet.
                </span>
              ) : (
                invoices.map((inv) => (
                  <div key={inv.id} className={styles.invoiceRow}>
                    <div className={styles.agentInfo}>
                      <span className={styles.agentDay}>{inv.number}</span>
                      <span className={styles.agentMeta}>
                        {formatDuration(inv.total_minutes)} ·{' '}
                        {formatMoney(inv.subtotal_cents, inv.currency)}
                      </span>
                    </div>
                    <button
                      type="button"
                      className={styles.miniBtn}
                      onClick={() =>
                        setInvoiceSheetMode({ kind: 'view', invoice: inv })
                      }
                    >
                      View / Print
                    </button>
                  </div>
                ))
              )}
            </div>
          )}
        </aside>
      </div>

      {invoiceSheetMode && isOwner && (
        <InvoiceSheet
          projectId={project.id}
          projectName={project.name}
          defaultClient={client}
          initialStart={week.fromDate}
          initialEnd={week.toDate}
          people={people}
          existingInvoice={
            invoiceSheetMode.kind === 'view' ? invoiceSheetMode.invoice : null
          }
          onClose={() => setInvoiceSheetMode(null)}
        />
      )}
    </section>
  )
}
