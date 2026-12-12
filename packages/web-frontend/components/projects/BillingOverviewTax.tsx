import { useState } from 'react'
import { type Overview, saveBillingOverview } from '@/lib/api/billing-overview'
import { formatDateLong, formatMoney } from '@/lib/api/time'
import styles from './OwnerBillingPanel.module.css'
import { Editor, Field } from './OwnerBillingPanelEditor'
import time from './ProjectTimeTab.module.css'
import review from './TimeReview.module.css'

type Calendar = Pick<Overview, 'year' | 'today'>
type Payer = Overview['payers'][number]

function difference(amount: number, paid: number) {
  const delta = amount - paid
  return delta === 0
    ? 'Matches recorded payments'
    : `${formatMoney(Math.abs(delta))} ${delta > 0 ? 'above' : 'below'} recorded payments`
}

function FormReceipt({ payer, today }: { payer: Payer; today: string }) {
  const { received_on, amount_cents } = payer.form ?? {}
  const [amount, setAmount] = useState(
    amount_cents == null ? '' : (amount_cents / 100).toFixed(2),
  )
  const cents = Math.round(Number(amount) * 100)
  return (
    <>
      <Field
        label="Received on"
        name="received_on"
        type="date"
        required={amount !== ''}
        max={today}
        defaultValue={received_on ?? ''}
      />
      <Field
        label="1099 amount ($)"
        name="amount"
        type="number"
        inputMode="decimal"
        min="0"
        step="0.01"
        required={false}
        value={amount}
        onChange={(event) => setAmount(event.target.value)}
      />
      {amount && cents !== amount_cents && (
        <span role="status" className={review.hint}>
          {difference(cents, payer.totals.received_cents)}
        </span>
      )}
    </>
  )
}

export function FilingReview({
  payer,
  year,
  today,
}: Calendar & { payer: Payer }) {
  const { id, form, totals } = payer
  if (id === null)
    return (
      <p className={styles.warning}>
        No payer linked. Choose a payer in Time to review a 1099.
      </p>
    )
  const { expected, received_on, amount_cents, reviewed_on } = form ?? {}
  return (
    <Editor
      summary={
        <>
          <strong>1099</strong> ·{' '}
          {expected == null
            ? 'Expectation unknown'
            : expected
              ? 'Expected'
              : 'Not expected'}
          {received_on ? ` · Received ${received_on}` : ' · No receipt date'}
          {amount_cents == null ? (
            ' · No amount'
          ) : (
            <>
              {' '}
              · {formatMoney(amount_cents)} ·{' '}
              <span
                className={
                  amount_cents !== totals.received_cents
                    ? styles.warning
                    : undefined
                }
              >
                {difference(amount_cents, totals.received_cents)}
              </span>
            </>
          )}
          {reviewed_on ? ` · Reviewed ${reviewed_on}` : ' · Not reviewed'}
        </>
      }
      action={
        <button
          type="submit"
          className="lantern-btn small"
          name="review"
          value={reviewed_on ? 'undo' : 'today'}
        >
          {reviewed_on ? 'Undo review' : 'Mark reviewed'}
        </button>
      }
      submit={(fields) => {
        const expected = fields.get('expected')
        const amount = fields.get('amount')
        const review = fields.get('review')
        return saveBillingOverview('form', {
          year,
          payer_id: id,
          expected: expected ? expected === 'yes' : null,
          received_on: String(fields.get('received_on')) || null,
          amount_cents: amount ? Math.round(Number(amount) * 100) : null,
          reviewed_on:
            review === 'undo'
              ? null
              : String(fields.get('reviewed_on')) ||
                (review === 'today' ? today : null),
        })
      }}
    >
      <label>
        1099 expected
        <select
          className={time.input}
          name="expected"
          defaultValue={expected == null ? '' : expected ? 'yes' : 'no'}
        >
          <option value="">Unknown</option>
          <option value="yes">Yes</option>
          <option value="no">No</option>
        </select>
      </label>
      <FormReceipt payer={payer} today={today} />
      <Field
        label="Reviewed on"
        name="reviewed_on"
        type="date"
        required={false}
        max={today}
        defaultValue={reviewed_on ?? ''}
      />
    </Editor>
  )
}

const quarters = [1, 2, 3, 4]

