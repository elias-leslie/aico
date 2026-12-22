'use client'

import { ExternalLink, Printer } from 'lucide-react'
import Link from 'next/link'
import {
  formatDateLong,
  formatMoney,
  formatSyncTimestamp,
  type InvoiceSnapshot,
} from '@/lib/api/time'
import { formatWorkRange } from '@/lib/work-range'
import styles from './InvoiceView.module.css'
import {
  datedRows,
  ExpenseCredits,
  hours,
  IncludedWorkspace,
  PrepaidLedger,
} from './PrepaidLedger'

type WorkGroup = NonNullable<
  InvoiceSnapshot['presentation']
>['deliverables'][number]

// For itemized invoices, keep the overview to six rows. Preserve every title and sum the already
// rounded amounts. The appendix still uses the original groups.
function overview(groups: readonly WorkGroup[]) {
  if (groups.length <= 6) return groups
  const rest = groups.slice(5)
  return [
    ...groups.slice(0, 5),
    {
      title: rest.map((group) => group.title).join(' · '),
      description: '',
      minutes: rest.reduce((sum, group) => sum + group.minutes, 0),
      amount_cents: rest.reduce((sum, group) => sum + group.amount_cents, 0),
    },
  ]
}

function coversHours(invoice: InvoiceSnapshot) {
  return (invoice.retainer_summary ?? invoice.retainer_line)?.includes_hours
}

function clientName(invoice: InvoiceSnapshot) {
  // Older invoices can contain unreviewed text or a project fallback.
  if (!invoice.presentation) return null
  const name = invoice.client.name.trim()
  const normalized = name.toLowerCase()
  if (normalized === invoice.project_name.trim().toLowerCase()) {
    return invoice.client_name_confirmed === true ? name : null
  }
  return normalized === invoice.project_id.trim().toLowerCase() ? null : name
}

function publicNumber(invoice: InvoiceSnapshot) {
  // Only the frozen display number can supply a prefix. The immutable
  // number starts with the internal hub name.
  const display = invoice.display_number
  if (
    display &&
    display.toLowerCase() !== invoice.number.toLowerCase() &&
    /^(?:[a-z0-9-]+-)?\d{4}-\d+$/i.test(display)
  ) {
    return display
  }
  return /(?:^|-)(\d{4}-\d+)$/.exec(invoice.number)?.[1]
}

// formatDateLong returns its input for an invalid date. Never echo a raw field.
function date(value: string) {
  if (/^\d{4}-\d{2}$/.test(value)) return value
  const formatted = formatDateLong(value)
  return formatted === value ? '—' : formatted
}

function AppendixGroup({ group }: { group: WorkGroup }) {
  return (
    <tbody>
      <tr>
        <th colSpan={3} scope="rowgroup">
          {group.title}
        </th>
      </tr>
      {datedRows(group.details).map((detail) => (
        <tr key={detail.key}>
          <td>
            {detail.work_range
              ? formatWorkRange(detail.work_range)
              : date(detail.date)}
          </td>
          <td>{detail.description}</td>
          <td className={styles.figure}>{hours(detail.minutes)}</td>
        </tr>
      ))}
    </tbody>
  )
}

function Allowance({ invoice }: { invoice: InvoiceSnapshot }) {
  const plan = invoice.retainer_summary
  const line = invoice.retainer_line
  if (
    plan?.prepaid &&
    (invoice.presentation?.outcomes ||
      invoice.presentation?.cycle?.payments ||
      plan.gift)
  )
    return (
      <section className={styles.charges}>
        <h3>Prepaid time</h3>
        <PrepaidLedger invoice={invoice} />
      </section>
    )
  if (plan?.prepaid) {
    return (
      <p className={styles.allowance}>
        <strong>{hours(plan.used_minutes)} worked this period</strong>
        {!!plan.overage_minutes &&
          ' · ' + hours(plan.overage_minutes) + ' extra'}
        {' · '}
        {hours(plan.remaining_minutes)} prepaid time remaining
        {plan.prepaid.received_cents > 0 && (
          <>
            {' '}
            · {formatMoney(plan.prepaid.received_cents, invoice.currency)}{' '}
            received this period for {hours(plan.included_minutes)} of prepaid
            time
          </>
        )}
      </p>
    )
  }
  if (!coversHours(invoice)) return null
  if (invoice.presentation?.cycle && plan?.available_minutes) {
    return (
      <p className={styles.allowance}>
        <strong>{hours(invoice.total_minutes)} recorded</strong> ·{' '}
        {hours(plan.available_minutes)} included ·{' '}
        {plan.overage_minutes
          ? hours(plan.overage_minutes) + ' extra'
          : hours(plan.remaining_minutes) + ' remaining'}
      </p>
    )
  }
  if (!plan?.available_minutes) {
    return (
      <p className={styles.allowance}>
        {hours(invoice.total_minutes)} worked
        {line?.included_minutes
          ? ` · ${hours(line.included_minutes)} included`
          : ' · Included in retainer'}
      </p>
    )
  }
  return (
    <p className={styles.allowance}>
      <strong>
        {hours(plan.used_minutes)} of {hours(plan.available_minutes)} used
      </strong>
      {plan.carryover_minutes > 0 && (
        <>
          {' '}
          ({hours(plan.included_minutes)} included +{' '}
          {hours(plan.carryover_minutes)} carried over)
        </>
      )}
      {' · '}
      {hours(plan.remaining_minutes)} remaining
      {' · '}
      {plan.rollover ? 'Unused hours roll over' : 'No rollover'}
    </p>
  )
}

