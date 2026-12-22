import { type FormEvent, type ReactNode, useState } from 'react'
import {
  type BillingCycle,
  formatDateLong as date,
  formatDuration,
  formatTimeSpan,
  type InvoiceRetainerSummary,
  type InvoiceSnapshot,
  type InvoiceWorkReview,
  formatMoney as money,
  type TimeEntryView,
} from '@/lib/api/time'
import { formatWorkRange } from '@/lib/work-range'
import ledgerCss from './InvoiceView.module.css'
import css from './MonthlyBilling.module.css'
import {
  datedRows,
  ExpenseCredits,
  hours,
  IncludedWorkspace,
  PrepaidLedger,
} from './PrepaidLedger'

interface Overview {
  cycle: BillingCycle
  invoice: InvoiceSnapshot
  plan: InvoiceRetainerSummary
  review?: InvoiceWorkReview
  entries: TimeEntryView[]
  issued: boolean
  request: ReactNode
  step: number
  disabled: boolean
  revision?: string
  saveGift?: (minutes: number, label: string) => Promise<void>
}

function GiftTime({
  plan,
  gift,
  step,
  disabled,
  revision,
  saveGift,
}: Pick<Overview, 'plan' | 'step' | 'disabled' | 'revision' | 'saveGift'> & {
  gift?: BillingCycle['gift']
}) {
  const [editing, setEditing] = useState<string>()
  const [error, setError] = useState('')
  const [minutes, setMinutes] = useState(0)
  const [label, setLabel] = useState('')
  const stale = !!editing && editing !== revision
  const originalExtra =
    plan.gift?.before_overage_minutes ?? plan.overage_minutes
  const applied = Math.min(minutes, plan.used_minutes)
  const extra = Math.max(0, originalExtra - applied)
  const balance = plan.available_minutes - plan.used_minutes + applied + extra
  const value = Math.round((applied * plan.overage_rate_cents) / 60)

  if (!saveGift || (!gift && !plan.used_minutes)) return null
  if (!editing)
    return (
      <button
        type="button"
        className="lantern-btn small"
        disabled={disabled || !revision}
        onClick={() => {
          setMinutes(gift?.minutes ?? 0)
          setLabel(gift?.label ?? '')
          setError('')
          setEditing(revision)
        }}
      >
        {gift ? 'Edit gift' : 'Gift time'}
      </button>
    )

  // A reconciliation or rounding change can leave a saved gift outside today's
  // allowed steps. Keep it visible and let either button reach a valid amount.
  const max = Math.floor(plan.used_minutes / step) * step
  const less = Math.min(max, (Math.ceil(minutes / step) - 1) * step)
  const more = (Math.floor(minutes / step) + 1) * step
  const invalidStep = minutes > max || minutes % step !== 0
  const valid = !invalidStep && (minutes > 0 || !!gift)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!valid || !revision || disabled || stale) return
    setError('')
    try {
      await saveGift(minutes, minutes ? label.trim() : '')
      setEditing(undefined)
    } catch (err) {
      setError((err as Error).message)
    }
  }
  return (
    <form className={`${css.form} ${css.gift}`} onSubmit={submit}>
      <div className={css.full}>
        <h3>Complimentary time</h3>
        <p>
          Applies to the earliest work this period. The statement shows the time
          and its value at no charge.
        </p>
      </div>
      <div className={css.buttons}>
        <button
          type="button"
          className="lantern-btn small"
          aria-label={`Remove ${minutes - less} minutes`}
          disabled={disabled || !minutes}
          onClick={() => setMinutes(less)}
        >
          −
        </button>
        <output>{hours(minutes)}</output>
        <button
          type="button"
          className="lantern-btn small"
          aria-label={`Add ${more - minutes} minutes`}
          disabled={disabled || more > max}
          onClick={() => setMinutes(more)}
        >
          +
        </button>
        <button
          type="button"
          className="lantern-btn small ghost"
          disabled={disabled || !minutes}
          onClick={() => setMinutes(0)}
        >
          Clear
        </button>
      </div>
      {invalidStep && (
        <p className={css.full}>
          {max
            ? `Choose up to ${hours(max)} in ${step}-minute steps, or clear the gift.`
            : 'Clear the gift to remove it.'}
        </p>
      )}
      <label className={css.full}>
        Statement label (optional)
        <input
          maxLength={80}
          value={label}
          disabled={disabled}
          placeholder="Complimentary time"
          onChange={(e) => setLabel(e.target.value)}
        />
      </label>
      <div className={css.full} aria-live="polite">
        <div className={css.line}>
          <span>Service value</span>
          <b>{money(value)}</b>
        </div>
        <div className={css.line}>
          <span>Outside prepaid time</span>
          <b>{hours(extra)}</b>
        </div>
        <div className={css.line}>
          <span>Prepaid time left</span>
          <b>
            {hours(plan.remaining_minutes)} → {hours(balance)}
          </b>
        </div>
        {originalExtra > 0 && applied > 0 && (
          <p>
            {hours(Math.min(applied, originalExtra))} of this gift covers work
            outside prepaid time.
          </p>
        )}
      </div>
      {stale ? (
        <p className={css.full} role="alert">
          The draft changed. Cancel and reopen the gift to check the latest
          hours.
        </p>
      ) : (
        error && (
          <p className={css.full} role="alert">
            {error}
          </p>
        )
      )}
      <div className={css.buttons}>
        <button
          type="submit"
          className="lantern-btn small primary"
          disabled={disabled || stale || !valid}
        >
          {!minutes && gift ? 'Remove gift' : 'Save gift'}
        </button>
        <button
          type="button"
          className="lantern-btn small"
          onClick={() => setEditing(undefined)}
        >
          Cancel
        </button>
      </div>
    </form>
  )
}

