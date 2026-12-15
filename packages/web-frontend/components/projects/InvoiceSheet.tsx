'use client'

import { AlertTriangle, FileText, RefreshCw, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  type BehindPeer,
  type BillingDiscount,
  formatDateLong,
  formatHoursDecimal,
  formatMoney,
  formatSyncTimestamp,
  type InvoicePreviewResult,
  type InvoiceRequestInput,
  type InvoiceSnapshot,
  type RecurringExpenseTemplate,
  type TimePerson,
} from '@/lib/api/time'
import {
  useIssueInvoice,
  usePreviewInvoice,
  useProjectExpenses,
} from '@/lib/hooks/use-time'
import { InvoiceView } from './InvoiceView'
import { InvoiceWork } from './InvoiceWork'
import styles from './ProjectTimeTab.module.css'

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/
const MONTH_ONLY_RE = /^\d{4}-(?:0[1-9]|1[0-2])$/

function calendarMonthsBetween(startRaw: string, endRaw: string): string[] {
  const parseBound = (raw: string, bound: 'start' | 'end'): number => {
    const trimmed = raw.trim()
    if (!trimmed) return Number.NaN
    const iso = DATE_ONLY_RE.test(trimmed)
      ? `${trimmed}${bound === 'start' ? 'T00:00:00.000Z' : 'T23:59:59.999Z'}`
      : trimmed
    return Date.parse(iso)
  }
  const startMs = parseBound(startRaw, 'start')
  const endMs = parseBound(endRaw, 'end')
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs < startMs) return []
  const dStart = new Date(startMs)
  const dEnd = new Date(endMs)
  let year = dStart.getUTCFullYear()
  let month = dStart.getUTCMonth()
  const endYear = dEnd.getUTCFullYear()
  const endMonth = dEnd.getUTCMonth()
  const months: string[] = []
  while (year < endYear || (year === endYear && month <= endMonth)) {
    months.push(`${year}-${String(month + 1).padStart(2, '0')}`)
    month += 1
    if (month >= 12) {
      month = 0
      year += 1
    }
  }
  return months
}

function billedClaimsFromInvoices(invoices: readonly InvoiceSnapshot[]): {
  retainerMonths: Set<string>
  recurringMonths: Map<string, Set<string>>
} {
  const retainerMonths = new Set<string>()
  const recurringMonths = new Map<string, Set<string>>()

  const addRecurring = (tplId: string, month: string) => {
    const cleanId = tplId.trim()
    const cleanMonth = month.trim()
    if (!cleanId || !MONTH_ONLY_RE.test(cleanMonth)) return
    let set = recurringMonths.get(cleanId)
    if (!set) {
      set = new Set<string>()
      recurringMonths.set(cleanId, set)
    }
    set.add(cleanMonth)
  }

  for (const inv of invoices) {
    const extended = inv as InvoiceSnapshot & {
      retainer_months?: readonly string[]
      recurring_expense_months?: Readonly<Record<string, readonly string[]>>
    }
    const fallbackMonths = calendarMonthsBetween(inv.range_start, inv.range_end)

    const lineMonths = (
      inv.retainer_line as
        | (NonNullable<InvoiceSnapshot['retainer_line']> & {
            billing_months?: readonly string[]
          })
        | null
        | undefined
    )?.billing_months

    if (
      Array.isArray(extended.retainer_months) &&
      extended.retainer_months.length > 0
    ) {
      for (const m of extended.retainer_months) {
        if (MONTH_ONLY_RE.test(m.trim())) retainerMonths.add(m.trim())
      }
    } else if (Array.isArray(lineMonths) && lineMonths.length > 0) {
      for (const m of lineMonths) {
        if (MONTH_ONLY_RE.test(m.trim())) retainerMonths.add(m.trim())
      }
    } else if (inv.retainer_line || (inv.retainer_cents ?? 0) > 0) {
      for (const m of fallbackMonths) retainerMonths.add(m)
    }

    if (extended.recurring_expense_months) {
      for (const [tplId, months] of Object.entries(
        extended.recurring_expense_months,
      )) {
        for (const m of months) addRecurring(tplId, m)
      }
    }
    for (const rawLine of inv.expense_lines ?? []) {
      const tplId = rawLine.recurring_template_id
      if (rawLine.kind !== 'recurring' || !tplId) continue
      const line = rawLine as typeof rawLine & { billing_month?: string | null }
      const explicitMonth =
        line.billing_month && MONTH_ONLY_RE.test(line.billing_month)
          ? line.billing_month
          : line.date && MONTH_ONLY_RE.test(line.date)
            ? line.date
            : null
      if (explicitMonth) {
        addRecurring(tplId, explicitMonth)
      } else if (!recurringMonths.has(tplId)) {
        for (const m of fallbackMonths) {
          addRecurring(tplId, m)
        }
      }
    }
  }

  return { retainerMonths, recurringMonths }
}