function TaxPaymentEditor({
  year,
  today,
  payment,
}: Calendar & { payment?: Overview['tax_payments'][number] }) {
  return (
    <Editor
      summary={
        payment ? (
          <>
            <strong>{formatMoney(payment.amount_cents)}</strong> · Paid{' '}
            {payment.paid_on} · {payment.tax_year}{' '}
            {payment.quarter ? `Q${payment.quarter}` : '· No quarter'}
          </>
        ) : (
          <strong>Add tax payment</strong>
        )
      }
      undo={
        payment && {
          label: 'Undo payment',
          confirm: `Remove the record of ${formatMoney(payment.amount_cents)} paid on ${payment.paid_on}?`,
          run: () =>
            saveBillingOverview('tax-payment', { id: payment.id, void: true }),
        }
      }
      submit={(fields) =>
        saveBillingOverview('tax-payment', {
          id: payment?.id,
          tax_year: Number(fields.get('year')),
          amount_cents: Math.round(Number(fields.get('amount')) * 100),
          paid_on: String(fields.get('paid_on')),
          quarter: Number(fields.get('quarter')) || null,
        })
      }
    >
      <Field
        label="Amount ($)"
        name="amount"
        type="number"
        inputMode="decimal"
        min="0.01"
        step="0.01"
        defaultValue={payment && (payment.amount_cents / 100).toFixed(2)}
      />
      <Field
        label="Paid on"
        name="paid_on"
        type="date"
        max={today}
        defaultValue={payment?.paid_on ?? today}
      />
      <Field
        label="Tax year"
        name="year"
        type="number"
        inputMode="numeric"
        min="1000"
        max={today.slice(0, 4)}
        defaultValue={payment?.tax_year ?? year}
      />
      <label>
        Quarter
        <select
          name="quarter"
          className={time.input}
          defaultValue={payment?.quarter ?? ''}
        >
          <option value="">Unspecified</option>
          {quarters.map((q) => (
            <option key={q} value={q}>
              Q{q}
            </option>
          ))}
        </select>
      </label>
    </Editor>
  )
}

const steps = {
  receipts: 'Receipts reconciled',
  expenses: 'Expenses reviewed',
  filed: 'Return filed',
}

export function TaxReview({ data }: { data: Overview }) {
  const { year, today, periods, tax_payments, checklist, links } = data
  return (
    <div className={review.form}>
      <section className={styles.calendar}>
        <h2>
          Estimated tax payments <small>· All projects</small>
        </h2>
        <p className={review.hint}>Review whether to pay on these dates.</p>
        <dl className={styles.dates}>
          {quarters.map((quarter) => {
            const due = periods.find((p) => p.quarter === quarter)?.due
            return (
              <div key={quarter}>
                <dt>Q{quarter}</dt>
                <dd>
                  {due ? (
                    <time dateTime={due}>{formatDateLong(due)}</time>
                  ) : (
                    'Date unavailable'
                  )}
                </dd>
              </div>
            )
          })}
        </dl>
        <div className={time.addFoot}>
          <a
            className="lantern-btn small"
            href={links.guidance}
            target="_blank"
            rel="noreferrer"
          >
            IRS payment dates
          </a>
          <a
            className="lantern-btn small"
            href={links.direct_pay}
            target="_blank"
            rel="noreferrer"
          >
            IRS Direct Pay
          </a>
        </div>
        <TaxPaymentEditor year={year} today={today} />
        {tax_payments.length === 0 && (
          <p className={review.hint}>
            No payments recorded for tax year {year}.
          </p>
        )}
        {tax_payments.map((payment) => (
          <TaxPaymentEditor
            key={payment.id}
            year={year}
            today={today}
            payment={payment}
          />
        ))}
      </section>
      <section>
        <h2>
          {year} checklist <small>· All projects</small>
        </h2>
        {(Object.keys(steps) as (keyof typeof steps)[]).map((item) => {
          const date = checklist[item]
          const record = (date: string | null) =>
            saveBillingOverview('checklist', { year, item, date })
          return (
            <Editor
              key={item}
              summary={
                <>
                  <strong>{steps[item]}</strong> · {date ?? 'Open'}
                </>
              }
              undo={
                date ? { label: 'Undo', run: () => record(null) } : undefined
              }
              submit={(fields) => record(String(fields.get('date')))}
            >
              <Field
                label="Completed on"
                name="date"
                type="date"
                max={today}
                defaultValue={date ?? today}
              />
            </Editor>
          )
        })}
      </section>
    </div>
  )
}