function Charges({
  invoice,
  currency,
}: {
  invoice: InvoiceSnapshot
  currency: string
}) {
  const {
    presentation,
    rate_breakdown: rate,
    retainer_line: line,
    retainer_summary: plan,
    expense_lines: expenses = [],
    discount_lines: discounts = [],
  } = invoice
  const money = (cents: number) => formatMoney(cents, currency)
  const covered = coversHours(invoice)
  const retainer =
    invoice.retainer_cents ?? line?.amount_cents ?? plan?.amount_cents ?? 0
  const expenseTotal =
    invoice.expenses_cents ??
    expenses.reduce((sum, item) => sum + item.amount_cents, 0)
  const labor =
    invoice.labor_cents ??
    Math.max(0, invoice.subtotal_cents - retainer - expenseTotal)
  const discount =
    invoice.discount_cents ??
    discounts.reduce((sum, item) => sum + item.discount_cents, 0)
  const expenseCredit = invoice.expense_credit_cents ?? 0
  const total =
    invoice.total_cents ??
    Math.max(0, invoice.subtotal_cents - discount - expenseCredit)

  return (
    <section className={styles.charges} aria-label="Charges">
      <h3>Charges</h3>
      {!presentation?.cycle &&
        rate &&
        (rate.base_rate_cents !== null ||
          rate.rate_discounts.length > 0 ||
          rate.effective_rate_cents > 0) && (
          <p className={styles.rates}>
            {rate.base_rate_cents !== null && (
              <span>Standard rate {money(rate.base_rate_cents)}/h</span>
            )}
            {rate.rate_discounts.map((item) => (
              <span key={item.id}>
                {presentation ? item.label : 'Rate discount'} −
                {money(item.amount_cents)}/h
              </span>
            ))}
            {(rate.rate_discounts.length > 0 ||
              rate.base_rate_cents !== rate.effective_rate_cents) && (
              <span>
                {rate.rate_discounts.length ? 'After discounts' : 'Hourly rate'}{' '}
                {money(rate.effective_rate_cents)}/h
              </span>
            )}
          </p>
        )}
      <dl className={styles.ledger}>
        {retainer > 0 && (
          <div>
            <dt>
              {presentation?.cycle
                ? 'Next retainer · ' +
                  date(presentation.cycle.next) +
                  ' – ' +
                  date(presentation.cycle.nextEnd)
                : (presentation && (line?.label || plan?.label)) || 'Retainer'}
              {covered === false && <span> · Hours billed separately</span>}
            </dt>
            <dd>{money(retainer)}</dd>
          </div>
        )}
        {/* With an allowance, labor_cents already contains the overage. */}
        {covered && plan && plan.overage_minutes > 0 ? (
          <div>
            <dt>
              {presentation?.cycle ? 'Additional labor' : 'Overage'}{' '}
              <span>
                · {hours(plan.overage_minutes)} at{' '}
                {money(plan.overage_rate_cents)}/h
              </span>
              {plan.overage_waived && (
                <> · {money(plan.waived_overage_cents)} waived</>
              )}
            </dt>
            <dd>{money(plan.overage_cents)}</dd>
          </div>
        ) : (
          ((presentation?.cycle && !plan?.prepaid) ||
            labor > 0 ||
            (!covered && invoice.total_minutes > 0)) && (
            <div>
              <dt>
                {covered ? (
                  presentation?.cycle ? (
                    'Additional labor'
                  ) : (
                    'Overage'
                  )
                ) : (
                  <>
                    Hourly work <span>· {hours(invoice.total_minutes)}</span>
                  </>
                )}
              </dt>
              <dd>{money(labor)}</dd>
            </div>
          )
        )}
        {presentation?.cycle && expenseTotal > 0 && (
          <div>
            <dt>Project tools and expenses</dt>
            <dd>{money(expenseTotal)}</dd>
          </div>
        )}
        {!presentation?.cycle &&
          expenses.map((item) => (
            <div key={item.id}>
              <dt>
                {(presentation && item.description) ||
                  (item.kind === 'recurring' ? 'Subscription' : 'Expense')}
                {item.date ? (
                  <span> · {date(item.date)}</span>
                ) : (
                  item.kind === 'recurring' && <span> · Monthly</span>
                )}
              </dt>
              <dd>{money(item.amount_cents)}</dd>
            </div>
          ))}
        {!presentation?.cycle && !expenses.length && expenseTotal > 0 && (
          <div>
            <dt>Expenses and subscriptions</dt>
            <dd>{money(expenseTotal)}</dd>
          </div>
        )}
      </dl>
      <dl className={styles.ledger}>
        {(discount > 0 ||
          (expenseCredit > 0 && !presentation?.cycle?.expensePayments)) && (
          <>
            <div>
              <dt>Subtotal</dt>
              <dd>{money(invoice.subtotal_cents)}</dd>
            </div>
            {discount > 0 &&
              (discounts.length ? (
                discounts.map((item) => (
                  <div key={item.id}>
                    <dt>
                      {(presentation && item.label) || 'Discount'}
                      {item.kind === 'percent' && ` (${item.amount}%)`}
                    </dt>
                    <dd>−{money(item.discount_cents)}</dd>
                  </div>
                ))
              ) : (
                <div>
                  <dt>Discount</dt>
                  <dd>−{money(discount)}</dd>
                </div>
              ))}
          </>
        )}
        <ExpenseCredits invoice={invoice} />
        <div className={styles.total}>
          <dt>Total ({currency})</dt>
          <dd>{money(total)}</dd>
        </div>
      </dl>
    </section>
  )
}