function formatCentsPlaceholder(cents: number): string {
  const d = cents / 100
  return Number.isInteger(d) ? String(d) : d.toFixed(2)
}

function previewFailureMessage(
  preview: InvoicePreviewResult | null,
): string | null {
  if (
    !preview ||
    preview.ok ||
    (preview.error === 'work_review' && preview.pending)
  )
    return null
  if (
    preview.error === 'peer_watermark_behind' ||
    preview.error === 'no_billable_entries'
  ) {
    return null
  }
  const withDetail = preview as { error: string; detail?: string }
  if (typeof withDetail.detail === 'string' && withDetail.detail.trim()) {
    return withDetail.detail
  }
  if (preview.error === 'expenses_already_invoiced') {
    return 'One or more selected expenses are already invoiced.'
  }
  if (preview.error === 'entries_already_invoiced') {
    return 'One or more selected time entries are already invoiced.'
  }
  if (withDetail.error === 'retainer_already_invoiced') {
    return 'The monthly retainer for this period has already been invoiced.'
  }
  if (withDetail.error === 'recurring_expense_already_invoiced') {
    return 'One or more selected recurring expenses have already been invoiced for this period.'
  }
  return 'Couldn’t preview invoice.'
}

/**
 * Slide-over sheet for creating & previewing a new frozen-snapshot invoice
 * (retainer, overage/waiver, discounts, recurring subscriptions, one-off expenses,
 * and time entries with peer watermark validation) or viewing/printing an issued invoice.
 */
