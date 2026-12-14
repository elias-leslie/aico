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
  Receipt,
  Settings,
  Trash2,
} from 'lucide-react'
import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react'
import {
  type ActivityEventKind,
  type AgentHoursDay,
  computeEffectiveRateCents,
  formatDayShort,
  formatDuration,
  formatHoursDecimal,
  formatMoney,
  formatTimeSpan,
  type InvoicePreferences,
  type InvoiceSnapshot,
  type ProjectExpenseView,
  personInitials,
  type TimeEntryView,
  weekRange,
} from '@/lib/api/time'
import {
  useCreateProjectExpense,
  useCreateTimeEntry,
  useDeleteProjectExpense,
  useDeleteTimeEntry,
  useProjectInvoices,
  useProjectTime,
  useUpdateProjectExpense,
  useUpdateTimeEntry,
} from '@/lib/hooks/use-time'
import { formatHourlyRate, type ProjectDetail } from '@/lib/projects'
import { CleanUpNote } from './CleanUpNote'
import { ClientSetup } from './ClientSetup'
import { InvoiceSheet } from './InvoiceSheet'
import { AgreementForm, MonthlyBilling, type Section } from './MonthlyBilling'
import { OwnerBillingPanel } from './OwnerBillingPanel'
import styles from './ProjectTimeTab.module.css'
import { reviewLabels, TimeReview } from './TimeReview'
import reviewStyles from './TimeReview.module.css'

type Period = InvoicePreferences['period']

function periodRange(period: Period, offset: number) {
  if (period === 'week') return weekRange(offset)
  const now = new Date()
  const year = now.getUTCFullYear()
  const month = now.getUTCMonth() + offset
  const first = new Date(Date.UTC(year, month, 1))
  const last = new Date(Date.UTC(year, month + 1, 0))
  return {
    fromDate: first.toISOString().slice(0, 10),
    toDate: last.toISOString().slice(0, 10),
    label: first.toLocaleDateString('en-US', {
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    }),
  }
}

