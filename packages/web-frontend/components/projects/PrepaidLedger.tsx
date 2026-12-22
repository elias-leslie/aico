import {
  formatDateLong as date,
  formatDuration,
  formatMoney,
  type InvoiceSnapshot,
} from '@/lib/api/time'
import css from './InvoiceView.module.css'

export function hours(minutes: number) {
  if (minutes % 60 === 0) return `${minutes / 60}h`
  return minutes < 60 ? `${minutes}m` : formatDuration(minutes)
}

// Identical payments and entries can recur without public IDs.
export function datedRows<T extends { date: string }>(rows: readonly T[]) {
  const counts = new Map<string, number>()
  return rows.map((row) => {
    const n = (counts.get(row.date) ?? 0) + 1
    counts.set(row.date, n)
    return { ...row, key: `${row.date}-${n}` }
  })
}

export function IncludedWorkspace({ invoice }: { invoice: InvoiceSnapshot }) {
  const usage = invoice.presentation?.cycle?.includedWorkspace
  if (!usage) return null
  return (
    <dl className={css.ledger} aria-label="Included services">
      <div className={css.allowance}>
        <dt>
          <strong>Aico managed workspace · Included</strong>
          <span className={css.description}>{usage}</span>
        </dt>
        <dd>{formatMoney(0, invoice.currency)}</dd>
      </div>
    </dl>
  )
}

export function PrepaidLedger({ invoice }: { invoice: InvoiceSnapshot }) {
  const plan = invoice.retainer_summary
  const payments = invoice.presentation?.cycle?.payments
  if (!plan?.prepaid) return null
  const gift = plan.gift
  return (
    <dl className={css.ledger} aria-label="Prepaid time">
      {gift && (
        <div className={css.allowance}>
          <dt>
            <strong>
              {gift.label} · {hours(gift.minutes)}
            </strong>
            <span className={css.description}>
              Valued at {formatMoney(gift.value_cents, invoice.currency)},
              provided at no charge.
            </span>
          </dt>
          <dd>{formatMoney(0, invoice.currency)}</dd>
        </div>
      )}
      <div>
        <dt>Opening balance</dt>
        <dd>{hours(plan.carryover_minutes)}</dd>
      </div>
      {payments
        ? datedRows(payments).map((p) => (
            <div key={p.key}>
              <dt>
                {p.opening
                  ? 'Initial payment'
                  : `${date(p.date)} · Refresh paid`}
                {' · '}
                {formatMoney(p.cents, invoice.currency)}
              </dt>
              <dd>+ {hours(p.minutes)}</dd>
            </div>
          ))
        : plan.prepaid.received_cents > 0 && (
            <div>
              <dt>
                Payments received ·{' '}
                {formatMoney(plan.prepaid.received_cents, invoice.currency)}
              </dt>
              <dd>+ {hours(plan.included_minutes)}</dd>
            </div>
          )}
      <div>
        <dt>Prepaid time used</dt>
        <dd>− {hours(plan.available_minutes - plan.remaining_minutes)}</dd>
      </div>
      <div>
        <dt>
          <strong>Carrying forward</strong>
        </dt>
        <dd>{hours(plan.remaining_minutes)}</dd>
      </div>
    </dl>
  )
}

export function ExpenseCredits({ invoice }: { invoice: InvoiceSnapshot }) {
  const cycle = invoice.presentation?.cycle
  const payments = cycle?.expensePayments ?? []
  const before = cycle?.expenseCreditBefore ?? 0
  const applied = invoice.expense_credit_cents ?? 0
  const money = (cents: number) => formatMoney(cents, invoice.currency)
  if (!payments.length && !before)
    return applied ? (
      <div>
        <dt>Expense payment received</dt>
        <dd>−{money(applied)}</dd>
      </div>
    ) : null

  const remaining = payments.reduce((sum, p) => sum + p.cents, before) - applied
  return (
    <>
      {before > 0 && (
        <div>
          <dt>Previous expense credit</dt>
          <dd>−{money(before)}</dd>
        </div>
      )}
      {datedRows(payments).map((p) => (
        <div key={p.key}>
          <dt>{date(p.date)} · Expense payment received</dt>
          <dd>−{money(p.cents)}</dd>
        </div>
      ))}
      {remaining > 0 && (
        <div>
          <dt>Expense credit carrying forward</dt>
          <dd>{money(remaining)}</dd>
        </div>
      )}
    </>
  )
}