type Row = NonNullable<InvoiceWorkReview['breakdown']>[number]

// Use the same local day as the clock below, including after UTC midnight.
const localDay = (entry: TimeEntryView) =>
  new Date(entry.started_at).toLocaleDateString(undefined, {
    dateStyle: 'medium',
  })

function Entry({
  row,
  entry,
  recent,
  flag,
}: {
  row: Row
  entry?: TimeEntryView
  recent: boolean
  flag?: InvoiceWorkReview['flags'][number]
}) {
  const minutes = recent ? row.recentMinutes : row.minutes
  if (!entry) return <p>Entry unavailable in Activity · {hours(minutes)}</p>
  const when = entry.work_range
    ? formatWorkRange(entry.work_range)
    : `${localDay(entry)} · ${formatTimeSpan(entry.started_at, entry.ended_at)}`
  return (
    <details className={css.record}>
      <summary>
        {when} · {hours(minutes)}
        {flag ? ' · Flagged' : row.pending && ' · Pending'}
      </summary>
      {flag && <p>{flag.reason}</p>}
      {entry.review?.title && entry.review.title !== row.title && (
        <b>{entry.review.title}</b>
      )}
      {entry.review?.description && <p>{entry.review.description}</p>}
      {entry.note && <p>{entry.note}</p>}
      <p>
        {entry.raw_minutes} recorded minutes · {entry.billable_minutes} rounded
        {!!entry.adjustment_min && ` · ${entry.adjustment_min} adjustment`} ·{' '}
        {hours(row.minutes)} counted this period
      </p>
      {!!entry.sessions?.length && (
        <p>Sessions · {entry.sessions.join(', ')}</p>
      )}
      {(flag?.evidence ?? entry.review?.evidence)?.map((text) => (
        <p key={text}>{text}</p>
      ))}
    </details>
  )
}

function byDay(items: Row[], byId: Map<string, TimeEntryView>) {
  const days = new Map<string, Row[]>()
  for (const item of items) {
    const entry = byId.get(item.id)
    const day = entry && !entry.work_range ? localDay(entry) : item.id
    const group = days.get(day)
    if (group) group.push(item)
    else days.set(day, [item])
  }
  return [...days]
}

function WorkBreakdown({
  invoice,
  entries,
  review,
  issued,
}: Pick<Overview, 'invoice' | 'entries' | 'review' | 'issued'>) {
  const [since, setSince] = useState(false)
  const { update, outcomes, deliverables = [] } = invoice.presentation ?? {}
  const recent = since && !!update?.since
  const byId = new Map(entries.map((e) => [e.id, e]))
  const flags = new Map(review?.flags.map((f) => [f.id, f]))
  const rows = new Map<string, Row[]>()
  const breakdown = issued ? invoice.workBreakdown : review?.breakdown
  for (const row of breakdown ?? []) {
    if (recent && !row.recentMinutes) continue
    const bucket = rows.get(row.title)
    if (bucket) bucket.push(row)
    else rows.set(row.title, [row])
  }
  const groups = recent ? update.work : (outcomes ?? deliverables)
  const total = recent ? update.minutes : invoice.total_minutes
  return (
    <div className={css.work} data-no-print="true">
      <div className={css.line}>
        <h3>Work breakdown</h3>
        {update?.since && (
          <div role="group" aria-label="Work range" className={css.segment}>
            <button
              type="button"
              aria-pressed={!recent}
              onClick={() => setSince(false)}
            >
              This period
            </button>
            <button
              type="button"
              aria-pressed={recent}
              onClick={() => setSince(true)}
            >
              Since last update
            </button>
          </div>
        )}
      </div>
      <p>
        Private
        {recent &&
          update.since &&
          ` · Since the update on ${date(update.since)}`}
        {!issued &&
          !!(review?.pendingMinutes || review?.flaggedMinutes) &&
          ' · Includes time under review'}
      </p>
      {groups.map((group) => {
        const items = rows.get(group.title)
        const detail =
          !recent && !items
            ? deliverables.find((d) => d.title === group.title)?.details
            : undefined
        const heading = (
          <div className={css.line}>
            <div>
              <b>{group.title}</b>
              {group.description && group.description !== group.title && (
                <p>{group.description}</p>
              )}
            </div>
            <strong>{hours(group.minutes)}</strong>
          </div>
        )
        if (!items && !detail?.length)
          return (
            <div key={group.title} className={css.outcome}>
              {heading}
            </div>
          )
        return (
          <details key={group.title} className={css.outcome}>
            <summary>{heading}</summary>
            {items &&
              byDay(items, byId).map(([day, parts]) => (
                <div key={day}>
                  {parts.length > 1 && (
                    <b>
                      {day} ·{' '}
                      {hours(
                        parts.reduce(
                          (sum, row) =>
                            sum + (recent ? row.recentMinutes : row.minutes),
                          0,
                        ),
                      )}
                    </b>
                  )}
                  {parts.map((row) => (
                    <Entry
                      key={row.id}
                      row={row}
                      recent={recent}
                      flag={flags.get(row.id)}
                      entry={byId.get(row.id)}
                    />
                  ))}
                </div>
              ))}
            {detail &&
              datedRows(detail).map((d) => (
                <p key={d.key}>
                  {d.work_range ? formatWorkRange(d.work_range) : date(d.date)}{' '}
                  · {hours(d.minutes)} · {d.description}
                </p>
              ))}
          </details>
        )
      })}
      {!total && (
        <p>
          {recent
            ? 'No new work since the last update.'
            : 'Work will appear as you use this project.'}
        </p>
      )}
      <div className={`${css.line} ${css.workTotal}`}>
        <b>
          {recent
            ? 'Work since last update'
            : issued
              ? 'Total worked'
              : 'Draft total'}
        </b>
        <strong aria-live="polite">{hours(total)}</strong>
      </div>
    </div>
  )
}