function SourceIcon({ kind }: { kind: ActivityEventKind }) {
  switch (kind) {
    case 'ws_input':
    case 'attention':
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
  showReview,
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
  showReview: boolean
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
                placeholder="Private note"
                aria-label="Private time entry note"
                maxLength={1000}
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
              title={
                entry.note ? `Private note · ${entry.note}` : 'Private note'
              }
            >
              {entry.note ? (
                <>
                  <span className={styles.notePlaceholder}>Private · </span>
                  {entry.note}
                </>
              ) : (
                <span className={styles.notePlaceholder}>
                  {editable ? 'Add private note…' : 'No private note'}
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

      {showReview && entry.sessions && (
        <details>
          <summary>Activity evidence</summary>
          <p>
            {entry.raw_minutes} recorded minutes · {entry.billable_minutes}{' '}
            rounded · {entry.adjustment_min} adjustment
          </p>
          {!!entry.sessions.length && (
            <p>Sessions · {entry.sessions.join(', ')}</p>
          )}
          {entry.review?.evidence.map((text) => (
            <p key={text}>{text}</p>
          ))}
        </details>
      )}
      {showReview && !locked && entry.billable && entry.review && (
        <button
          type="button"
          className={reviewStyles.outcome}
          onClick={() => {
            const row = document.getElementById('description-' + entry.id)
            const panel = row?.parentElement?.closest('details')
            if (row instanceof HTMLDetailsElement && panel) {
              panel.open = true
              row.open = true
              row.querySelector('summary')?.focus()
            }
          }}
        >
          {[
            'Client work',
            reviewLabels[entry.review.state],
            ...(entry.review.state === 'review' ||
            entry.review.state === 'excluded'
              ? []
              : [entry.review.title, entry.review.description]),
          ]
            .filter(Boolean)
            .join(' · ')}
        </button>
      )}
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

function ExpenseRow({
  expense,
  ownerProject,
  showPerson,
  canEdit,
  busy,
  onSave,
  onToggleBillable,
  onToggleApprove,
  onDelete,
}: {
  expense: ProjectExpenseView
  ownerProject?: string
  showPerson: boolean
  canEdit: boolean
  busy: boolean
  onSave: (patch: {
    incurred_on: string
    description: string
    amount_cents: number
    category: string | null
    note: string
  }) => void
  onToggleBillable: () => void
  onToggleApprove: () => void
  onDelete: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [editDate, setEditDate] = useState(expense.incurred_on)
  const [editDesc, setEditDesc] = useState(expense.description)
  const [editAmount, setEditAmount] = useState(
    String(expense.amount_cents / 100),
  )
  const [editCategory, setEditCategory] = useState(expense.category ?? '')
  const [editNote, setEditNote] = useState(expense.note)
  const [editError, setEditError] = useState<string | null>(null)

  const locked = expense.status === 'invoiced' || expense.invoice_id !== null
  const editable = canEdit && !locked
  const statusClass =
    expense.status === 'approved'
      ? `${styles.chip} ${styles.chipApproved}`
      : expense.status === 'invoiced'
        ? `${styles.chip} ${styles.chipInvoiced}`
        : styles.chip

  const handleSave = (e: FormEvent) => {
    e.preventDefault()
    setEditError(null)
    const desc = editDesc.trim()
    if (!desc) {
      setEditError('Description is required.')
      return
    }
    const amt = Number(editAmount.trim())
    if (!Number.isFinite(amt) || amt <= 0) {
      setEditError('Enter a positive amount.')
      return
    }
    onSave({
      incurred_on: editDate,
      description: desc,
      amount_cents: Math.round(amt * 100),
      category: editCategory.trim() || null,
      note: editNote.trim(),
    })
    setEditing(false)
  }

  return (
    <div
      className={styles.expenseRow}
      data-billable={expense.billable ? 'true' : 'false'}
      data-testid={`project-expense-${expense.id}`}
    >
      {editing && editable ? (
        <form
          className={styles.addForm}
          onSubmit={handleSave}
          aria-label="Edit expense"
        >
          <div className={styles.addGrid}>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>Date</span>
              <input
                type="date"
                className={styles.input}
                value={editDate}
                onChange={(e) => setEditDate(e.target.value)}
                required
              />
            </label>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>Description</span>
              <input
                type="text"
                className={styles.input}
                value={editDesc}
                maxLength={200}
                onChange={(e) => setEditDesc(e.target.value)}
                required
              />
            </label>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>Amount ($)</span>
              <input
                type="number"
                min="0.01"
                step="0.01"
                className={styles.input}
                value={editAmount}
                onChange={(e) => setEditAmount(e.target.value)}
                required
              />
            </label>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>Category</span>
              <input
                type="text"
                className={styles.input}
                value={editCategory}
                maxLength={60}
                onChange={(e) => setEditCategory(e.target.value)}
              />
            </label>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>Private note</span>
              <input
                type="text"
                className={styles.input}
                value={editNote}
                maxLength={1000}
                onChange={(e) => setEditNote(e.target.value)}
              />
            </label>
          </div>
          {ownerProject && (
            <CleanUpNote
              project={ownerProject}
              note={editNote}
              max={1000}
              apply={setEditNote}
              disabled={busy}
            />
          )}
          {editError && (
            <p className={styles.errorText} role="alert">
              {editError}
            </p>
          )}
          <div className={styles.addFoot}>
            <span className={styles.spacer} />
            <button
              type="button"
              className="lantern-btn small ghost"
              onClick={() => setEditing(false)}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="lantern-btn small primary"
              disabled={busy}
            >
              Save
            </button>
          </div>
        </form>
      ) : (
        <>
          <div className={styles.expenseMain}>
            <span className={styles.entryDate}>
              {formatDayShort(expense.incurred_on)}
            </span>
            <div className={styles.expenseDescCell}>
              {showPerson && (
                <span
                  className={styles.avatar}
                  title={expense.user_name || expense.user_email}
                >
                  {personInitials(expense.user_name || expense.user_email)}
                </span>
              )}
              <span className={styles.expenseDesc}>{expense.description}</span>
              {expense.category && (
                <span className={styles.chip}>{expense.category}</span>
              )}
              {expense.note && (
                <span className={styles.expenseNote}>
                  Private · {expense.note}
                </span>
              )}
            </div>
            <span className={statusClass}>{expense.status}</span>
            <span className={styles.expenseAmt}>
              {expense.billable
                ? formatMoney(expense.amount_cents)
                : 'Non-billable'}
            </span>
          </div>

          <div className={styles.entryControls}>
            {editable && (
              <>
                <button
                  type="button"
                  className={styles.miniBtn}
                  onClick={() => {
                    setEditDate(expense.incurred_on)
                    setEditDesc(expense.description)
                    setEditAmount(String(expense.amount_cents / 100))
                    setEditCategory(expense.category ?? '')
                    setEditNote(expense.note)
                    setEditError(null)
                    setEditing(true)
                  }}
                  disabled={busy}
                >
                  <Pencil size={11} aria-hidden="true" />
                  Edit
                </button>
                <button
                  type="button"
                  className={`${styles.miniBtn} ${expense.billable ? styles.miniBtnActive : ''}`}
                  aria-pressed={expense.billable}
                  onClick={onToggleBillable}
                  disabled={busy}
                >
                  {expense.billable ? 'Billable' : 'Non-billable'}
                </button>
                <button
                  type="button"
                  className={`${styles.miniBtn} ${expense.status === 'approved' ? styles.miniBtnActive : ''}`}
                  onClick={onToggleApprove}
                  disabled={busy}
                >
                  <Check size={12} aria-hidden="true" />
                  {expense.status === 'approved' ? 'Approved' : 'Approve'}
                </button>
                <button
                  type="button"
                  className={`${styles.miniBtn} ${styles.miniBtnDanger}`}
                  onClick={onDelete}
                  disabled={busy}
                  aria-label={`Delete ${expense.description}`}
                >
                  <Trash2 size={12} aria-hidden="true" />
                </button>
              </>
            )}
            {locked && (
              <span className={styles.totalsMuted}>
                Invoiced{expense.invoice_id ? ` · ${expense.invoice_id}` : ''}
              </span>
            )}
          </div>
        </>
      )}
    </div>
  )
}

interface TimeTabProps {
  project: ProjectDetail
  isOwner: boolean
  onOpenSettings: () => void
}

export function ProjectTimeTab(props: TimeTabProps) {
  return <ProjectTime key={props.project.id} {...props} />
}

function ProjectTime({ project, isOwner, onOpenSettings }: TimeTabProps) {
  const [section, setSection] = useState<Section>('Overview')
  const [selection, setSelection] = useState<Period | null>(null)
  const period = selection ?? 'month'
  const [offset, setOffset] = useState(0)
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

  const [addingExpense, setAddingExpense] = useState(false)
  const [expDate, setExpDate] = useState(() =>
    new Date().toISOString().slice(0, 10),
  )
  const [expDesc, setExpDesc] = useState('')
  const [expAmount, setExpAmount] = useState('')
  const [expCategory, setExpCategory] = useState('')
  const [expNote, setExpNote] = useState('')
  const [expBillable, setExpBillable] = useState(true)
  const [expError, setExpError] = useState<string | null>(null)

  const [invoiceSheetMode, setInvoiceSheetMode] = useState<
    null | { kind: 'create' } | { kind: 'view'; invoice: InvoiceSnapshot }
  >(null)

  const range = useMemo(() => periodRange(period, offset), [period, offset])

  const timeQuery = useProjectTime(project.id, {
    cycle: isOwner ? offset : undefined,
    from: range.fromDate,
    to: range.toDate,
    person: isOwner && personFilter ? personFilter : undefined,
  })
  const preference = timeQuery.data
    ? (timeQuery.data.preferences?.period ?? 'month')
    : null
  useEffect(() => {
    if (preference && !selection) setSelection(preference)
  }, [preference, selection])

  const navigate = (unit: Period, step: number) => {
    setSelection(unit)
    setOffset(step)
  }
  const invoicesQuery = useProjectInvoices(project.id, isOwner)
  const createMut = useCreateTimeEntry(project.id)
  const updateMut = useUpdateTimeEntry(project.id)
  const deleteMut = useDeleteTimeEntry(project.id)
  const createExpMut = useCreateProjectExpense(project.id)
  const updateExpMut = useUpdateProjectExpense(project.id)
  const deleteExpMut = useDeleteProjectExpense(project.id)

  const billing = project.settings?.billing
  const summary = project.billingSummary
  const client =
    timeQuery.data?.billing.client ?? billing?.client ?? summary?.client ?? null
  const billingRole =
    timeQuery.data?.billing.role ??
    billing?.billingRole ??
    summary?.billingRole ??
    null
  const baseRateCents =
    timeQuery.data?.billing.base_rate_cents ??
    billing?.baseRateCents ??
    summary?.baseRateCents ??
    0
  const discounts =
    timeQuery.data?.billing.discounts ?? billing?.discounts ?? []
  const rawDefaultRate =
    typeof timeQuery.data?.billing.rates.default === 'number'
      ? timeQuery.data.billing.rates.default
      : typeof billing?.rates.default === 'number'
        ? billing.rates.default
        : (summary?.defaultRate ?? null)
  const effectiveRateCents =
    timeQuery.data?.billing.effective_rate_cents ??
    summary?.effectiveRateCents ??
    computeEffectiveRateCents(
      baseRateCents,
      rawDefaultRate !== null ? Math.round(rawDefaultRate * 100) : 0,
      discounts,
    )
  const hasConfiguredRate = baseRateCents > 0 || rawDefaultRate !== null
  const displayRate = hasConfiguredRate ? effectiveRateCents / 100 : null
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
  const retainerCents =
    timeQuery.data?.billing.retainer_cents ??
    billing?.retainerCents ??
    summary?.retainerCents ??
    0
  const retainerLabel =
    timeQuery.data?.billing.retainer_label ??
    billing?.retainerLabel ??
    summary?.retainerLabel ??
    null
  const retainerIncludesHours =
    timeQuery.data?.billing.retainer_includes_hours ??
    billing?.retainerIncludesHours ??
    summary?.retainerIncludesHours ??
    true
  const retainerRollover =
    timeQuery.data?.billing.retainer_rollover ??
    billing?.retainerRollover ??
    summary?.retainerRollover ??
    false
  const overageRateCents =
    timeQuery.data?.billing.overage_rate_cents ??
    billing?.overageRateCents ??
    summary?.overageRateCents ??
    null
  const recurringExpenses =
    timeQuery.data?.billing.recurring_expenses ??
    billing?.recurringExpenses ??
    []
  const activeRecurringCents = recurringExpenses
    .filter((r) => r.active)
    .reduce((sum, r) => sum + r.amountCents, 0)
  const rateText = formatHourlyRate(displayRate)

  // Wait for the saved range before opening review or requesting a suggestion batch.
  const data = selection || preference === period ? timeQuery.data : undefined
  const cycle = data?.cycle
  const activity = section === 'Activity'
  const entries = data?.entries ?? []
  const expenses = data?.expenses ?? []
  const retainerBurn = data?.retainer_burn ?? null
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
    const start = `${manualDate}T${manualStart || '09:00'}:00`
    const isoStart = cycle ? new Date(start).toISOString() : start + 'Z'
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
    createMut.mutate({
      started_at: item.started_at,
      ended_at: item.ended_at,
      raw_minutes: item.unattended_minutes,
      billable: true,
      status: 'draft',
      source: 'agent',
      source_ref: `agent:${item.day}`,
      user_email: item.user_email,
    })
  }

  const handleExpenseSubmit = async (e: FormEvent) => {
    e.preventDefault()
    setExpError(null)
    const description = expDesc.trim()
    if (!description) {
      setExpError('Enter a description.')
      return
    }
    const amt = Number(expAmount.trim())
    if (!Number.isFinite(amt) || amt <= 0) {
      setExpError('Enter a positive amount.')
      return
    }
    if (!expDate || Number.isNaN(Date.parse(`${expDate}T00:00:00Z`))) {
      setExpError('Enter a valid date.')
      return
    }
    try {
      await createExpMut.mutateAsync({
        incurred_on: expDate,
        description,
        amount_cents: Math.round(amt * 100),
        category: expCategory.trim() || null,
        note: expNote.trim(),
        billable: expBillable,
      })
      setExpDesc('')
      setExpAmount('')
      setExpCategory('')
      setExpNote('')
      setAddingExpense(false)
    } catch (err) {
      setExpError(err instanceof Error ? err.message : 'Couldn’t save expense')
    }
  }

  const busy =
    createMut.isPending ||
    updateMut.isPending ||
    deleteMut.isPending ||
    createExpMut.isPending ||
    updateExpMut.isPending ||
    deleteExpMut.isPending

  const burnPct =
    retainerBurn && retainerBurn.available_minutes > 0
      ? Math.min(
          100,
          Math.round(
            (retainerBurn.used_minutes / retainerBurn.available_minutes) * 100,
          ),
        )
      : 0

  return (
    <section
      className={`${styles.wrap} ${reviewStyles.time}`}
      aria-label="Time"
    >
      {!cycle && isOwner && data?.is_owner && retainerCents > 0 && (
        <AgreementForm data={data} refresh={() => void timeQuery.refetch()} />
      )}
      {cycle && data && (
        <MonthlyBilling
          key={cycle.from}
          data={data}
          cycle={cycle}
          invoices={invoices}
          section={section}
          setSection={setSection}
          offset={offset}
          navigate={(step) => {
            setOffset(step)
            setAddingManual(false)
            setAddingExpense(false)
          }}
          updated={timeQuery.dataUpdatedAt}
          refresh={() => void timeQuery.refetch()}
          addTime={() => {
            setManualDate(
              offset === 0 ? (data.owner_today ?? cycle.from) : cycle.from,
            )
            setAddingManual((v) => !v)
          }}
          addExpense={() => {
            setExpDate(
              offset === 0 ? (data.owner_today ?? cycle.from) : cycle.from,
            )
            setAddingExpense((v) => !v)
          }}
          settings={onOpenSettings}
        />
      )}
      {!cycle && (
        <>
          <div className={styles.metaBar}>
            {client && <span className={styles.metaClient}>{client}</span>}
            {billingRole && (
              <span className={styles.metaRole}>{billingRole}</span>
            )}
            {rateText && <span>{rateText}</span>}
            <span>
              Rounds up to {roundMin} min · splits after {idleMin} min idle
            </span>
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

          {isOwner && project.settings?.personalHost && (
            <p className={styles.agentMeta}>
              Billing settings sync across connected hubs.
            </p>
          )}
          {isOwner && (retainerCents > 0 || activeRecurringCents > 0) && (
            <div
              className={styles.summaryStrip}
              data-testid="retainer-summary-strip"
            >
              {retainerCents > 0 && (
                <span className={styles.summaryHighlight}>
                  {formatMoney(retainerCents)}/mo{' '}
                  {(retainerLabel || 'retainer').toLowerCase()}
                </span>
              )}
              {retainerCents > 0 && activeRecurringCents > 0 && <span>·</span>}
              {activeRecurringCents > 0 && (
                <span className={styles.summaryHighlight}>
                  {formatMoney(activeRecurringCents)}/mo subscriptions
                </span>
              )}
              {baseRateCents > 0 && baseRateCents !== effectiveRateCents && (
                <>
                  <span>·</span>
                  <span>
                    {formatMoney(baseRateCents)}/h standard →{' '}
                    {formatMoney(effectiveRateCents)}/h after discounts
                  </span>
                </>
              )}
            </div>
          )}

          {isOwner && retainerBurn && retainerBurn.available_minutes > 0 && (
            <div
              className={styles.retainerCard}
              data-testid="retainer-burn-card"
            >
              <div className={styles.retainerHead}>
                <span className={styles.retainerTitle}>
                  {retainerBurn.retainer_label} ({retainerBurn.month})
                </span>
                <span
                  className={`${styles.retainerStats} ${retainerBurn.overage_minutes > 0 ? styles.retainerOverText : ''}`}
                >
                  {retainerBurn.overage_minutes > 0
                    ? `${formatHoursDecimal(retainerBurn.used_minutes)} / ${formatHoursDecimal(retainerBurn.available_minutes)} · ${formatHoursDecimal(retainerBurn.overage_minutes)} overage @ ${formatMoney(retainerBurn.overage_rate_cents)}/h (${formatMoney(retainerBurn.overage_cents)})`
                    : `${formatHoursDecimal(retainerBurn.used_minutes)} / ${formatHoursDecimal(retainerBurn.available_minutes)} used · ${formatHoursDecimal(retainerBurn.remaining_minutes)} remaining ${retainerBurn.rollover ? '(rolls over)' : '(no rollover)'}`}
                </span>
              </div>
              <div className={styles.retainerBar} aria-hidden="true">
                <div
                  className={`${styles.retainerBarFill} ${retainerBurn.overage_minutes > 0 ? styles.retainerBarOver : ''}`}
                  style={{ width: `${burnPct}%` }}
                />
              </div>
              {retainerBurn.carryover_minutes > 0 && (
                <div className={styles.retainerMeta}>
                  <span>
                    Includes{' '}
                    {formatHoursDecimal(retainerBurn.carryover_minutes)} rolled
                    over from prior period
                  </span>
                </div>
              )}
            </div>
          )}

          <div className={styles.toolbar}>
            <div className={styles.seg} role="group" aria-label="Time period">
              {(['week', 'month'] as const).map((unit) => (
                <button
                  type="button"
                  key={unit}
                  className={styles.segBtn}
                  aria-pressed={unit === period}
                  data-active={unit === period}
                  onClick={() => navigate(unit, unit === period ? offset : 0)}
                >
                  {unit === 'week' ? 'Week' : 'Month'}
                </button>
              ))}
            </div>
            <div className={styles.seg} role="group" aria-label="Date range">
              <button
                type="button"
                className={styles.navBtn}
                aria-label={`Previous ${period}`}
                onClick={() => navigate(period, offset - 1)}
              >
                <ChevronLeft size={15} aria-hidden="true" />
              </button>
              <button
                type="button"
                className={styles.segBtn}
                data-active={offset === 0}
                onClick={() => navigate(period, 0)}
              >
                This {period}
              </button>
              <button
                type="button"
                className={styles.navBtn}
                aria-label={`Next ${period}`}
                onClick={() => navigate(period, offset + 1)}
              >
                <ChevronRight size={15} aria-hidden="true" />
              </button>
            </div>

            <span className={styles.rangeLabel} aria-live="polite">
              {range.label}
            </span>

            <span className={styles.spacer} />

            <div className={styles.actions}>
              <button
                type="button"
                className="lantern-btn small"
                onClick={() => {
                  setManualDate(
                    offset === 0
                      ? new Date().toISOString().slice(0, 10)
                      : range.fromDate,
                  )
                  setAddingManual((v) => !v)
                }}
              >
                <Plus size={13} aria-hidden="true" />
                Add time
              </button>
              {isOwner && (
                <button
                  type="button"
                  className="lantern-btn small primary"
                  disabled={!data}
                  onClick={() => setInvoiceSheetMode({ kind: 'create' })}
                >
                  <FileText size={13} aria-hidden="true" />
                  Preview invoice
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
                aria-pressed={personFilter === ''}
                onClick={() => setPersonFilter('')}
              >
                Everyone
              </button>
              {people.map((person) => (
                <button
                  key={person.email}
                  type="button"
                  className={styles.personPill}
                  data-active={
                    personFilter === person.email ? 'true' : undefined
                  }
                  aria-pressed={personFilter === person.email}
                  title={person.email}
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

          {data && (
            <dl className={reviewStyles.totals} aria-label="Billable time">
              <div>
                <dt>Draft</dt>
                <dd>{formatDuration(data.totals.draft_minutes)}</dd>
              </div>
              <div>
                <dt>Approved</dt>
                <dd>{formatDuration(data.totals.approved_minutes)}</dd>
              </div>
              <div>
                <dt>Invoiced</dt>
                <dd>{formatDuration(data.totals.invoiced_minutes)}</dd>
              </div>
            </dl>
          )}
        </>
      )}
      {isOwner && data?.is_owner && (
        <>
          <div hidden={!!cycle && !activity}>
            <TimeReview
              data={data}
              from={cycle ? data.range.from : range.fromDate}
              to={cycle ? data.range.to : range.toDate}
              filtered={Boolean(personFilter)}
            />
          </div>
          {(!cycle || section === 'Settings') && (
            <ClientSetup key={project.id} projectId={project.id} />
          )}
          {(!cycle || section === 'Invoices') && (
            <OwnerBillingPanel
              projectId={project.id}
              ownerToday={data.owner_today}
            />
          )}
        </>
      )}

      {cycle && timeQuery.isError && (
        <p role="alert">
          The displayed hours may be out of date. Refresh to check.
        </p>
      )}
      {addingManual && (
        <form
          className={styles.addForm}
          data-no-print="true"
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
            <div className={styles.field}>
              <span className={styles.fieldLabel}>
                <label htmlFor="manual-time-note">Note</label> · Private
              </span>
              <input
                id="manual-time-note"
                type="text"
                className={styles.input}
                value={manualNote}
                maxLength={1000}
                onChange={(e) => setManualNote(e.target.value)}
                placeholder="Client call, review, design…"
              />
            </div>
          </div>
          {isOwner && data?.is_owner && (
            <CleanUpNote
              project={project.id}
              note={manualNote}
              apply={setManualNote}
              max={1000}
              disabled={createMut.isPending}
            />
          )}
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

      {(!cycle || activity || addingExpense || section === 'Invoices') && (
        <div
          className={`${styles.workspace} ${reviewStyles.workspace}`}
          data-no-print="true"
        >
          <div className={`${styles.entriesCol} ${reviewStyles.entries}`}>
            {(!cycle || activity) && (
              <>
                {timeQuery.isPending && !data && (
                  <div className={styles.emptyBox} role="status">
                    <Clock size={20} aria-hidden="true" />
                    <span>Loading time entries…</span>
                  </div>
                )}

                {data && (timeQuery.isError || timeQuery.isFetching) && (
                  <p role="status">
                    Showing time from{' '}
                    {new Date(timeQuery.dataUpdatedAt).toLocaleString()}.
                  </p>
                )}
                {timeQuery.isError && (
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

                {data && !timeQuery.isError && entries.length === 0 && (
                  <div className={styles.emptyBox}>
                    <Clock size={20} aria-hidden="true" />
                    <span>No time logged this {period}.</span>
                  </div>
                )}

                {entries.map((entry) => {
                  const canEdit =
                    isOwner || entry.user_email.toLowerCase() === currentEmail
                  return (
                    <EntryRow
                      key={entry.id}
                      entry={entry}
                      showReview={Boolean(isOwner && data?.is_owner)}
                      roundMin={roundMin}
                      showPerson={showPerson}
                      canEdit={canEdit}
                      busy={busy}
                      onAdjust={(delta) =>
                        void updateMut.mutateAsync({
                          entryId: entry.id,
                          patch: {
                            adjustment_min: entry.adjustment_min + delta,
                          },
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
                              entry.status === 'approved'
                                ? 'draft'
                                : 'approved',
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
              </>
            )}
            {(!cycle || activity || addingExpense) && (
              <section
                className={styles.expensesSection}
                aria-label="Expenses and subscriptions"
              >
                <div className={styles.sectionHead}>
                  <h3 className={styles.sectionTitle}>
                    <Receipt size={15} aria-hidden="true" />
                    Expenses &amp; subscriptions
                  </h3>
                  <button
                    type="button"
                    className="lantern-btn small"
                    onClick={() => {
                      setExpDate(range.fromDate)
                      setAddingExpense((v) => !v)
                    }}
                  >
                    <Plus size={13} aria-hidden="true" />
                    Add expense
                  </button>
                </div>

                {addingExpense && (
                  <form
                    className={styles.addForm}
                    onSubmit={(e) => void handleExpenseSubmit(e)}
                    aria-label="Add project expense"
                  >
                    <div className={styles.addGrid}>
                      <label className={styles.field}>
                        <span className={styles.fieldLabel}>Date</span>
                        <input
                          type="date"
                          className={styles.input}
                          value={expDate}
                          onChange={(e) => setExpDate(e.target.value)}
                          required
                        />
                      </label>
                      <label className={styles.field}>
                        <span className={styles.fieldLabel}>Description</span>
                        <input
                          type="text"
                          className={styles.input}
                          value={expDesc}
                          maxLength={200}
                          onChange={(e) => setExpDesc(e.target.value)}
                          placeholder="Domain renewal, hosting, asset…"
                          required
                        />
                      </label>
                      <label className={styles.field}>
                        <span className={styles.fieldLabel}>Amount ($)</span>
                        <input
                          type="number"
                          min="0.01"
                          step="0.01"
                          className={styles.input}
                          value={expAmount}
                          onChange={(e) => setExpAmount(e.target.value)}
                          placeholder="200"
                          required
                        />
                      </label>
                      <label className={styles.field}>
                        <span className={styles.fieldLabel}>
                          Category (optional)
                        </span>
                        <input
                          type="text"
                          className={styles.input}
                          value={expCategory}
                          maxLength={60}
                          onChange={(e) => setExpCategory(e.target.value)}
                          placeholder="AI, Infra, Software…"
                        />
                      </label>
                      <label className={styles.field}>
                        <span className={styles.fieldLabel}>Private note</span>
                        <input
                          type="text"
                          className={styles.input}
                          value={expNote}
                          maxLength={1000}
                          onChange={(e) => setExpNote(e.target.value)}
                          placeholder="Optional receipt or note"
                        />
                      </label>
                    </div>
                    {isOwner && data?.is_owner && (
                      <CleanUpNote
                        project={project.id}
                        note={expNote}
                        apply={setExpNote}
                        max={1000}
                        disabled={createExpMut.isPending}
                      />
                    )}
                    {expError && (
                      <p className={styles.errorText} role="alert">
                        {expError}
                      </p>
                    )}
                    <div className={styles.addFoot}>
                      <label className={styles.checkLabel}>
                        <input
                          type="checkbox"
                          checked={expBillable}
                          onChange={(e) => setExpBillable(e.target.checked)}
                        />
                        Billable
                      </label>
                      <span className={styles.spacer} />
                      <button
                        type="button"
                        className="lantern-btn small ghost"
                        onClick={() => setAddingExpense(false)}
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        className="lantern-btn small primary"
                        disabled={createExpMut.isPending}
                      >
                        {createExpMut.isPending ? 'Saving…' : 'Save expense'}
                      </button>
                    </div>
                  </form>
                )}

                {isOwner && recurringExpenses.length > 0 && (
                  <div
                    className={styles.recurringBox}
                    data-testid="recurring-expenses-list"
                  >
                    {recurringExpenses.map((item) => (
                      <div key={item.id} className={styles.recurringRow}>
                        <span className={styles.recurringDesc}>
                          {item.description}
                        </span>
                        {item.category && (
                          <span className={styles.chip}>{item.category}</span>
                        )}
                        <span
                          className={`${styles.chip} ${item.active ? styles.chipApproved : ''}`}
                        >
                          {item.active ? 'monthly' : 'paused'}
                        </span>
                        <span className={styles.recurringAmt}>
                          {formatMoney(item.amountCents)}/mo
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {data &&
                  !timeQuery.isError &&
                  expenses.length === 0 &&
                  (!isOwner || recurringExpenses.length === 0) && (
                    <div className={styles.emptyBox}>
                      <span>No expenses logged this {period}.</span>
                    </div>
                  )}

                {expenses.map((expense) => {
                  const canEditExp =
                    isOwner || expense.user_email.toLowerCase() === currentEmail
                  return (
                    <ExpenseRow
                      key={expense.id}
                      expense={expense}
                      ownerProject={
                        isOwner && data?.is_owner ? project.id : undefined
                      }
                      showPerson={showPerson}
                      canEdit={canEditExp}
                      busy={busy}
                      onSave={(patch) =>
                        void updateExpMut.mutateAsync({
                          expenseId: expense.id,
                          patch,
                        })
                      }
                      onToggleBillable={() =>
                        void updateExpMut.mutateAsync({
                          expenseId: expense.id,
                          patch: { billable: !expense.billable },
                        })
                      }
                      onToggleApprove={() =>
                        void updateExpMut.mutateAsync({
                          expenseId: expense.id,
                          patch: {
                            status:
                              expense.status === 'approved'
                                ? 'draft'
                                : 'approved',
                          },
                        })
                      }
                      onDelete={() => void deleteExpMut.mutateAsync(expense.id)}
                    />
                  )
                })}
              </section>
            )}
          </div>

          <aside
            className={styles.sideCol}
            aria-label="Agent time and invoices"
          >
            {(!cycle || activity) && (
              <div className={styles.sideCard}>
                <h3 className={styles.sideHead}>
                  <Bot size={15} aria-hidden="true" />
                  Unattended agent time
                </h3>
                {data?.agent_incomplete && (
                  <div role="status" className={styles.agentMeta}>
                    Agent time is incomplete.{' '}
                    <button
                      type="button"
                      className={styles.miniBtn}
                      disabled={timeQuery.isFetching}
                      onClick={() => void timeQuery.refetch()}
                    >
                      Retry
                    </button>
                  </div>
                )}
                {createMut.isError &&
                  createMut.variables.source === 'agent' && (
                    <p className={styles.errorText} role="alert">
                      Couldn’t add the draft. {createMut.error.message}
                    </p>
                  )}
                {!data || (timeQuery.isError && !agentHours.length) ? (
                  <span className={styles.agentMeta}>
                    {timeQuery.isError
                      ? 'Couldn’t load agent time.'
                      : 'Checking agent time…'}
                  </span>
                ) : !data.agent_incomplete && agentHours.length === 0 ? (
                  <span className={styles.agentMeta}>
                    No unattended agent time this {period}.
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
                        {showPerson && (
                          <span className={styles.agentMeta}>
                            {item.user_email}
                          </span>
                        )}
                        {!item.included && (
                          <>
                            <span className={styles.agentMeta}>
                              Adds {item.rounded_minutes} billable{' '}
                              {item.rounded_minutes === 1
                                ? 'minute'
                                : 'minutes'}{' '}
                              for {item.unattended_minutes}{' '}
                              {item.unattended_minutes === 1
                                ? 'minute'
                                : 'minutes'}{' '}
                              of unattended work.
                            </span>
                            {item.projected ? (
                              <span className={styles.draftPreview}>
                                With this draft ·{' '}
                                {formatDuration(
                                  item.projected.remaining_minutes,
                                )}{' '}
                                remaining
                                {' · '}
                                {formatDuration(item.projected.overage_minutes)}{' '}
                                overage (
                                {formatMoney(item.projected.overage_cents)})
                              </span>
                            ) : retainerBurn?.includes_hours ? (
                              <span className={styles.agentMeta}>
                                Allowance estimate unavailable.
                              </span>
                            ) : null}
                          </>
                        )}
                      </div>
                      {item.included ? (
                        <span
                          className={`${styles.chip} ${styles.chipApproved}`}
                        >
                          <Check size={11} aria-hidden="true" />
                          Included
                        </span>
                      ) : (
                        <button
                          type="button"
                          className={styles.miniBtn}
                          onClick={() => handleIncludeAgent(item)}
                          disabled={createMut.isPending || timeQuery.isFetching}
                        >
                          <Plus size={12} aria-hidden="true" />
                          Add billable draft
                        </button>
                      )}
                    </div>
                  ))
                )}
              </div>
            )}

            {isOwner && (!cycle || section === 'Invoices') && (
              <div className={styles.sideCard}>
                <h3 className={styles.sideHead}>
                  <FileText size={15} aria-hidden="true" />
                  Issued invoices
                </h3>
                {invoicesQuery.isFetching && (
                  <span role="status">Checking invoices…</span>
                )}
                {invoicesQuery.isError && (
                  <div role="alert">
                    Couldn’t load invoices ·{' '}
                    <button
                      type="button"
                      className="lantern-btn small"
                      onClick={() => void invoicesQuery.refetch()}
                    >
                      Retry
                    </button>
                  </div>
                )}
                {invoicesQuery.data &&
                  (invoicesQuery.isError || invoicesQuery.isFetching) && (
                    <span className={styles.agentMeta}>
                      Showing invoices from{' '}
                      {new Date(invoicesQuery.dataUpdatedAt).toLocaleString()}.
                    </span>
                  )}
                {invoicesQuery.isSuccess &&
                !invoicesQuery.isFetching &&
                invoices.length === 0 ? (
                  <span className={styles.agentMeta}>
                    No invoices issued yet.
                  </span>
                ) : (
                  invoices.map((inv) => (
                    <div key={inv.id} className={styles.invoiceRow}>
                      <div className={styles.agentInfo}>
                        <span className={styles.agentDay}>
                          {inv.display_number ?? inv.number}
                        </span>
                        <span className={styles.agentMeta}>
                          {inv.total_minutes > 0
                            ? `${formatDuration(inv.total_minutes)} · `
                            : ''}
                          {formatMoney(
                            inv.total_cents ?? inv.subtotal_cents,
                            inv.currency,
                          )}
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
      )}

      {invoiceSheetMode && isOwner && (
        <InvoiceSheet
          projectId={project.id}
          projectName={project.name}
          defaultClient={client}
          defaultAppendix={data?.preferences?.appendix ?? false}
          defaultRoleTitle={billingRole}
          effectiveRateCents={effectiveRateCents}
          discounts={discounts}
          retainerCents={retainerCents}
          retainerLabel={retainerLabel}
          defaultRetainerIncludesHours={retainerIncludesHours}
          defaultRetainerRollover={retainerRollover}
          defaultOverageRateCents={overageRateCents}
          recurringExpenses={recurringExpenses}
          initialPerson={personFilter}
          timeUpdatedAt={timeQuery.dataUpdatedAt}
          initialStart={range.fromDate}
          initialEnd={range.toDate}
          people={people}
          existingInvoices={invoices}
          existingInvoice={
            invoiceSheetMode.kind === 'view' ? invoiceSheetMode.invoice : null
          }
          onClose={() => setInvoiceSheetMode(null)}
        />
      )}
    </section>
  )
}
