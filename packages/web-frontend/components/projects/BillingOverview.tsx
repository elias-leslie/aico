'use client'

import { useQuery } from '@tanstack/react-query'
import Link from 'next/link'
import { useState } from 'react'
import {
  billingCsvUrl,
  fetchBillingOverview,
  type Overview,
} from '@/lib/api/billing-overview'
import { type AnnualTotals, saveOwnerBilling } from '@/lib/api/owner-billing'
import { formatMoney } from '@/lib/api/time'
import { retryAuthSession, useAuthSession } from '@/lib/hooks/use-auth-session'
import { FilingReview, TaxReview } from './BillingOverviewTax'
import { ProjectRecords, validYear, YearField } from './OwnerBillingPanel'
import styles from './OwnerBillingPanel.module.css'
import { Editor, Field } from './OwnerBillingPanelEditor'
import project from './ProjectsPage.module.css'
import time from './ProjectTimeTab.module.css'
import review from './TimeReview.module.css'

function Breakdown({ totals }: { totals: AnnualTotals }) {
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
    </>
  )
}

function Estimate({ data }: { data: Overview }) {
  const { totals, projects, tax_paid_cents, remaining_cents } = data
  return (
    <section>
      <dl
        className={`${review.totals} ${styles.totals}`}
        aria-label="Annual totals"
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
        <div>
          <dt>Tax payments</dt>
          <dd>{formatMoney(tax_paid_cents)}</dd>
        </div>
        <div>
          <dt>Remaining target</dt>
          <dd>{formatMoney(remaining_cents)}</dd>
        </div>
      </dl>
      <Breakdown totals={totals} />
      {data.expense_credit_cents !== undefined && (
        <p>
          Unused expense credit across projects ·{' '}
          {formatMoney(data.expense_credit_cents)}
        </p>
      )}
      <p className={review.hint}>
        Receipts use payment dates. Only costs you enter count. Check for
        missing costs. No deductions assumed.
      </p>
      <Editor
        summary={
          <>
            <strong>Reserve target</strong> · {totals.reserve_percent}% of
            positive net · All projects and years
          </>
        }
        submit={(fields) =>
          saveOwnerBilling(projects[0].id, {
            reserve_percent: Number(fields.get('percent')),
          })
        }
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
    </section>
  )
}

function projectNames(payer: Overview['payers'][number]) {
  return payer.projects.length === 1 && payer.projects[0] === payer.name
    ? ''
    : payer.projects.join(', ')
}

function PayersAndProjects({ data }: { data: Overview }) {
  const [filter, setFilter] = useState('')
  const matches = (id: string | null) =>
    !filter || (id ?? 'unlinked') === filter
  const payers = data.payers.filter((payer) => matches(payer.id))
  const projects = data.projects.filter((project) => matches(project.payer_id))
  return (
    <div className={review.form}>
      <section>
        <div className={time.addFoot}>
          <h2>Payers and 1099s</h2>
          <a
            href={data.links.w9}
            className="lantern-btn small"
            target="_blank"
            rel="noreferrer"
          >
            IRS Form W-9
          </a>
        </div>
        <label className={styles.filter}>
          Payer
          <select
            className={time.input}
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          >
            <option value="">All payers</option>
            {data.payers.map((payer) => {
              if (payer.id === null) return null
              const names = projectNames(payer)
              return (
                <option key={payer.id} value={payer.id}>
                  {payer.name}
                  {names && ` · ${names}`}
                </option>
              )
            })}
            {data.projects.some((p) => p.payer_id === null) && (
              <option value="unlinked">No payer linked</option>
            )}
          </select>
        </label>
        {!payers.length && (
          <p className={styles.warning}>No payer breakdown available.</p>
        )}
        {payers.map((payer) => {
          const { totals } = payer
          return (
            <section
              key={payer.id ?? `unlinked:${payer.projects.join()}`}
              className={styles.payer}
            >
              <h3>
                {payer.name}
                {projectNames(payer) && <small> · {projectNames(payer)}</small>}
              </h3>
              <p>
                Received {formatMoney(totals.received_cents)} · Costs{' '}
                {formatMoney(totals.cost_cents)} · Net{' '}
                {formatMoney(totals.net_cents)} · Reserve{' '}
                {formatMoney(totals.reserve_cents)}
              </p>
              <Breakdown totals={totals} />
              <FilingReview payer={payer} year={data.year} today={data.today} />
            </section>
          )
        })}
      </section>
      <Projects data={data} projects={projects} />
    </div>
  )
}