export function InvoiceSheet({
  projectId,
  projectName,
  defaultClient,
  defaultAppendix = false,
  defaultRoleTitle = null,
  effectiveRateCents = 0,
  discounts = [],
  retainerCents = 0,
  retainerLabel = null,
  defaultRetainerIncludesHours = true,
  defaultRetainerRollover = false,
  defaultOverageRateCents = null,
  recurringExpenses = [],
  initialPerson,
  timeUpdatedAt,
  initialStart,
  initialEnd,
  people,
  existingInvoices = [],
  existingInvoice = null,
  onClose,
}: {
  projectId: string
  projectName: string
  defaultAppendix?: boolean
  defaultClient: string | null
  defaultRoleTitle?: string | null
  effectiveRateCents?: number
  discounts?: readonly BillingDiscount[]
  retainerCents?: number
  retainerLabel?: string | null
  defaultRetainerIncludesHours?: boolean
  defaultRetainerRollover?: boolean
  defaultOverageRateCents?: number | null
  recurringExpenses?: readonly RecurringExpenseTemplate[]
  initialPerson: string
  timeUpdatedAt: number
  initialStart: string
  initialEnd: string
  people: readonly TimePerson[]
  existingInvoices?: readonly InvoiceSnapshot[]
  existingInvoice?: InvoiceSnapshot | null
  onClose: () => void
}) {
  const billedClaims = useMemo(
    () => billedClaimsFromInvoices(existingInvoices),
    [existingInvoices],
  )
  const initialRangeMonths = useMemo(
    () => calendarMonthsBetween(initialStart, initialEnd),
    [initialStart, initialEnd],
  )

  const [rangeStart, setRangeStart] = useState(initialStart)
  const [rangeEnd, setRangeEnd] = useState(initialEnd)
  const [selectedPeople, setSelectedPeople] = useState<string[]>(() =>
    initialPerson ? [initialPerson] : people.map((p) => p.email),
  )
  const [includeTimeEntries, setIncludeTimeEntries] = useState(true)
  const [approvedOnly, setApprovedOnly] = useState('')
  const [outcome, setOutcome] = useState<{ text: string; sources?: string[] }>({
    text: '',
  })
  const setSummary = (text: string, sources?: string[]) =>
    setOutcome({ text, sources })
  const [appendix, setAppendix] = useState(defaultAppendix)
  const lastRequest = useRef(0)
  const [clientName, setClientName] = useState(defaultClient ?? projectName)
  const [roleTitle, setRoleTitle] = useState(defaultRoleTitle ?? '')

  const hasRetainer = retainerCents > 0
  const [includeRetainer, setIncludeRetainer] = useState(() => {
    if (!hasRetainer) return false
    if (initialRangeMonths.length === 0) return true
    return initialRangeMonths.some((m) => !billedClaims.retainerMonths.has(m))
  })
  const [retainerIncludesHours, setRetainerIncludesHours] = useState(
    defaultRetainerIncludesHours,
  )
  const [billOverage, setBillOverage] = useState(true)
  // Leave overage rate override unset ('') until the user explicitly edits it so
  // toggling rate discounts dynamically updates the fallback effective overage rate.
  const [overageRateDollars, setOverageRateDollars] = useState('')

  const [selectedDiscountIds, setSelectedDiscountIds] = useState<string[]>(() =>
    discounts.filter((d) => d.active).map((d) => d.id),
  )
  const [selectedRecurringIds, setSelectedRecurringIds] = useState<string[]>(
    () =>
      recurringExpenses
        .filter((r) => {
          if (!r.active) return false
          if (initialRangeMonths.length === 0) return true
          const claimed = billedClaims.recurringMonths.get(r.id)
          return initialRangeMonths.some((m) => !claimed?.has(m))
        })
        .map((r) => r.id),
  )
  const [deselectedExpenseIds, setDeselectedExpenseIds] = useState<Set<string>>(
    () => new Set(),
  )

  const [preview, setPreview] = useState<InvoicePreviewResult | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [issued, setIssued] = useState<InvoiceSnapshot | null>(existingInvoice)
  const [issueError, setIssueError] = useState<string | null>(null)
  const [issueBehindPeers, setIssueBehindPeers] = useState<BehindPeer[] | null>(
    null,
  )

  const expensesQuery = useProjectExpenses(projectId, {
    from: rangeStart,
    to: rangeEnd,
    enabled: !issued,
  })
  const eligibleOneOffExpenses = useMemo(
    () =>
      (expensesQuery.data?.expenses ?? []).filter(
        (exp) =>
          exp.billable && exp.status === 'approved' && exp.invoice_id === null,
      ),
    [expensesQuery.data?.expenses],
  )
  const selectedExpenseIds = useMemo(
    () =>
      eligibleOneOffExpenses
        .filter((exp) => !deselectedExpenseIds.has(exp.id))
        .map((exp) => exp.id),
    [eligibleOneOffExpenses, deselectedExpenseIds],
  )

  const previewMut = usePreviewInvoice(projectId)
  const issueMut = useIssueInvoice(projectId)
  const panelRef = useRef<HTMLDivElement>(null)

  const hasNonTimeItems =
    (hasRetainer && includeRetainer) ||
    selectedRecurringIds.length > 0 ||
    selectedExpenseIds.length > 0

  const noPeopleSelected =
    includeTimeEntries &&
    people.length > 1 &&
    selectedPeople.length === 0 &&
    !hasNonTimeItems

  const buildPayload = useCallback((): InvoiceRequestInput => {
    const parsedOverage = overageRateDollars.trim()
      ? Number(overageRateDollars.trim())
      : Number.NaN
    const overageCents =
      Number.isFinite(parsedOverage) && parsedOverage >= 0
        ? Math.round(parsedOverage * 100)
        : undefined
    const effectiveIncludeTime =
      includeTimeEntries && !(people.length > 1 && selectedPeople.length === 0)

    return {
      range_start: rangeStart,
      range_end: rangeEnd,
      ...(effectiveIncludeTime
        ? (initialPerson && selectedPeople.length === 1) ||
          (people.length > 1 && selectedPeople.length < people.length)
          ? { people: selectedPeople }
          : {}
        : { includeTimeEntries: false, people: [] }),
      include_drafts: false,
      summary: outcome.text.trim(),
      summarySources: outcome.sources,
      appendix,
      ...(hasRetainer && includeRetainer
        ? {
            includeRetainer: true,
            retainerIncludesHours,
            retainerRollover: defaultRetainerRollover,
            billOverage,
            ...(overageCents !== undefined
              ? { overageRateCents: overageCents }
              : {}),
          }
        : {}),
      ...(discounts.length > 0 ? { discountIds: selectedDiscountIds } : {}),
      ...(selectedRecurringIds.length > 0
        ? { recurringExpenseIds: selectedRecurringIds }
        : {}),
      ...(selectedExpenseIds.length > 0
        ? { expenseIds: selectedExpenseIds }
        : {}),
      ...(roleTitle.trim()
        ? { roleTitle: roleTitle.trim() }
        : defaultRoleTitle
          ? { roleTitle: null }
          : {}),
      client: { name: clientName.trim() || projectName },
    }
  }, [
    billOverage,
    outcome,
    appendix,
    clientName,
    defaultRetainerRollover,
    defaultRoleTitle,
    discounts.length,
    hasRetainer,
    includeRetainer,
    initialPerson,
    includeTimeEntries,
    overageRateDollars,
    people.length,
    projectName,
    rangeEnd,
    rangeStart,
    retainerIncludesHours,
    roleTitle,
    selectedDiscountIds,
    selectedExpenseIds,
    selectedPeople,
    selectedRecurringIds,
  ])

  const [checkedPayload, setCheckedPayload] = useState('')
  const payload = JSON.stringify([buildPayload(), timeUpdatedAt])
  const scope = JSON.stringify([
    rangeStart,
    rangeEnd,
    selectedPeople,
    includeTimeEntries,
  ])
  const currentPreview = checkedPayload === payload
  const runPreview = useCallback(async () => {
    const request = ++lastRequest.current
    setPreviewError(null)
    setIssueError(null)
    setIssueBehindPeers(null)
    if (noPeopleSelected) {
      setPreview({ ok: false, error: 'no_billable_entries' })
      return
    }
    try {
      const res = await previewMut.mutateAsync(buildPayload())
      if (request === lastRequest.current) {
        setApprovedOnly('')
        setCheckedPayload(payload)
        setPreview(res)
      }
    } catch (err) {
      if (request !== lastRequest.current) return
      setPreview(null)
      setPreviewError(
        err instanceof Error ? err.message : 'Couldn’t preview invoice',
      )
    }
  }, [buildPayload, payload, noPeopleSelected, previewMut.mutateAsync])

  useEffect(() => {
    panelRef.current?.focus()
  }, [])

  useEffect(() => {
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
    void runPreview()
  }, [issued, runPreview])

  const togglePerson = (email: string) => {
    setSummary('')
    setSelectedPeople((prev) =>
      prev.includes(email) ? prev.filter((e) => e !== email) : [...prev, email],
    )
  }

  const toggleDiscount = (id: string) => {
    setSelectedDiscountIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    )
  }

  const toggleRecurring = (id: string) => {
    setSelectedRecurringIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    )
  }

  const toggleExpense = (id: string) => {
    setDeselectedExpenseIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const handleIssue = async () => {
    setIssueError(null)
    setIssueBehindPeers(null)
    if (noPeopleSelected) return
    if (!canIssue || !preview?.ok) return
    try {
      const res = await issueMut.mutateAsync({
        ...buildPayload(),
        revision: preview.revision,
      })
      if (res.ok) {
        setIssued(res.invoice)
        return
      }
      if (res.error === 'peer_watermark_behind' && res.peers) {
        setIssueBehindPeers(res.peers)
      }
      setIssueError(res.detail)
    } catch {
      setIssueError(
        'Couldn’t confirm issuance. Check issued invoices before trying again.',
      )
    }
  }

  const behindPeers =
    issueBehindPeers ??
    (preview?.ok && preview.behindPeers?.length ? preview.behindPeers : null) ??
    (preview && !preview.ok && preview.error === 'peer_watermark_behind'
      ? preview.peers
      : null)

  const currentRangeMonths = useMemo(
    () => calendarMonthsBetween(rangeStart, rangeEnd),
    [rangeStart, rangeEnd],
  )
  const retainerAlreadyBilledForRange =
    currentRangeMonths.length > 0 &&
    currentRangeMonths.every((m) => billedClaims.retainerMonths.has(m))

  const review =
    preview?.ok || preview?.error === 'work_review' ? preview : null
  const showPending = !!review?.draftInvoice && approvedOnly !== payload
  const printable = showPending
    ? review?.draftInvoice
    : preview?.ok
      ? preview.invoice
      : undefined
  const previewRetainerSummary = printable?.retainer_summary ?? null
  const previewOverageMinutes = previewRetainerSummary?.overage_minutes ?? 0
  const previewOverageRateCents =
    previewRetainerSummary?.overage_rate_cents ?? effectiveRateCents
  const previewRawOverageCents =
    previewOverageMinutes > 0
      ? Math.round((previewOverageMinutes * previewOverageRateCents) / 60)
      : 0
  const overagePlaceholder = (() => {
    if (
      defaultOverageRateCents !== null &&
      defaultOverageRateCents !== undefined
    ) {
      return `${formatCentsPlaceholder(defaultOverageRateCents)} (default)`
    }
    const fallbackCents =
      preview?.ok && preview.invoice.rate_breakdown
        ? preview.invoice.rate_breakdown.effective_rate_cents
        : effectiveRateCents
    return `${formatCentsPlaceholder(fallbackCents)} (effective)`
  })()
  const previewFailureText = previewFailureMessage(preview)
  const issuedNumber = issued?.display_number ?? issued?.number
  const statement = !!issued?.retainer_summary?.prepaid

  const checkAgain = (
    <button
      type="button"
      className="lantern-btn small ghost"
      onClick={() => void runPreview()}
      disabled={previewMut.isPending}
    >
      <RefreshCw size={12} aria-hidden="true" />
      Check again
    </button>
  )

  const pending = review?.pending
  const held = (review?.reviewCount ?? 0) + (review?.draftCount ?? 0)
  const blocking = review?.blockingCount ?? held
  const otherHeld = held - (pending?.entries.length ?? 0)
  const canLeaveDrafts = preview?.ok && held > 0 && !blocking && !behindPeers
  const canIssue =
    !issued &&
    !noPeopleSelected &&
    !previewMut.isPending &&
    !issueMut.isPending &&
    !expensesQuery.isFetching &&
    !expensesQuery.isError &&
    currentPreview &&
    !issueError &&
    !blocking &&
    (!held || approvedOnly === payload) &&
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
        aria-label={
          issuedNumber
            ? (statement ? 'Statement ' : 'Invoice ') + issuedNumber
            : 'Preview invoice'
        }
        tabIndex={-1}
      >
        <div className={styles.sheetHead} data-no-print="true">
          <h2 className={styles.sheetTitle}>
            <FileText size={17} aria-hidden="true" />
            {issuedNumber ?? 'Preview invoice'}
          </h2>
          <button
            type="button"
            className="lantern-btn small ghost"
            aria-label={statement ? 'Close statement' : 'Close invoice sheet'}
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
              <fieldset
                disabled={issueMut.isPending}
                className={styles.configBox}
                data-no-print="true"
              >
                <div className={styles.addGrid}>
                  <label className={styles.field}>
                    <span className={styles.fieldLabel}>Period start</span>
                    <input
                      type="date"
                      className={styles.input}
                      value={rangeStart}
                      onChange={(e) => {
                        setSummary('')
                        setRangeStart(e.target.value)
                      }}
                    />
                  </label>
                  <label className={styles.field}>
                    <span className={styles.fieldLabel}>Period end</span>
                    <input
                      type="date"
                      className={styles.input}
                      value={rangeEnd}
                      onChange={(e) => {
                        setSummary('')
                        setRangeEnd(e.target.value)
                      }}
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

                <details className={styles.invoiceOptions}>
                  <summary>Outcome, charges and people</summary>
                  <label className={styles.field}>
                    <span className={styles.fieldLabel}>Outcome summary</span>
                    <textarea
                      className={styles.input}
                      rows={2}
                      maxLength={360}
                      value={outcome.text}
                      placeholder="Use the reviewed deliverables"
                      onChange={(event) => setSummary(event.target.value)}
                    />
                  </label>
                  <label className={styles.field}>
                    <span className={styles.fieldLabel}>
                      Role / title on invoice
                    </span>
                    <input
                      type="text"
                      className={styles.input}
                      value={roleTitle}
                      maxLength={160}
                      onChange={(e) => setRoleTitle(e.target.value)}
                      placeholder="Role / title"
                    />
                  </label>

                  {hasRetainer && (
                    <div className={styles.invoiceConfigSection}>
                      <label className={styles.checkLabel}>
                        <input
                          type="checkbox"
                          checked={includeRetainer}
                          onChange={(e) => setIncludeRetainer(e.target.checked)}
                        />
                        {retainerLabel || 'Monthly retainer'} (
                        {formatMoney(retainerCents)})
                        {retainerAlreadyBilledForRange && (
                          <span className={styles.totalsMuted}>
                            {' '}
                            · already invoiced for{' '}
                            {currentRangeMonths.join(', ')}
                          </span>
                        )}
                      </label>
                      {includeRetainer && (
                        <>
                          <div
                            className={styles.invoiceRadioGroup}
                            role="radiogroup"
                            aria-label="Retainer hour billing"
                          >
                            <label className={styles.checkLabel}>
                              <input
                                type="radio"
                                name="retainer-hours-mode"
                                checked={retainerIncludesHours}
                                onChange={() => setRetainerIncludesHours(true)}
                              />
                              Tracked hours included in retainer ($0 extra,
                              shown as work log)
                            </label>
                            <label className={styles.checkLabel}>
                              <input
                                type="radio"
                                name="retainer-hours-mode"
                                checked={!retainerIncludesHours}
                                onChange={() => setRetainerIncludesHours(false)}
                              />
                              Bill hours in addition to retainer
                            </label>
                          </div>

                          {retainerIncludesHours && (
                            <div className={styles.invoiceInlineRow}>
                              <label className={styles.field}>
                                <span className={styles.fieldLabel}>
                                  Overage rate ($/h)
                                </span>
                                <input
                                  type="number"
                                  min="0"
                                  step="0.01"
                                  className={styles.input}
                                  style={{ maxWidth: 110 }}
                                  aria-label="Invoice overage rate"
                                  placeholder={overagePlaceholder}
                                  value={overageRateDollars}
                                  onChange={(e) =>
                                    setOverageRateDollars(e.target.value)
                                  }
                                />
                              </label>
                            </div>
                          )}

                          {retainerIncludesHours &&
                            previewOverageMinutes > 0 && (
                              <>
                                <div className={styles.invoiceInlineRow}>
                                  <label className={styles.checkLabel}>
                                    <input
                                      type="checkbox"
                                      checked={billOverage}
                                      onChange={(e) =>
                                        setBillOverage(e.target.checked)
                                      }
                                    />
                                    Bill overage (
                                    {formatHoursDecimal(previewOverageMinutes)}{' '}
                                    @ {formatMoney(previewOverageRateCents)}/h ={' '}
                                    {formatMoney(previewRawOverageCents)})
                                  </label>
                                </div>
                                {!billOverage && (
                                  <span className={styles.invoiceWaivedNote}>
                                    Overage waived — complimentary ($0.00)
                                  </span>
                                )}
                              </>
                            )}
                        </>
                      )}
                    </div>
                  )}

                  {discounts.length > 0 && (
                    <div className={styles.invoiceConfigSection}>
                      <span className={styles.fieldLabel}>Discounts</span>
                      <div className={styles.invoiceCheckList}>
                        {discounts.map((disc) => (
                          <label key={disc.id} className={styles.checkLabel}>
                            <input
                              type="checkbox"
                              checked={selectedDiscountIds.includes(disc.id)}
                              onChange={() => toggleDiscount(disc.id)}
                            />
                            {disc.label} (
                            {disc.kind === 'percent'
                              ? `−${disc.amount}%`
                              : disc.kind === 'rate_cents'
                                ? `−${formatMoney(disc.amount)}/h`
                                : `−${formatMoney(disc.amount)}`}
                            )
                          </label>
                        ))}
                      </div>
                    </div>
                  )}

                  {recurringExpenses.length > 0 && (
                    <div className={styles.invoiceConfigSection}>
                      <span className={styles.fieldLabel}>
                        Recurring monthly expenses
                      </span>
                      <div className={styles.invoiceCheckList}>
                        {recurringExpenses.map((item) => {
                          const claimed = billedClaims.recurringMonths.get(
                            item.id,
                          )
                          const alreadyBilled =
                            currentRangeMonths.length > 0 &&
                            currentRangeMonths.every((m) => claimed?.has(m))
                          return (
                            <label key={item.id} className={styles.checkLabel}>
                              <input
                                type="checkbox"
                                checked={selectedRecurringIds.includes(item.id)}
                                onChange={() => toggleRecurring(item.id)}
                              />
                              {item.description} (
                              {formatMoney(item.amountCents)})
                              {alreadyBilled && (
                                <span className={styles.totalsMuted}>
                                  {' '}
                                  · already invoiced for{' '}
                                  {currentRangeMonths.join(', ')}
                                </span>
                              )}
                            </label>
                          )
                        })}
                      </div>
                    </div>
                  )}

                  {eligibleOneOffExpenses.length > 0 && (
                    <div className={styles.invoiceConfigSection}>
                      <span className={styles.fieldLabel}>
                        One-off expenses in range
                      </span>
                      <div className={styles.invoiceCheckList}>
                        {eligibleOneOffExpenses.map((exp) => (
                          <label key={exp.id} className={styles.checkLabel}>
                            <input
                              type="checkbox"
                              checked={!deselectedExpenseIds.has(exp.id)}
                              onChange={() => toggleExpense(exp.id)}
                            />
                            {exp.incurred_on} · {exp.description} (
                            {formatMoney(exp.amount_cents)})
                          </label>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className={styles.invoiceConfigSection}>
                    {(hasRetainer ||
                      recurringExpenses.length > 0 ||
                      eligibleOneOffExpenses.length > 0) && (
                      <label className={styles.checkLabel}>
                        <input
                          type="checkbox"
                          checked={includeTimeEntries}
                          onChange={(e) => {
                            setSummary('')
                            setIncludeTimeEntries(e.target.checked)
                          }}
                        />
                        Include time entries
                      </label>
                    )}

                    {includeTimeEntries && people.length > 1 && (
                      <div className={styles.field}>
                        <span className={styles.fieldLabel}>
                          People included
                        </span>
                        <div className={styles.peopleBar}>
                          {people.map((person) => {
                            const checked = selectedPeople.includes(
                              person.email,
                            )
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
                  </div>
                </details>
                <div className={styles.addFoot}>
                  <label className={styles.checkLabel}>
                    <input
                      type="checkbox"
                      checked={appendix}
                      onChange={(e) => setAppendix(e.target.checked)}
                    />
                    Include work appendix
                  </label>
                  <span className={styles.spacer} />
                  {!behindPeers && checkAgain}
                </div>
              </fieldset>

              {expensesQuery.isError && (
                <p className={styles.errorText} role="alert">
                  Couldn’t check expenses.{' '}
                  <button
                    className="lantern-btn small"
                    type="button"
                    onClick={() => void expensesQuery.refetch()}
                  >
                    Try again
                  </button>
                </p>
              )}
              <fieldset
                data-no-print="true"
                className={styles.workReview}
                hidden={!currentPreview || !review}
                disabled={issueMut.isPending || previewMut.isPending}
              >
                <InvoiceWork
                  key={scope}
                  projectId={projectId}
                  pending={pending}
                  showPending={showPending}
                  approvedOutcomes={review?.approvedOutcomes ?? []}
                  invoice={preview?.ok ? preview.invoice : undefined}
                  range={{ from: rangeStart, to: rangeEnd }}
                  refresh={runPreview}
                  apply={setSummary}
                />
              </fieldset>
              {otherHeld > 0 && (
                <div className={styles.watermarkWarn} role="alert">
                  {otherHeld} {otherHeld === 1 ? 'item is' : 'items are'} kept
                  separate from the printable draft.
                </div>
              )}
              {behindPeers && behindPeers.length > 0 && (
                <div className={styles.watermarkWarn} role="alert">
                  <div className={styles.watermarkWarnTitle}>
                    <AlertTriangle size={15} aria-hidden="true" />
                    Waiting for time records through{' '}
                    {formatDateLong(behindPeers[0].required_at || rangeEnd)}
                  </div>
                  {preview?.ok && (
                    <p>
                      Sync is incomplete. This draft may change. Issuing is
                      unavailable until the period has synced.
                    </p>
                  )}
                  <ul className={styles.watermarkList}>
                    {behindPeers.map((peer) => {
                      const name = peer.name || peer.email || peer.id
                      return (
                        <li key={peer.email ?? peer.id}>
                          {peer.synced_at ? (
                            <>
                              {name} last synced{' '}
                              <time dateTime={peer.synced_at}>
                                {formatSyncTimestamp(peer.synced_at)}
                              </time>
                              .
                            </>
                          ) : (
                            'No sync recorded yet.'
                          )}{' '}
                          {Date.parse(peer.required_at) > Date.now()
                            ? `${name} can finish syncing after the period ends.`
                            : `Ask ${name} to sync before issuing this invoice.`}
                        </li>
                      )
                    })}
                  </ul>
                  {checkAgain}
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
                    <span>
                      No billable time entries, retainer, or expenses selected
                      in this period.
                    </span>
                  </div>
                )}

              {previewFailureText && (
                <p className={styles.errorText} role="alert">
                  {previewFailureText}
                </p>
              )}

              {printable &&
                currentPreview &&
                !issueError &&
                !previewMut.isPending &&
                !expensesQuery.isFetching &&
                !expensesQuery.isError && (
                  <InvoiceView invoice={printable} isPreview />
                )}
            </>
          )}
        </div>

        <div className={styles.sheetFoot} data-no-print="true">
          {!issued && canLeaveDrafts && currentPreview && (
            <label className={styles.checkLabel}>
              <input
                type="checkbox"
                checked={approvedOnly === payload}
                disabled={issueMut.isPending || previewMut.isPending}
                onChange={(event) =>
                  setApprovedOnly(event.target.checked ? payload : '')
                }
              />
              Leave pending hours off this invoice
            </label>
          )}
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