export function InvoiceView({
  invoice,
  isPreview = false,
  showStandaloneLink = false,
}: {
  invoice: InvoiceSnapshot
  isPreview?: boolean
  showStandaloneLink?: boolean
}) {
  const { presentation, billing_profile: profile } = invoice
  const client = clientName(invoice)
  const cycle = presentation?.cycle
  const covered = coversHours(invoice)
  const currency = /^[a-z]{3}$/i.test(invoice.currency)
    ? invoice.currency.toUpperCase()
    : '—'
  const prepaid = invoice.retainer_summary?.prepaid
  const outcomes = prepaid && cycle && presentation?.outcomes
  const narrative =
    !outcomes && cycle ? presentation?.narrative?.invoice : undefined
  const groups = presentation?.deliverables ?? []
  const workLabel = cycle && !outcomes ? 'Work summary' : 'Work completed'
  const rows = outcomes ?? (cycle ? groups : overview(groups))
  const appendix =
    !outcomes && presentation?.appendix
      ? groups.filter((group) => group.details.length)
      : []
  const number = isPreview ? null : publicNumber(invoice)
  const documentName = prepaid ? 'Statement' : 'Invoice'
  const balanceDue = (invoice.total_cents ?? invoice.subtotal_cents) > 0
  const title = isPreview
    ? 'Draft ' + documentName.toLowerCase()
    : number
      ? documentName + ' ' + number
      : documentName
  const checks =
    !isPreview && showStandaloneLink
      ? [...new Set(Object.values(invoice.watermarks_checked ?? {}))]
      : []

  return (
    <div className={styles.frame}>
      <div className={styles.tools} data-no-print="true">
        {isPreview && !presentation && invoice.role_title && (
          <span>Role: {invoice.role_title}</span>
        )}
        {checks.length > 0 && (
          <details>
            <summary>
              Time records checked through {date(invoice.range_end)}
            </summary>
            {checks.map((at) => (
              <time key={at} dateTime={at}>
                {formatSyncTimestamp(at)}
              </time>
            ))}
          </details>
        )}
        {!isPreview && showStandaloneLink && (
          <Link
            href={`/invoices?id=${encodeURIComponent(invoice.id)}`}
            className="lantern-btn small ghost"
          >
            <ExternalLink size={13} aria-hidden="true" />
            Printable page
          </Link>
        )}
        <button
          type="button"
          className="lantern-btn small primary"
          onClick={() => window.print()}
        >
          <Printer size={13} aria-hidden="true" />
          {isPreview ? 'Print draft / Save PDF' : 'Print / Save PDF'}
        </button>
      </div>

      <article className={styles.document} aria-label={title}>
        <header className={styles.header}>
          <div>
            <h2>
              {isPreview && <span className={styles.draft}>Draft</span>}{' '}
              {documentName}
              {number && <span className={styles.number}> {number}</span>}
            </h2>
            {client && (
              <p className={styles.client}>
                Bill to <strong>{client}</strong>
              </p>
            )}
            {profile?.business && (
              <p>
                From <strong>{profile.business}</strong>
              </p>
            )}
            {profile?.contact && <p>Contact {profile.contact}</p>}
            {presentation && invoice.role_title && (
              <p>Role: {invoice.role_title}</p>
            )}
          </div>
          <div className={styles.dates}>
            <p>
              {isPreview ? 'Draft date' : 'Issued'}{' '}
              <strong>{date(invoice.issued_at)}</strong>
            </p>
            <p>{cycle ? 'Work period' : 'Period'}</p>
            <strong>
              {date(
                cycle?.workStart ??
                  cycle?.earlierWork?.from ??
                  cycle?.from ??
                  invoice.range_start,
              )}{' '}
              – {date(cycle?.to ?? invoice.range_end)}
            </strong>
          </div>
        </header>
        {outcomes ? (
          !outcomes.length && <p>No work recorded yet.</p>
        ) : narrative?.length ? (
          <section aria-label={workLabel}>
            {narrative.map((paragraph) => (
              <p key={paragraph} className={styles.summary}>
                {paragraph}
              </p>
            ))}
          </section>
        ) : (
          presentation?.summary && (
            <p className={styles.summary}>{presentation.summary}</p>
          )
        )}

        {!narrative?.length && rows.length > 0 && (
          <table className={styles.table} aria-label={workLabel}>
            <thead>
              <tr>
                <th scope="col">{workLabel}</th>
                {(!cycle || outcomes) && (
                  <th scope="col" className={styles.figure}>
                    {outcomes ? hours(invoice.total_minutes) : 'Hours'}
                  </th>
                )}
                {!covered && !outcomes && (
                  <th scope="col" className={styles.figure}>
                    Amount
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {rows.map((group) => (
                <tr key={group.title}>
                  <td>
                    <strong>{group.title}</strong>
                    {group.description && group.description !== group.title && (
                      <span className={styles.description}>
                        {group.description}
                      </span>
                    )}
                  </td>
                  {(!cycle || outcomes) && (
                    <td className={styles.figure}>{hours(group.minutes)}</td>
                  )}
                  {!covered && 'amount_cents' in group && (
                    <td className={styles.figure}>
                      {formatMoney(group.amount_cents, currency)}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <IncludedWorkspace invoice={invoice} />
        <Allowance invoice={invoice} />
        <Charges invoice={invoice} currency={currency} />
        {cycle && (
          <p>
            {prepaid
              ? 'Unused hours carry forward. ' +
                (balanceDue
                  ? 'Charges due ' + date(cycle.due) + '.'
                  : 'No payment due.')
              : 'Retainer due ' + date(cycle.next) + '.'}
            {!prepaid && !!(invoice.expenses_cents || invoice.labor_cents) && (
              <> Other charges due {date(cycle.due)}.</>
            )}
            {outcomes
              ? ' Work details and receipts available on request.'
              : !!invoice.expenses_cents && ' Receipts available upon request.'}
          </p>
        )}
        {profile &&
          (!prepaid || balanceDue) &&
          (profile.payee || profile.terms || profile.instructions) && (
            <footer className={styles.payment}>
              {profile.payee && (
                <span>
                  Pay to <strong>{profile.payee}</strong>
                </span>
              )}
              {profile.terms && (
                <span>
                  Terms <strong>{profile.terms}</strong>
                </span>
              )}
              {profile.instructions && <p>{profile.instructions}</p>}
            </footer>
          )}

        {appendix.length > 0 && (
          <section aria-label="Work appendix" className={styles.appendix}>
            <h3>Appendix · Work details</h3>
            <p>
              {title}
              {client && ` · ${client}`} · {date(invoice.issued_at)}
            </p>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th scope="col">Date</th>
                  <th scope="col">Work completed</th>
                  <th scope="col" className={styles.figure}>
                    Hours
                  </th>
                </tr>
              </thead>
              {appendix.map((group) => (
                <AppendixGroup key={group.title} group={group} />
              ))}
            </table>
          </section>
        )}
      </article>
    </div>
  )
}