export function PrepaidOverview(props: Overview) {
  const { cycle, invoice, plan, request, issued } = props
  const prepaid = plan.prepaid
  if (!prepaid) return null
  const approved =
    cycle.approval.extraCents ??
    Math.round((cycle.approval.extraMinutes * plan.overage_rate_cents) / 60)
  const extra = plan.overage_minutes
  const gift = issued ? plan.gift : (cycle.gift ?? plan.gift)
  const applied = plan.gift?.minutes ?? 0
  return (
    <div className={css.overview}>
      <div className={css.prepaid}>
        <div className={css.balance}>
          <div className={css.line}>
            <h3>Prepaid balance</h3>
            {!issued && <span>Estimate</span>}
          </div>
          <strong>
            {plan.remaining_minutes < 60
              ? hours(plan.remaining_minutes)
              : formatDuration(plan.remaining_minutes)}{' '}
            remaining
          </strong>
          <progress
            aria-label="Retainer hours used"
            value={prepaid.consumed_minutes}
            max={prepaid.purchased_minutes || 1}
          />
          <div className={css.line}>
            <span>
              {hours(prepaid.consumed_minutes)} of{' '}
              {hours(prepaid.purchased_minutes)} used
            </span>
            <span>{money(prepaid.paid_cents)} received</span>
          </div>
          {extra > 0 && (
            <details className={css.divider}>
              <summary>{hours(extra)} outside prepaid time</summary>
              <p>
                Time worked before payment can exceed the prepaid balance. A
                later refresh only covers work after payment.
              </p>
              <p>
                {money(plan.overage_cents)} {issued ? 'charged' : 'estimated'} ·{' '}
                {money(approved)} approved
              </p>
            </details>
          )}
          {extra > 0 && plan.overage_cents > approved && !issued && (
            <p role="alert">
              {approved
                ? 'Extra time exceeds the recorded approval.'
                : 'No approval recorded for extra time.'}
            </p>
          )}
          <div className={css.buttons}>
            {gift && (
              <b>
                {gift.label} · {hours(applied)}
                {gift.minutes > applied && ` of ${hours(gift.minutes)} applied`}{' '}
                · {money(plan.gift?.value_cents ?? 0)}
              </b>
            )}
            {gift && gift.minutes > applied && (
              <p>
                The remaining {hours(gift.minutes - applied)} will cover any new
                work this period.
              </p>
            )}
            <GiftTime {...props} gift={gift} />
          </div>
        </div>
        {request}
        <details className={css.divider}>
          <summary>
            Payments &amp; expenses · {money(invoice.expenses_cents ?? 0)} spent
          </summary>
          <PrepaidLedger invoice={invoice} />
          <dl className={ledgerCss.ledger}>
            {invoice.expense_lines?.map((e) => (
              <div key={e.id}>
                <dt>{e.description}</dt>
                <dd>{money(e.amount_cents)}</dd>
              </div>
            ))}
            <ExpenseCredits invoice={invoice} />
          </dl>
          <p>{money(cycle.expenseLimit)} expense limit per statement.</p>
        </details>
        <IncludedWorkspace invoice={invoice} />
        <p>
          {issued ? 'Statement issued' : `Next statement ${date(cycle.next)}`}
        </p>
      </div>
      <WorkBreakdown {...props} />
    </div>
  )
}
