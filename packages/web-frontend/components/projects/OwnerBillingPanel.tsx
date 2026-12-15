'use client'

import { useQuery } from '@tanstack/react-query'
import Link from 'next/link'
import { useRef, useState } from 'react'
import {
  type BillingInvoice,
  type ExpenseReceipt,
  fetchOwnerBilling,
  type OwnerBilling,
  type OwnerCost,
  type PaymentStatus,
  saveOwnerBilling,
} from '@/lib/api/owner-billing'
import { formatMoney } from '@/lib/api/time'
import { useOwnerQueries } from '@/lib/hooks/use-auth-session'
import styles from './OwnerBillingPanel.module.css'
import { Editor, Field } from './OwnerBillingPanelEditor'
import project from './ProjectsPage.module.css'
import time from './ProjectTimeTab.module.css'
import review from './TimeReview.module.css'

const statuses = { unknown: 'Unknown', unpaid: 'Unpaid', paid: 'Paid in full' }

function PaymentFields({
  invoice,
  today,
}: {
  invoice: BillingInvoice
  today: string
}) {
  const [paid, setPaid] = useState(invoice.status === 'paid')
  return (
    <>
      <label>
        Payment status
        <select
          name="status"
          className={time.input}
          defaultValue={invoice.status}
          onChange={(event) => setPaid(event.target.value === 'paid')}
        >
          {Object.entries(statuses).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {paid && (
        <Field
          label="Paid on"
          name="paid_on"
          type="date"
          max={today}
          defaultValue={invoice.paid_on ?? today}
        />
      )}
    </>
  )
}

function ExpenseReceiptEditor({
  projectId,
  today,
}: {
  projectId: string
  today: string
}) {
  const attempt = useRef<string | null>(null)
  return (
    <Editor
      summary={<strong>Record expense payment</strong>}
      submit={async (fields) => {
        attempt.current ??= crypto.randomUUID()
        await saveOwnerBilling(projectId, {
          kind: 'expense-receipt',
          id: attempt.current,
          received_on: String(fields.get('received_on')),
          amount_cents: Math.round(Number(fields.get('amount')) * 100),
        })
        attempt.current = null
      }}
    >
      <p>
        Record money received for expenses. It will be credited against eligible
        expenses.
      </p>
      <Field
        label="Amount received ($)"
        name="amount"
        type="number"
        min="0.01"
        step="0.01"
        inputMode="decimal"
      />
      <Field
        label="Date received"
        name="received_on"
        type="date"
        max={today}
        defaultValue={today}
      />
    </Editor>
  )
}

function CostEditor({
  projectId,
  today,
  year,
  cost,
}: {
  projectId: string
  today: string
  year: number
  cost?: OwnerCost
}) {
  return (
    <Editor
      undo={
        cost && {
          label: 'Void cost',
          confirm: `Void ${cost.description} (${formatMoney(cost.amount_cents)})?`,
          run: () => saveOwnerBilling(projectId, { id: cost.id, void: true }),
        }
      }
      summary={
        cost ? (
          <>
            <strong>{cost.description}</strong> · {cost.incurred_on} ·{' '}
            {formatMoney(cost.amount_cents)}
          </>
        ) : (
          <strong>Add cost</strong>
        )
      }
      submit={(fields) =>
        saveOwnerBilling(projectId, {
          id: cost?.id,
          description: String(fields.get('description')).trim(),
          incurred_on: String(fields.get('incurred_on')),
          amount_cents: Math.round(Number(fields.get('amount')) * 100),
        })
      }
    >
      <Field
        label="Description"
        name="description"
        maxLength={120}
        pattern=".*\S.*"
        defaultValue={cost?.description}
      />
      <Field
        label="Amount ($)"
        name="amount"
        type="number"
        min="0.01"
        step="0.01"
        inputMode="decimal"
        defaultValue={cost && (cost.amount_cents / 100).toFixed(2)}
      />
      <Field
        label="Date paid"
        name="incurred_on"
        type="date"
        max={today}
        defaultValue={
          cost?.incurred_on ?? (today.startsWith(`${year}-`) ? today : '')
        }
      />
    </Editor>
  )
}

function Records({ projectId, year }: { projectId: string; year: number }) {
  const query = useQuery({
    // useIssueInvoice invalidates this prefix for the current project.
    queryKey: ['time', 'invoices', projectId, 'owner-billing', year],
    queryFn: ({ signal }) => fetchOwnerBilling(projectId, year, signal),
    gcTime: 0,
    staleTime: 0,
    retry: false,
  })
  if (query.isError) {
    return (
      <div className={time.addFoot}>
        <span className={time.errorText} role="alert">
          {query.error.message}
        </span>
        <button
          type="button"
          className="lantern-btn small"
          onClick={() => query.refetch()}
        >
          Try again
        </button>
      </div>
    )
  }
  if (query.isPending) return <span role="status">Loading owner billing…</span>
  return (
    <>
      {query.isFetching && <span role="status">Refreshing owner billing…</span>}
      <ProjectRecords projectId={projectId} {...query.data} />
    </>
  )
}

export function ProjectRecords({
  projectId,
  year,
  today,
  invoices,
  costs,
  expense_receipts = [],
  expense_credit_cents,
}: Pick<
  OwnerBilling,
  | 'year'
  | 'today'
  | 'invoices'
  | 'costs'
  | 'expense_receipts'
  | 'expense_credit_cents'
> & {
  projectId: string
}) {
  const costProps = { projectId, year, today }
  return (
    <>
      <section>
        <strong>Actual costs</strong> <small>· This project · {year}</small>
        <CostEditor {...costProps} />
        {!costs.length && <p className={review.hint}>No costs recorded.</p>}
        {costs.map((cost) => (
          <CostEditor key={cost.id} {...costProps} cost={cost} />
        ))}
      </section>
      <section>
        <strong>Expense payments received</strong> <small>· This project</small>
        <ExpenseReceiptEditor projectId={projectId} today={today} />
        {expense_credit_cents !== undefined && (
          <p>Unused expense credit · {formatMoney(expense_credit_cents)}</p>
        )}
        {!expense_receipts.length && (
          <p className={review.hint}>No expense payments recorded.</p>
        )}
        {expense_receipts.map((receipt: ExpenseReceipt) => (
          <p key={receipt.id}>
            {receipt.received_on} · {formatMoney(receipt.amount_cents)}
          </p>
        ))}
      </section>
      <section>
        <strong>Invoice payments</strong>{' '}
        <small>· This project · All years</small>
        {!invoices.length && <p className={review.hint}>No issued invoices.</p>}
        {invoices.map((invoice) => (
          <Editor
            key={invoice.id}
            summary={
              <>
                <strong>{invoice.number}</strong> · Issued {invoice.issued_on} ·{' '}
                {formatMoney(invoice.total_cents)} · {statuses[invoice.status]}{' '}
                {invoice.paid_on}
              </>
            }
            submit={(fields) =>
              saveOwnerBilling(projectId, {
                invoice_id: invoice.id,
                status: fields.get('status') as PaymentStatus,
                paid_on: fields.get('paid_on') as string | null,
              })
            }
          >
            <PaymentFields invoice={invoice} today={today} />
          </Editor>
        ))}
      </section>
    </>
  )
}

export function validYear(year: string, current: string) {
  return /^[1-9]\d{3}$/.test(year) && year <= current
}

export function YearField({
  year,
  current,
  change,
}: {
  year: string
  current: string
  change: (year: string) => void
}) {
  return (
    <Field
      label="Year"
      type="number"
      inputMode="numeric"
      value={year}
      min="1000"
      max={current}
      onChange={(event) => change(event.target.value)}
    />
  )
}

export function OwnerBillingPanel({
  projectId,
  ownerToday,
}: {
  projectId: string
  ownerToday?: string
}) {
  const [open, setOpen] = useState(false)
  const current = ownerToday?.slice(0, 4) ?? String(new Date().getFullYear())
  const [selection, setYear] = useState<string>()
  if (!useOwnerQueries()) return null
  const year = selection ?? current
  const valid = validYear(year, current)
  return (
    <div className={`${review.panels} ${styles.panel}`} data-no-print="true">
      <details
        className={project.disclosure}
        onToggle={(event) => setOpen(event.currentTarget.open)}
      >
        <summary>
          Owner billing <small>· Private</small>
        </summary>
        {open && (
          <div className={review.form}>
            <div className={time.addFoot}>
              <YearField year={year} current={current} change={setYear} />
              <Link href="/billing" className="lantern-btn small">
                Billing across projects
              </Link>
            </div>
            {valid ? (
              <Records key={year} projectId={projectId} year={Number(year)} />
            ) : (
              <span role="alert" className={time.errorText}>
                Enter a four-digit year through {current}.
              </span>
            )}
          </div>
        )}
      </details>
    </div>
  )
}