function Projects({
  data,
  projects,
}: {
  data: Overview
  projects: Overview['projects']
}) {
  return (
    <section>
      <h2>Project payments and costs</h2>
      {projects.map(({ id, name, client, payer_id }) => (
        <div key={id} className={styles.projectRow}>
          <details className={project.disclosure}>
            <summary>
              {name}
              {client && client !== name && ` · ${client}`}
              {payer_id === null && <small> · No payer linked</small>}
            </summary>
            <div className={review.form}>
              <ProjectRecords
                projectId={id}
                year={data.year}
                today={data.today}
                invoices={data.invoices.filter(
                  (invoice) => invoice.project_id === id,
                )}
                costs={data.costs.filter((cost) => cost.project_id === id)}
                expense_receipts={data.expense_receipts?.filter(
                  (receipt) => receipt.project_id === id,
                )}
              />
            </div>
          </details>
          <Link
            href={`/projects?id=${encodeURIComponent(id)}&tab=time`}
            aria-label={`Time for ${name}`}
          >
            Time
          </Link>
        </div>
      ))}
    </section>
  )
}

function Retry({ message, retry }: { message: string; retry: () => void }) {
  return (
    <div className={time.addFoot}>
      <span role="alert" className={time.errorText}>
        {message}
      </span>
      <button type="button" className="lantern-btn small" onClick={retry}>
        Try again
      </button>
    </div>
  )
}

function OwnerOverview() {
  const [selection, select] = useState<{ year: string; current: string }>()
  const valid = !selection || validYear(selection.year, selection.current)
  const year = selection && valid ? Number(selection.year) : undefined
  const query = useQuery({
    // null project ID shares the project editors' invalidation, without a second request per project.
    queryKey: ['time', 'invoices', null, 'owner-billing', year],
    queryFn: ({ signal }) => fetchBillingOverview(year, signal),
    enabled: valid,
    gcTime: 0,
    staleTime: 0,
    retry: false,
  })
  const data = query.data
  const current = data?.today.slice(0, 4) ?? selection?.current
  return (
    <>
      <header className={time.addFoot}>
        <h1 className={project.listTitle}>Billing</h1>
        <small>Private · All billing-enabled projects</small>
        {current && (
          <YearField
            current={current}
            year={selection?.year ?? String(data?.year)}
            change={(year) => select({ year, current })}
          />
        )}
        {valid && !query.isError && data && data.projects.length > 0 && (
          <>
            <small>
              {String(data.year) === current ? 'Year to date' : 'Full year'}
            </small>
            <a
              className="lantern-btn small"
              download
              href={billingCsvUrl(data.year)}
            >
              Download {data.year} CPA CSV · All projects
            </a>
            {data.review_year !== undefined &&
              data.review_year !== data.year &&
              data.review_year < Number(current) && (
                <button
                  type="button"
                  className="lantern-btn small"
                  onClick={() =>
                    select({
                      year: String(data.review_year),
                      current: data.today.slice(0, 4),
                    })
                  }
                >
                  Review {data.review_year} taxes
                </button>
              )}
          </>
        )}
      </header>
      {!valid ? (
        <p role="alert" className={time.errorText}>
          Enter a four-digit year through {current}.
        </p>
      ) : query.isError ? (
        <Retry message={query.error.message} retry={() => query.refetch()} />
      ) : !data ? (
        <p role="status">Loading billing…</p>
      ) : !data.projects.length ? (
        <p role="status">No projects have billing enabled.</p>
      ) : (
        <div key={data.year} className={review.form}>
          {query.isFetching && <p role="status">Refreshing billing…</p>}
          <Estimate data={data} />
          <div className={styles.columns}>
            <PayersAndProjects data={data} />
            <TaxReview data={data} />
          </div>
        </div>
      )}
    </>
  )
}

export function BillingOverview() {
  const { status, role } = useAuthSession()
  return (
    <main
      className={`${styles.panel} ${styles.page} ${review.panels}`}
      data-no-print="true"
    >
      <div className={review.form}>
        {status === 'checking' ? (
          <p role="status">Checking access…</p>
        ) : status === 'failed' ? (
          <Retry message="Couldn’t check access." retry={retryAuthSession} />
        ) : status === 'ready' && role === 'owner' ? (
          <OwnerOverview />
        ) : (
          <p>Only the owner can view billing.</p>
        )}
      </div>
    </main>
  )
}
