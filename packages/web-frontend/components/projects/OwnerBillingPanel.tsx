'use client'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type ComponentProps, type ReactNode, useState } from 'react'
import {
  type AnnualTotals,
  type BillingInvoice,
  type BillingUpdate,
  fetchOwnerBilling,
  type OwnerCost,
  ownerBillingCsvUrl,
  type PaymentStatus,
  saveOwnerBilling,
} from '@/lib/api/owner-billing'
import { formatMoney } from '@/lib/api/time'
import styles from './OwnerBillingPanel.module.css'
import project from './ProjectsPage.module.css'
import time from './ProjectTimeTab.module.css'
import review from './TimeReview.module.css'

function Field({
  label,
  ...input
}: ComponentProps<'input'> & { label: string }) {
  return (
    <label>
      {label}
      <input className={time.input} required {...input} />
    </label>
  )
}

interface EditProps {
  projectId: string
  children: ReactNode
  read: (fields: FormData) => BillingUpdate
  cost?: OwnerCost
}

function Editor({ summary, ...props }: EditProps & { summary: ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <details
      className={review.row}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{summary}</summary>
      {open && <EditForm {...props} close={() => setOpen(false)} />}
    </details>
  )
}

function EditForm({
  projectId,
  children,
  read,
  cost,
  close,
}: EditProps & { close: () => void }) {
  const client = useQueryClient()
  const save = useMutation({
    mutationFn: (update: BillingUpdate) => saveOwnerBilling(projectId, update),
    gcTime: 0,
    onSuccess: async () => {
      // Receipts, costs and the reserve affect the estimate in every project.
      await client.invalidateQueries({
        queryKey: ['time', 'invoices'],
        predicate: ({ queryKey }) => queryKey[3] === 'owner-billing',
      })
      close()
    },
  })
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        save.mutate(read(new FormData(event.currentTarget)))
      }}
    >
      <fieldset className={styles.fields} disabled={save.isPending}>
        {children}
        <button type="submit" className="lantern-btn small primary">
          {save.isPending ? 'Saving…' : 'Save'}
        </button>
        <button type="button" className="lantern-btn small" onClick={close}>
          Cancel
        </button>
        {cost && (
          <button
            type="button"
            className={`lantern-btn small ${time.miniBtnDanger}`}
            onClick={() => {
              if (
                window.confirm(
                  `Void ${cost.description} (${formatMoney(cost.amount_cents)})?`,
                )
              )
                save.mutate({ id: cost.id, void: true })
            }}
          >
            Void cost
          </button>
        )}
      </fieldset>
      {save.isError && (
        <p className={time.errorText} role="alert">
          {save.error.message}
        </p>
      )}
    </form>
  )
}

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
      projectId={projectId}
      cost={cost}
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
      read={(fields) => ({
        id: cost?.id,
        description: String(fields.get('description')).trim(),
        incurred_on: String(fields.get('incurred_on')),
        amount_cents: Math.round(Number(fields.get('amount')) * 100),
      })}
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

function Estimate({
  totals,
  projectId,
}: {
  totals: AnnualTotals
  projectId: string
}) {
  const gaps = [
    totals.unknown_payments &&
      `Unknown payments across all years (${totals.unknown_payments})`,
    totals.unsupported_invoices &&
      `Unsupported invoices excluded (${totals.unsupported_invoices})`,
    totals.unclassified_cents &&
      `Unclassified receipts ${formatMoney(totals.unclassified_cents)}`,
  ].filter(Boolean)
  return (
    <>
      <dl
        className={`${review.totals} ${styles.totals}`}
        aria-label="All projects"
      >
        <div>
          <dt>Received</dt>
          <dd>{formatMoney(totals.received_cents)}</dd>
        </div>
        <div>
          <dt>Recorded costs ({totals.cost_count})</dt>
          <dd>{formatMoney(totals.cost_cents)}</dd>
        </div>
        <div>
          <dt>Net</dt>
          <dd>{formatMoney(totals.net_cents)}</dd>
        </div>
        <div>
          <dt>Reserve estimate</dt>
          <dd>{formatMoney(totals.reserve_cents)}</dd>
        </div>
      </dl>
      <p className={review.hint}>
        Services {formatMoney(totals.service_cents)} · Subscriptions{' '}
        {formatMoney(totals.subscription_cents)} · Reimbursements{' '}
        {formatMoney(totals.reimbursement_cents)} · Less discounts{' '}
        {formatMoney(totals.discount_cents)}
      </p>
      {gaps.length > 0 && (
        <p className={styles.warning}>
          <strong>Incomplete</strong> · {gaps.join(' · ')}
        </p>
      )}
      <p className={review.hint}>
        Receipts use payment dates. Only costs you enter count. Check for
        missing costs. No deductions assumed.
      </p>
      <Editor
        projectId={projectId}
        summary={
          <>
            <strong>Reserve target</strong> · {totals.reserve_percent}% of
            positive net · All projects and years
          </>
        }
        read={(fields) => ({ reserve_percent: Number(fields.get('percent')) })}
      >
        <Field
          label="Reserve target (%)"
          type="number"
          name="percent"
          min="0"
          max="100"
          step="0.01"
          inputMode="decimal"
          defaultValue={totals.reserve_percent}
        />
      </Editor>
    </>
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
  const { totals, invoices, costs, today } = query.data
  const costProps = { projectId, year, today }
  return (
    <>
      {query.isFetching && <span role="status">Refreshing owner billing…</span>}
      <Estimate totals={totals} projectId={projectId} />
      <section>
        <strong>Actual costs</strong> <small>· This project · {year}</small>
        <CostEditor {...costProps} />
        {!costs.length && <p className={review.hint}>No costs recorded.</p>}
        {costs.map((cost) => (
          <CostEditor key={cost.id} {...costProps} cost={cost} />
        ))}
      </section>
      <section>
        <strong>Invoice payments</strong>{' '}
        <small>· This project · All years</small>
        {!invoices.length && <p className={review.hint}>No issued invoices.</p>}
        {invoices.map((invoice) => (
          <Editor
            key={invoice.id}
            projectId={projectId}
            summary={
              <>
                <strong>{invoice.number}</strong> · Issued {invoice.issued_on} ·{' '}
                {formatMoney(invoice.total_cents)} · {statuses[invoice.status]}{' '}
                {invoice.paid_on}
              </>
            }
            read={(fields) => ({
              invoice_id: invoice.id,
              status: fields.get('status') as PaymentStatus,
              paid_on: fields.get('paid_on') as string | null,
            })}
          >
            <PaymentFields invoice={invoice} today={today} />
          </Editor>
        ))}
      </section>
    </>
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
  const year = selection ?? current
  const valid = /^[1-9]\d{3}$/.test(year) && year <= current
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
              <strong>All projects</strong>
              <Field
                label="Year"
                type="number"
                inputMode="numeric"
                value={year}
                min="1000"
                max={current}
                onChange={(event) => setYear(event.target.value)}
              />
              {valid && (
                <>
                  <small>
                    {year === current ? 'Year to date' : 'Full year'}
                  </small>
                  <a
                    className="lantern-btn small"
                    download
                    href={ownerBillingCsvUrl(projectId, Number(year))}
                  >
                    Download {year} CSV
                  </a>
                </>
              )}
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
